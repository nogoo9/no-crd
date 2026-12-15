import { timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import rateLimit from "@fastify/rate-limit";
import { getLogger } from "@logtape/logtape";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import fastify, { type FastifyInstance } from "fastify";
import { config } from "~/config/index.js";
import type { TrustProxyConfig } from "~/config/server.js";
import {
	DEFAULT_NAMESPACE,
	getActiveSiblingPodIps,
	getSessionKey,
	initK8sContext,
	type K8sContext,
	MODE,
	normalizeIp,
	resolveNamespace,
	resolveSessionSecret,
	resolveSessionSecretFromEnvOrStore,
	resolveSessionSecretWithPeers,
} from "~/k8s/index.js";
import { createMcpServer } from "~/mcp/server.js";
import { registerUiApp } from "~/ui/index.js";
import { registerAuthHooks } from "./auth.js";
import {
	buildOAuthProtectedResourceMetadata,
	getBasePrefix,
	setCorsHeaders,
	uuidv7,
} from "./helpers.js";
import { registerRoutes } from "./routes/index.js";
import { registerUpgradeHandler } from "./ws-proxy.js";

// Re-export CORS helpers for consumers
export {
	CORS_HEADERS,
	getBasePrefix,
	getCorsHeaders,
} from "./helpers.js";

const originalFetch = globalThis.fetch;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DIST_DIR = __dirname.startsWith("/$bunfs/root")
	? dirname(process.execPath)
	: __filename.endsWith(".ts")
		? join(__dirname, "../../dist")
		: __dirname;

const logger = getLogger(["nogoo9", "server"]);

let globalTransport: WebStandardStreamableHTTPServerTransport | null = null;
let globalIsStateless = false;
let globalK8sContext: K8sContext | null = null;
export let globalApp: FastifyInstance | null = null;
export let globalInternalApp: FastifyInstance | null = null;
let globalAppPort = 0;
let sessionKeyReadyPromise: Promise<void> | null = null;

/**
 * Waits for the background session-key resolution started by `startHttpServer()` to finish.
 */
export async function waitForSessionKeyResolution(): Promise<void> {
	if (sessionKeyReadyPromise) {
		await sessionKeyReadyPromise;
	}
}

/**
 * Retrieves the global Kubernetes context. If it hasn't been initialized yet,
 * initializes and caches it.
 *
 * @returns The active K8sContext.
 */
function getK8sContext(): K8sContext {
	if (!globalK8sContext) {
		globalK8sContext = initK8sContext();
	}
	return globalK8sContext;
}

import { sessionManager } from "./sse.js";

export type McpTransportResolution =
	| {
			ok: true;
			server: McpServer;
			transport: WebStandardStreamableHTTPServerTransport;
			isStateless: boolean;
	  }
	| {
			ok: false;
			status: 400 | 401 | 403 | 404 | 405;
			message: string;
			allow?: string;
	  };

/**
 * Resolves or creates an MCP server + transport pair for an incoming MCP request.
 *
 * Per the MCP SDK contract, each McpServer can only be connected to one
 * transport. In stateful mode, existing sessions validate `mcp-session-id`
 * and caller `ownerSub` ownership before returning the session without allocating
 * throwaway instances.
 */
async function getMcpServerAndTransport(
	req: Request,
	ownerSub?: string,
): Promise<McpTransportResolution> {
	if (config.auth.enabled && !ownerSub) {
		return {
			ok: false,
			status: 401,
			message: "Unauthorized: Missing authenticated user identity",
		};
	}

	// ── Stateless mode: fresh server + transport per POST request ─────────
	if (globalIsStateless) {
		if (req.method !== "POST") {
			return {
				ok: false,
				status: 405,
				message: "Method Not Allowed: Stateless MCP mode only supports POST",
				allow: "POST",
			};
		}
		logger.debug(
			"Stateless mode enabled. Creating a new MCP Server and Transport instance.",
		);
		const server = await createMcpServer(getK8sContext());
		registerUiApp(server, DIST_DIR);
		const transport = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: undefined,
			enableJsonResponse: true,
		});
		await server.connect(transport);
		return { ok: true, server, transport, isStateless: true };
	}

	// ── Test mode: injected transport via resetMcpServer() ────────────────
	if (globalTransport) {
		if (!globalTransport.sessionId) {
			const server = await createMcpServer(getK8sContext());
			registerUiApp(server, DIST_DIR);
			await server.connect(globalTransport);
			return {
				ok: true,
				server,
				transport: globalTransport,
				isStateless: false,
			};
		}
		const existing = sessionManager.get(globalTransport.sessionId);
		if (existing) {
			if (
				config.auth.enabled &&
				(!existing.ownerSub || existing.ownerSub !== ownerSub)
			) {
				return {
					ok: false,
					status: 403,
					message: "Forbidden: Session belongs to another user",
				};
			}
			return {
				ok: true,
				server: existing.server,
				transport: existing.transport,
				isStateless: false,
			};
		}
		const server = await createMcpServer(getK8sContext());
		registerUiApp(server, DIST_DIR);
		await server.connect(globalTransport);
		return { ok: true, server, transport: globalTransport, isStateless: false };
	}

	// ── Stateful mode: session-based server instances ─────────────────────
	const sessionId = req.headers.get("mcp-session-id");
	if (sessionId) {
		const existing = sessionManager.get(sessionId);
		if (!existing) {
			return {
				ok: false,
				status: 404,
				message: "Session not found",
			};
		}
		if (
			config.auth.enabled &&
			(!existing.ownerSub || existing.ownerSub !== ownerSub)
		) {
			return {
				ok: false,
				status: 403,
				message: "Forbidden: Session belongs to another user",
			};
		}
		return {
			ok: true,
			server: existing.server,
			transport: existing.transport,
			isStateless: false,
		};
	}

	if (req.method !== "POST") {
		return {
			ok: false,
			status: 400,
			message: "Bad Request: Mcp-Session-Id header is required",
		};
	}

	logger.info("Creating new stateful session transport.");
	const server = await createMcpServer(getK8sContext());
	registerUiApp(server, DIST_DIR);

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: () => uuidv7(),
		enableJsonResponse: true,
		onsessioninitialized: (sessId) => {
			sessionManager.set(sessId, {
				server,
				transport,
				ownerSub,
				lastActivityAt: Date.now(),
			});
		},
		onsessionclosed: (sessId) => {
			void sessionManager.closeSession(sessId);
		},
	});

	await server.connect(transport);
	return { ok: true, server, transport, isStateless: false };
}

