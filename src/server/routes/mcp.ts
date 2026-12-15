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
import { requestContextStore } from "~/k8s/index.js";
import {
	buildOAuthProtectedResourceMetadata,
	getBasePrefix,
	getRequestHostAndProto,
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
		const sessionCookiePath = `${basePrefix}/`;

		appendSetCookie(reply, formatClearCookie("nocr_token", "/", secureCookie));
		appendSetCookie(
			reply,
			formatClearCookie("nocr_sess", sessionCookiePath, secureCookie),
		);
		appendSetCookie(
			reply,
			formatClearCookie("nocr_refresh", sessionCookiePath, secureCookie),
		);

		const jwtPayload = (request as any).jwtPayload as
			| Record<string, unknown>
			| undefined;
		if (config.auth.enabled && jwtPayload) {
			try {
				let userSub = "";
				let canQuery = false;
				try {
					userSub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
					canQuery = Boolean(userSub);
				} catch (err) {
					if (!(err instanceof InvalidUserIdentityError)) {
						logger.debug("Skipping workspace cookie clear on logout: {error}", {
							error: err,
						});
					}
					canQuery = false;
				}

				if (canQuery) {
					const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.USER_SUB}=${userSub}`;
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

		const body =
			request.body &&
			typeof request.body === "object" &&
			!Array.isArray(request.body)
				? (request.body as Record<string, unknown>)
				: null;
		const refresh_token = body?.refresh_token;
		const refresh_expires_in = body?.refresh_expires_in;
		if (typeof refresh_token !== "string" || refresh_token.trim() === "") {
			reply.status(400);
			return reply.send({
				error: "Bad Request",
				message: "Missing or invalid refresh_token in request body",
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
						path: `${basePrefix}/`,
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
		const { host, proto } = getRequestHostAndProto(request);
		const fullUrl = `${proto}://${host}${request.url}`;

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
		if (
			request.method !== "GET" &&
			request.method !== "HEAD" &&
			request.method !== "DELETE"
		) {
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

		let ownerSub: string | undefined;
		if (config.auth.enabled && (request as any).jwtPayload) {
			try {
				ownerSub = extractUserIdentity(
					(request as any).jwtPayload,
					config.auth.subJsonPath,
				);
			} catch {
				ownerSub = undefined;
			}
		}

		const resolved = await deps.getMcpServerAndTransport(standardReq, ownerSub);
		if (!resolved.ok) {
			setCorsHeaders(reply);
			if (resolved.allow) {
				reply.header("Allow", resolved.allow);
			}
			reply.status(resolved.status);
			return reply.send({
				jsonrpc: "2.0",
				error: {
					code: resolved.status === 404 ? -32001 : -32000,
					message: resolved.message,
				},
				id: null,
			});
		}

		const { server, transport, isStateless } = resolved;
		const hadIncomingSessionId = Boolean(
			standardReq.headers.get("mcp-session-id"),
		);
		let shouldCleanupOnReturn = isStateless;

		try {
			const res = await requestContextStore.run(
				{ jwtPayload: (request as any).jwtPayload },
				() => transport.handleRequest(standardReq),
			);

			if (!isStateless && !hadIncomingSessionId && !transport.sessionId) {
				shouldCleanupOnReturn = true;
			}

			reply.status(res.status);
			res.headers.forEach((value: string, key: string) => {
				reply.header(key, value);
			});

			setCorsHeaders(reply);
			reply.header("X-Accel-Buffering", "no");

			if (res.body) {
				const contentType = res.headers.get("content-type");
				if (res.status === 200 && contentType?.includes("text/event-stream")) {
					reply.hijack();
					reply.raw.writeHead(res.status, reply.getHeaders() as any);
					reply.raw.write(": keep-alive\n\n");
					const reader = res.body.getReader();
					let disconnected = false;
					const onClose = () => {
						if (disconnected) return;
						disconnected = true;
						void reader.cancel().catch(() => {});
						if (!reply.raw.writableEnded && !reply.raw.destroyed) {
							reply.raw.end();
						}
					};
					request.raw.once("close", onClose);
					reply.raw.once("close", onClose);
					try {
						while (true) {
							const { done, value } = await reader.read();
							if (done || disconnected) break;
							reply.raw.write(value);
						}
					} catch (err) {
						logger.error("Error reading stream: {error}", { error: err });
					} finally {
						request.raw.removeListener("close", onClose);
						reply.raw.removeListener("close", onClose);
						reader.releaseLock();
					}
					if (!reply.raw.writableEnded && !reply.raw.destroyed) {
						reply.raw.end();
					}
				} else {
					const arrayBuffer = await res.arrayBuffer();
					// Safe: This is an internal routing proxy forwarding binary payload/streams from the workspace pod, not executing user input as HTML.
					// nosemgrep: javascript.express.security.audit.xss.direct-response-write.direct-response-write
					reply.send(Buffer.from(arrayBuffer));
				}
			} else {
				reply.send();
			}
		} finally {
			if (shouldCleanupOnReturn) {
				await transport.close().catch(() => {});
				await server.close().catch(() => {});
			}
		}
	};

	api.route({
		method: ["GET", "POST", "DELETE"],
		url: "/mcp",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
	api.route({
		method: ["GET", "POST", "DELETE"],
		url: "/mcp/mcp",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
	api.route({
		method: ["GET", "POST", "DELETE"],
		url: "/mcp/",
		...routeRateLimit,
		preHandler: requireMcpAuth,
		handler: mcpHandler,
	});
}
