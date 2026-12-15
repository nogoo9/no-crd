import { getLogger } from "@logtape/logtape";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
	appendSetCookie,
	computeRefreshCookieTtl,
	extractUserIdentity,
	formatClearCookie,
	formatCookie,
	InvalidUserIdentityError,
	resolveCookieSecure,
} from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import { isAdminUser, requestContextStore } from "~/k8s/index.js";
import {
	buildOAuthProtectedResourceMetadata,
	getBasePrefix,
	setCorsHeaders,
} from "~/server/helpers.js";
import { APP_VERSION } from "~/version.js";
import type { RouteDeps } from "./index.js";

const logger = getLogger(["nogoo9", "routes", "mcp"]);

export function registerMcpRoutes(api: FastifyInstance, deps: RouteDeps): void {
	const basePrefix = getBasePrefix();
	const { requireAuth, requireMcpAuth } = deps.guards;
	const routeRateLimit = {
		config: {
			rateLimit: {
				max: config.server.rateLimitMax,
				timeWindow: config.server.rateLimitWindow,
			},
		},
	};

	// OAuth protected resource metadata endpoint (mounted only when prefixed; root handled by createFastifyApp)
	if (basePrefix !== "") {
		api.get("/.well-known/oauth-protected-resource", async (request, reply) => {
			setCorsHeaders(reply);
			return buildOAuthProtectedResourceMetadata(request, basePrefix);
		});
	}

	// Health check endpoints
	const healthHandler = async (
		_request: FastifyRequest,
		reply: FastifyReply,
	) => {
		setCorsHeaders(reply);
		try {
			const { getSessionKey } = await import("~/k8s/index.js");
			const key = getSessionKey();
			if (!key) {
				reply.status(503);
				return reply.send({
					status: "error",
					message: "Session key not resolved yet",
				});
			}
		} catch (err) {
			logger.warn("Failed to verify session key for health check: {error}", {
				error: err,
			});
			reply.status(503);
			return reply.send({
				status: "error",
				message: "Session key resolution check failed",
			});
		}

		return {
			status: "ok",
			version: APP_VERSION,
			branding: {
				title: config.ui.title,
				subtitle: config.ui.subtitle,
			},
		};
	};
	api.get("/healthz", healthHandler);
	api.get("/mcp/healthz", healthHandler);

	// Logout endpoints
	const logoutGetHandler = async (
		_request: FastifyRequest,
		reply: FastifyReply,
	) => {
		setCorsHeaders(reply);
		reply.header("Allow", "POST");
		reply.status(405);
		return reply.send({
			error: "Method Not Allowed",
			message: "Use POST /logout to log out",
		});
	};

	const logoutHandler = async (
		request: FastifyRequest,
		reply: FastifyReply,
	) => {
		setCorsHeaders(reply);
		const secureCookie = resolveCookieSecure(request);

		appendSetCookie(reply, formatClearCookie("nocr_token", "/", secureCookie));
		appendSetCookie(reply, formatClearCookie("nocr_sess", "/", secureCookie));
		appendSetCookie(
			reply,
			formatClearCookie("nocr_refresh", "/", secureCookie),
		);

		const jwtPayload = (request as any).jwtPayload as
			| Record<string, unknown>
			| undefined;
		if (config.auth.enabled && jwtPayload) {
			try {
				let isAdmin = false;
				try {
					isAdmin = isAdminUser(jwtPayload);
				} catch (err) {
					if (!(err instanceof InvalidUserIdentityError)) {
						throw err;
					}
					isAdmin = false;
				}

				let labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace`;
				let canQuery = isAdmin;
				if (!isAdmin) {
					try {
						const userSub = extractUserIdentity(
							jwtPayload,
							config.auth.subJsonPath,
						);
						labelSelector += `,${ANNOTATION_KEYS.USER_SUB}=${userSub}`;
						canQuery = true;
					} catch {
						canQuery = false;
					}
				}

				if (canQuery) {
					const { DEFAULT_NAMESPACE, MODE, resolveNamespace } = await import(
						"~/k8s/index.js"
					);
					const ns = resolveNamespace(undefined, MODE, DEFAULT_NAMESPACE);
					const k8sCtx = deps.getK8sContext();
					const res = await k8sCtx.coreApi.listNamespacedPod({
						namespace: ns,
						labelSelector,
					});
					const workspaceIds = res.items
						.map(
							(pod: any) =>
								pod.metadata?.labels?.[ANNOTATION_KEYS.WORKSPACE_ID],
						)
						.filter(Boolean);

					// Clear per-workspace nocr_token cookies using matching prefixed paths.
					// See ADR-011.
					for (const id of workspaceIds) {
						appendSetCookie(
							reply,
							formatClearCookie(
								"nocr_token",
								`${basePrefix}/route/${id}/`,
								secureCookie,
							),
						);
					}
				}
			} catch (err) {
				logger.error("Failed to list workspaces for cookie clearing: {error}", {
					error: err,
				});
			}
		}

		return reply.send({ message: "Logged out" });
	};
	api.get("/logout", routeRateLimit, logoutGetHandler);
	api.get("/mcp/logout", routeRateLimit, logoutGetHandler);
	api.post("/logout", routeRateLimit, logoutHandler);
	api.post("/mcp/logout", routeRateLimit, logoutHandler);

	// Refresh token setup endpoints
	const setRefreshHandler = async (
		request: FastifyRequest,
		reply: FastifyReply,
	) => {
		setCorsHeaders(reply);

		const { refresh_token, refresh_expires_in } = request.body as {
			refresh_token?: string;
			refresh_expires_in?: number;
		};
		if (!refresh_token) {
			reply.status(400);
			return reply.send({
				error: "Bad Request",
				message: "Missing refresh_token in request body",
			});
		}

		try {
			const { encryptRefreshToken, getSessionKey } = await import(
				"~/k8s/index.js"
			);
			const sessKey = getSessionKey();
			if (!sessKey) {
				reply.status(500);
				return reply.send({
					error: "Internal Server Error",
					message: "Session secret not resolved",
				});
			}

			const encrypted = encryptRefreshToken(refresh_token, sessKey);
			const refreshTtl = computeRefreshCookieTtl(
				typeof refresh_expires_in === "number" ? refresh_expires_in : undefined,
			);

			appendSetCookie(
				reply,
				formatCookie(
					"nocr_refresh",
					encrypted,
					{
						path: "/",
						httpOnly: true,
						sameSite: "Lax",
						maxAge: refreshTtl,
					},
					resolveCookieSecure(request),
				),
			);

			return { ok: true };
		} catch (err) {
			logger.error("Failed to encrypt and store refresh token: {error}", {
				error: err,
			});
			reply.status(500);
			return reply.send({
				error: "Internal Server Error",
				message: "Internal Server Error",
			});
		}
	};
	api.post(
		"/auth/set-refresh",
		{ ...routeRateLimit, preHandler: requireAuth },
		setRefreshHandler,
	);
	api.post(
		"/mcp/auth/set-refresh",
		{ ...routeRateLimit, preHandler: requireAuth },
		setRefreshHandler,
	);

	// Permissions endpoints
	const permissionsHandler = async (
		_request: FastifyRequest,
		reply: FastifyReply,
	) => {
		setCorsHeaders(reply);
		try {
			const { DEFAULT_NAMESPACE, MODE, evaluatePermissions } = await import(
				"~/k8s/index.js"
			);
			const report = await evaluatePermissions(
				deps.getK8sContext(),
				DEFAULT_NAMESPACE,
				MODE,
			);
			return report;
		} catch (err) {
			logger.error("Failed to evaluate permissions: {error}", { error: err });
			reply.status(500);
			return { error: "Internal Server Error" };
		}
	};
	api.get(
		"/permissions",
		{ ...routeRateLimit, preHandler: requireMcpAuth },
		permissionsHandler,
	);
	api.get(
		"/mcp/permissions",
		{ ...routeRateLimit, preHandler: requireMcpAuth },
		permissionsHandler,
	);

	// MCP event-stream and tool call handlers
	const mcpHandler = async (request: FastifyRequest, reply: FastifyReply) => {
		const host = request.headers.host || `${request.hostname}:${request.port}`;
		const protocol = request.protocol || "http";
		const fullUrl = `${protocol}://${host}${request.url}`;

		const standardHeaders = new Headers();
		for (const [key, value] of Object.entries(request.headers)) {
			if (Array.isArray(value)) {
				for (const val of value) {
					standardHeaders.append(key, val);
				}
			} else if (value !== undefined) {
				standardHeaders.set(key, value);
			}
		}

		let body: any;
		if (request.method !== "GET" && request.method !== "HEAD") {
			if (request.body !== undefined) {
				if (
					typeof request.body === "string" ||
					Buffer.isBuffer(request.body) ||
					request.body instanceof Uint8Array
				) {
					body = request.body;
				} else {
					body = JSON.stringify(request.body);
				}
			}
		}

		const standardReq = new Request(fullUrl, {
			method: request.method,
			headers: standardHeaders,
			body: body,
		});

		const { transport } = await deps.getMcpServerAndTransport(standardReq);
		const res = await requestContextStore.run(
			{ jwtPayload: (request as any).jwtPayload },
			() => transport.handleRequest(standardReq),
		);

		reply.status(res.status);
		res.headers.forEach((value: string, key: string) => {
			reply.header(key, value);
		});

		setCorsHeaders(reply);
		reply.header("X-Accel-Buffering", "no");

		if (res.body) {
			const contentType = res.headers.get("content-type");
			if (res.status === 200 && contentType?.includes("text/event-stream")) {
				reply.raw.writeHead(res.status, reply.getHeaders() as any);
				reply.raw.write(": keep-alive\n\n");
				const reader = res.body.getReader();
				try {
					while (true) {
						const { done, value } = await reader.read();
						if (done) break;
						reply.raw.write(value);
					}
				} catch (err) {
					logger.error("Error reading stream: {error}", { error: err });
				} finally {
					reader.releaseLock();
				}
				reply.raw.end();
			} else {
				const arrayBuffer = await res.arrayBuffer();
				// Safe: This is an internal routing proxy forwarding binary payload/streams from the workspace pod, not executing user input as HTML.
				// nosemgrep: javascript.express.security.audit.xss.direct-response-write.direct-response-write
				reply.send(Buffer.from(arrayBuffer));
			}
		} else {
			reply.send();
		}
	};

	api.route({
		method: ["GET", "POST"],
		url: "/mcp",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
	api.route({
		method: ["GET", "POST"],
		url: "/mcp/mcp",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
	api.route({
		method: ["GET", "POST"],
		url: "/mcp/",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
}