/**
 * Resets the global MCP server cache and Fastify server, allowing dependency injection.
 */
export async function resetMcpServer(
	customTransport?: WebStandardStreamableHTTPServerTransport,
	isStateless = false,
	customK8sContext?: K8sContext,
): Promise<void> {
	logger.info("Resetting MCP Server state. stateless={isStateless}", {
		isStateless,
	});
	await sessionManager.resetAll();

	globalTransport = customTransport ?? null;
	globalIsStateless = isStateless;
	globalK8sContext = customK8sContext ?? null;

	if (globalApp) {
		try {
			await globalApp.close();
		} catch (_) {}
		globalApp = null;
		globalAppPort = 0;
	}
	if (globalInternalApp) {
		try {
			await globalInternalApp.close();
		} catch (_) {}
		globalInternalApp = null;
	}
	sessionKeyReadyPromise = null;
}

/**
 * Creates the pod-internal Fastify application hosting only `/internal/session-key`
 * on `INTERNAL_PORT` (ADR-003). Never exposed via public Service/Ingress.
 */
export async function createInternalApp(deps: {
	getK8sContext: () => K8sContext;
}): Promise<FastifyInstance> {
	const app = fastify({
		logger: false,
		trustProxy: false,
	});

	await app.register(rateLimit, {
		global: true,
		max: config.server.rateLimitMax,
		timeWindow: config.server.rateLimitWindow,
		keyGenerator: (request) =>
			request.raw?.socket?.remoteAddress || request.ip || "127.0.0.1",
	});

	if (app.server && !(app.server as any).closeIdleConnections) {
		(app.server as any).closeIdleConnections = () => {};
	}

	app.get("/internal/session-key", async (request, reply) => {
		for (const key of Object.keys(request.headers)) {
			const lower = key.toLowerCase();
			if (
				lower === "forwarded" ||
				lower === "via" ||
				lower === "x-real-ip" ||
				lower.startsWith("x-forwarded-")
			) {
				return reply.status(403).send({
					error: "Forbidden",
					message: "Proxied requests are not allowed on internal endpoint",
				});
			}
		}

		const internalHeader = request.headers["x-nogoo9-internal"];
		const ns = resolveNamespace(undefined, MODE, DEFAULT_NAMESPACE);
		if (typeof internalHeader !== "string") {
			return reply.status(403).send({
				error: "Forbidden",
				message: "Unauthorized peer request",
			});
		}

		const headerBuf = Buffer.from(internalHeader, "utf8");
		const nsBuf = Buffer.from(ns, "utf8");
		if (
			headerBuf.length !== nsBuf.length ||
			!timingSafeEqual(headerBuf, nsBuf)
		) {
			return reply.status(403).send({
				error: "Forbidden",
				message: "Unauthorized peer request",
			});
		}

		const key = getSessionKey();
		if (!key) {
			return reply.status(503).send({
				error: "Service Unavailable",
				message: "Session key not resolved yet",
			});
		}

		const k8sCtx = deps.getK8sContext();
		if (!k8sCtx?.coreApi) {
			return reply.status(503).send({
				error: "Service Unavailable",
				message: "Kubernetes API unavailable for peer verification",
			});
		}

		const remoteAddr = normalizeIp(request.raw?.socket?.remoteAddress);
		let allowedIps: Set<string>;
		try {
			allowedIps = await getActiveSiblingPodIps(k8sCtx.coreApi, ns, {
				candidateIp: remoteAddr,
			});
		} catch {
			return reply.status(503).send({
				error: "Service Unavailable",
				message: "Failed to verify sibling pod IP",
			});
		}

		if (!remoteAddr || !allowedIps.has(remoteAddr)) {
			return reply.status(403).send({
				error: "Forbidden",
				message: "Caller IP is not an active sibling pod",
			});
		}

		return { key };
	});

	return app;
}

