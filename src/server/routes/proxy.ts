import http from "node:http";
import fastifyHttpProxy from "@fastify/http-proxy";
import { getLogger } from "@logtape/logtape";
import type { FastifyInstance } from "fastify";
import {
	appendSetCookie,
	computeTokenCookieTtl,
	formatClearCookie,
	formatCookie,
	resolveCookieSecure,
} from "~/auth/index.js";
import { config } from "~/config/index.js";
import { getBasePrefix, setCorsHeaders } from "~/server/helpers.js";
import { buildSanitizedUpstreamHeaders } from "~/server/proxy-common.js";
import type { RouteDeps } from "./index.js";
import { registerProxyAuthRoutes } from "./proxy-auth.js";

const _logger = getLogger(["nogoo9", "routes", "proxy"]);

/**
 * Rewrites `frame-ancestors` directives in a Content-Security-Policy header
 * in linear time without vulnerable regex backtracking.
 */
function rewriteCspFrameAncestors(csp: string): string {
	const directives = csp.split(";");
	let found = false;
	const updated = directives.map((raw) => {
		const trimmed = raw.trim();
		if (!trimmed) return "";
		if (trimmed.toLowerCase().startsWith("frame-ancestors")) {
			found = true;
			return "frame-ancestors 'self'";
		}
		return trimmed;
	});
	const nonEmpty = updated.filter(Boolean);
	if (!found) {
		nonEmpty.push("frame-ancestors 'self'");
	}
	return nonEmpty.join("; ");
}

export async function registerProxyRoutes(
	api: FastifyInstance,
	deps: RouteDeps,
): Promise<void> {
	const { proxyPreHandler } = deps.guards;
	const basePrefix = getBasePrefix();

	// Register OAuth and token authentication endpoints
	registerProxyAuthRoutes(api, deps);

	const keepAliveAgent = new http.Agent({
		keepAlive: true,
		maxSockets: 100,
		keepAliveMsecs: 1000,
	});

	const rewriteHeaders = (request: any, headers: any) =>
		buildSanitizedUpstreamHeaders({
			incomingHeaders: headers,
			annotations: request.workspaceAnnotations,
			jwtPayload: request.jwtPayload,
			rawToken: request.token,
			isAdmin: request.isAdmin,
		});

	const rateLimitHook = (api as any).rateLimit({
		max: config.server.rateLimitMax,
		timeWindow: config.server.rateLimitWindow,
	});

	// 3. HTTP Proxy with request header rewriting
	await api.register(
		fastifyHttpProxy as any,
		{
			upstream: "http://localhost:3000",
			prefix: "/route/:workspaceId",
			websocket: false,
			undici: false,
			http: {
				agent: config.server.proxyKeepAlive ? keepAliveAgent : undefined,
				requestOptions: {
					timeout: config.server.proxyTimeout,
				},
			},
			replyOptions: {
				getUpstream: (request: any) => {
					return (request as any).tmpUpstream || "http://localhost:3000";
				},
				rewriteRequestHeaders: rewriteHeaders,
				onResponse: (request: any, reply: any, res: any) => {
					setCorsHeaders(reply);

					// Strip frame blocking headers from downstream containers to allow iframe previews
					reply.removeHeader("x-frame-options");
					reply.removeHeader("X-Frame-Options");

					const csp =
						reply.getHeader("content-security-policy") ||
						reply.getHeader("Content-Security-Policy");
					if (typeof csp === "string") {
						reply.header(
							"content-security-policy",
							rewriteCspFrameAncestors(csp),
						);
					} else {
						reply.header("content-security-policy", "frame-ancestors 'self'");
					}

					const token = (request as any).token;
					const workspaceId = (request as any).workspaceId;
					if (token && workspaceId) {
						const cookiePath = `${basePrefix}/route/${workspaceId}/`;
						const secure = resolveCookieSecure(request);
						const tokenTtl = computeTokenCookieTtl((request as any).jwtPayload);
						if (tokenTtl > 0) {
							appendSetCookie(
								reply,
								formatCookie(
									"nocr_token",
									token,
									{
										path: cookiePath,
										httpOnly: true,
										sameSite: "Lax",
										maxAge: tokenTtl,
									},
									secure,
								),
							);
						} else {
							appendSetCookie(
								reply,
								formatClearCookie("nocr_token", cookiePath, secure),
							);
						}
					}
					reply.send(res.stream);
				},
			},
			preHandler: [rateLimitHook, proxyPreHandler],
		} as any,
	);
}