/**
 * Creates and configures a Fastify application instance.
 */
export async function createFastifyApp(options?: {
	cert?: string;
	key?: string;
	ca?: string;
	trustProxy?: TrustProxyConfig;
	skipSessionKeyResolution?: boolean;
}): Promise<any> {
	const resolvedTrustProxy = options?.trustProxy ?? config.server.trustProxy;
	const serverOptions: any = {
		logger: false,
		trustProxy: resolvedTrustProxy,
		bodyLimit: 50 * 1024 * 1024,
	};
	if (options?.cert && options?.key) {
		serverOptions.https = {
			cert: options.cert,
			key: options.key,
			ca: options.ca,
		};
	}
	const app = fastify(serverOptions);
	(app as any).trustProxyConfig = resolvedTrustProxy;

	await app.register(rateLimit, {
		global: false,
		keyGenerator: (request) =>
			request.ip || request.raw?.socket?.remoteAddress || "127.0.0.1",
	});

	registerUpgradeHandler(app, { getK8sContext });

	if (app.server && !(app.server as any).closeIdleConnections) {
		(app.server as any).closeIdleConnections = () => {};
	}

	// Resolve session secret key for cookie signing/encryption unless caller already handled it
	if (!options?.skipSessionKeyResolution) {
		try {
			const k8sCtx = getK8sContext();
			await resolveSessionSecret(
				k8sCtx ? k8sCtx.coreApi : null,
				config.k8s.namespace,
				config.server.internalPort,
			);
		} catch (err) {
			logger.warn("Failed to resolve session secret key: {error}", {
				error: err,
			});
		}
	}

	const basePrefix = getBasePrefix();

	// CORS and path traversal hook
	app.addHook("onRequest", (request, reply, done) => {
		if (request.method === "OPTIONS") {
			setCorsHeaders(reply);
			reply.status(204).send();
			return;
		}
		const url = request.raw.url || "";
		const pathname = url.split("?")[0];
		if (
			pathname === "/.well-known/oauth-protected-resource" ||
			pathname.startsWith("/.well-known/oauth-protected-resource/")
		) {
			const suffix = pathname.startsWith(
				"/.well-known/oauth-protected-resource/",
			)
				? pathname.substring("/.well-known/oauth-protected-resource".length)
				: basePrefix;
			setCorsHeaders(reply);
			reply
				.status(200)
				.send(buildOAuthProtectedResourceMetadata(request, suffix));
			return;
		}
		const relativePath =
			basePrefix &&
			(pathname === basePrefix || pathname.startsWith(`${basePrefix}/`))
				? pathname.slice(basePrefix.length) || "/"
				: pathname;
		const lowerDocPath = relativePath.toLowerCase();
		if (lowerDocPath === "/docs" || lowerDocPath.startsWith("/docs/")) {
			const hasRawDanger = (val: string) => {
				const l = val.toLowerCase();
				return (
					l.includes("%2e") ||
					l.includes("%2f") ||
					l.includes("%5c") ||
					val.includes("\\") ||
					/[\r\n\0]/.test(val) ||
					/(^|\/)\.\.(\/|$)/.test(val)
				);
			};
			let hasTraversal = hasRawDanger(relativePath);
			if (!hasTraversal) {
				let current = relativePath;
				for (let pass = 0; pass < 3; pass++) {
					if (!/%[0-9a-f]{2}/i.test(current)) break;
					let next: string;
					try {
						next = decodeURIComponent(current);
					} catch {
						if (pass === 0) {
							reply.status(400);
							reply.send("Bad Request");
							return;
						}
						break;
					}
					if (next === current) break;
					if (hasRawDanger(next)) {
						hasTraversal = true;
						break;
					}
					current = next;
				}
			}
			if (hasTraversal) {
				reply.status(403);
				reply.send("Forbidden");
				return;
			}
		}
		done();
	});

	await app.register(
		async (api) => {
			const guards = registerAuthHooks(api, { getK8sContext });
			await registerRoutes(api, {
				guards,
				getK8sContext,
				getMcpServerAndTransport,
				distDir: DIST_DIR,
			});
		},
		{ prefix: basePrefix },
	);

	return app;
}

const STRIPPED_UNTRUSTED_PROXY_HEADERS = new Set([
	"forwarded",
	"x-real-ip",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-forwarded-for",
	"x-forwarded-port",
]);

/**
 * Core runtime-agnostic web request handler.
 */
export async function handleWebRequest(
	req: Request,
	_serverInstance?: any,
): Promise<Response> {
	if (!globalApp) {
		globalApp = await createFastifyApp({ trustProxy: "loopback" });
		await (globalApp as any).listen({ port: 0, host: "127.0.0.1" });
		const address = (globalApp as any).server.address();
		globalAppPort = typeof address === "string" ? 0 : address?.port || 0;
	}

	const urlObj = new URL(req.url);
	const destUrl = `http://127.0.0.1:${globalAppPort}${urlObj.pathname}${urlObj.search}`;

	const trustProxy = config.server.trustProxy;
	const stripUntrustedProxyHeaders =
		!trustProxy ||
		trustProxy === "0" ||
		(typeof trustProxy === "string" &&
			trustProxy.trim().toLowerCase() === "false");

	const plainHeaders: Record<string, string> = {};
	req.headers.forEach((value, key) => {
		const lowerKey = key.toLowerCase();
		if (lowerKey === "connection") {
			return;
		}
		if (
			stripUntrustedProxyHeaders &&
			STRIPPED_UNTRUSTED_PROXY_HEADERS.has(lowerKey)
		) {
			return;
		}
		plainHeaders[key] = value;
	});

	if (!plainHeaders["x-forwarded-host"] && urlObj.host) {
		plainHeaders["x-forwarded-host"] = urlObj.host;
	}
	if (!plainHeaders["x-forwarded-proto"] && urlObj.protocol) {
		plainHeaders["x-forwarded-proto"] = urlObj.protocol.replace(/:$/, "");
	}

	const resp = await originalFetch(destUrl, {
		method: req.method,
		headers: plainHeaders,
		body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
		duplex: req.body ? "half" : undefined,
	} as any);

	return resp;
}

/**
 * Boots the HTTP/HTTPS server using Fastify.
 */
export async function startHttpServer(
	customK8sContext?: K8sContext,
): Promise<void> {
	const PORT = config.server.port;
	const HOST = config.server.host;
	const INTERNAL_PORT = config.server.internalPort;

	if (INTERNAL_PORT === PORT) {
		throw new Error(
			`Invalid port configuration: INTERNAL_PORT (${INTERNAL_PORT}) must not equal PORT (${PORT}).`,
		);
	}

	if (config.auth.enabled) {
		logger.warn(
			"Authentication engine is enabled. Note: MCP Authentication and Routing Proxy are experimental features and likely to change in the next version.",
		);
		if (!config.auth.verificationRequired) {
			logger.warn(
				"SECURITY WARNING: AUTH_ENABLED=true with JWT_VERIFICATION_REQUIRED=false! JWT signatures will NOT be verified — do NOT use this configuration in production.",
			);
		}
	}

	if (customK8sContext) {
		globalK8sContext = customK8sContext;
	}
	globalIsStateless = config.server.stateless;

	// ── Eager K8s connectivity check ──────────────────────────────────────────
	const k8sCtx = getK8sContext();
	const cluster = k8sCtx.kc.getCurrentCluster();
	logger.info("Validating Kubernetes API connectivity to {server}...", {
		server: cluster?.server ?? "(unknown)",
	});
	try {
		await k8sCtx.coreApi.listNamespacedPod({
			namespace: config.k8s.namespace,
			limit: 1,
		});
		logger.info("Kubernetes API connectivity verified.");

		// Run startup workspace upgrade reconciliation scan
		const { reconcileStartupWorkspaces } = await import(
			"~/mcp/spawner/index.js"
		);
		reconcileStartupWorkspaces(k8sCtx).catch((recErr) => {
			logger.error(
				"Failed to run startup workspace upgrade reconciliation: {error}",
				{
					error: recErr,
				},
			);
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error(
			"Failed to connect to Kubernetes API at {server}: {error}. " +
				"Ensure the pod has a valid service account, the RBAC role is bound, " +
				"and the cluster API server is reachable from this pod.",
			{ server: cluster?.server ?? "(unknown)", error: msg },
		);
		throw new Error(
			`Kubernetes API unreachable (${cluster?.server ?? "unknown"}): ${msg}`,
		);
	}

	// ── Eager MCP server validation (ADR-009) ────────────────────────────────
	// Create a throwaway McpServer to validate that RBAC permissions allow
	// tool registration. Each session will create its own instance later
	// (per the MCP SDK "one server per transport" contract).
	logger.info("Validating MCP tool registration at startup...");
	if (!globalIsStateless) {
		const validationServer = await createMcpServer(k8sCtx);
		registerUiApp(validationServer, DIST_DIR);
		logger.info("MCP server validated — tools registered successfully.");
	} else {
		logger.info(
			"Stateless mode: MCP server will be created per-request (tools validated at first request).",
		);
	}

	// ── TLS ───────────────────────────────────────────────────────────────────
	const TLS_CERT_PATH = config.tls.cert;
	const TLS_KEY_PATH = config.tls.key;
	const TLS_CA_PATH = config.tls.ca;
	let certData: string | undefined;
	let keyData: string | undefined;
	let caData: string | undefined;

	if (TLS_CERT_PATH || TLS_KEY_PATH) {
		if (!TLS_CERT_PATH || !TLS_KEY_PATH) {
			throw new Error(
				"Both TLS_CERT and TLS_KEY environment variables must be set to enable HTTPS.",
			);
		}
		const { readFileSync, existsSync } = await import("node:fs");
		if (!existsSync(TLS_CERT_PATH)) {
			throw new Error(`TLS certificate file not found: ${TLS_CERT_PATH}`);
		}
		if (!existsSync(TLS_KEY_PATH)) {
			throw new Error(`TLS private key file not found: ${TLS_KEY_PATH}`);
		}
		certData = (readFileSync as any)(TLS_CERT_PATH, "utf8");
		keyData = (readFileSync as any)(TLS_KEY_PATH, "utf8");

		if (TLS_CA_PATH) {
			if (!existsSync(TLS_CA_PATH)) {
				throw new Error(`TLS CA certificate file not found: ${TLS_CA_PATH}`);
			}
			caData = (readFileSync as any)(TLS_CA_PATH, "utf8");
		}
	}

	globalApp = await createFastifyApp({
		cert: certData,
		key: keyData,
		ca: caData,
		skipSessionKeyResolution: true,
	});

	await (globalApp as any).listen({ port: PORT, host: HOST });

	const boundAddress = (globalApp as any).server?.address?.();
	const boundPort =
		typeof boundAddress === "object" && boundAddress?.port
			? boundAddress.port
			: PORT;

	const protocol = certData && keyData ? "https" : "http";
	logger.info("nogoo9-mcp listening on {protocol}://{host}:{port}", {
		protocol,
		host: HOST,
		port: boundPort,
	});
	logger.info("  MCP: {protocol}://{host}:{port}/mcp", {
		protocol,
		host: HOST,
		port: boundPort,
	});

	// Resolve session key in the background after public listen() so /healthz actively
	// serves 503 until getSessionKey() resolves (ADR-022).
	sessionKeyReadyPromise = (async () => {
		const fromStore = await resolveSessionSecretFromEnvOrStore(
			k8sCtx.coreApi,
			config.k8s.namespace,
		);
		if (!fromStore) {
			await resolveSessionSecretWithPeers(
				k8sCtx.coreApi,
				config.k8s.namespace,
				INTERNAL_PORT,
				async () => {
					globalInternalApp = await createInternalApp({ getK8sContext });
					await (globalInternalApp as any).listen({
						port: INTERNAL_PORT,
						host: HOST,
					});
					logger.info(
						"Internal peer listener listening on http://{host}:{port}",
						{ host: HOST, port: INTERNAL_PORT },
					);
				},
			);
		}
	})().catch((err) => {
		logger.error(
			"Failed to resolve session secret key in background: {error}",
			{
				error: err,
			},
		);
	});

	process.on("SIGTERM", async () => {
		if (globalApp) {
			await globalApp.close();
		}
		if (globalInternalApp) {
			await globalInternalApp.close();
		}
		process.exit(0);
	});
}
