import http from "node:http";
import https from "node:https";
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

const logger = getLogger(["nogoo9", "routes", "proxy"]);

const PROTECTED_NOCR_COOKIES = new Set([
	"nocr_token",
	"nocr_sess",
	"nocr_refresh",
]);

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

function stripProtectedUpstreamCookies(reply: any): void {
	const existing = reply.getHeader("set-cookie");
	if (existing === undefined) return;
	const list = Array.isArray(existing) ? existing : [String(existing)];
	const filtered = list.filter((entry) => {
		const name = String(entry).split("=", 1)[0]?.trim().toLowerCase();
		return !PROTECTED_NOCR_COOKIES.has(name);
	});
	reply.removeHeader("set-cookie");
	if (filtered.length > 0) {
		reply.header("set-cookie", filtered);
	}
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
	const noKeepAliveAgent = new http.Agent({ keepAlive: false });
	const httpsAgent = new https.Agent({
		keepAlive: config.server.proxyKeepAlive,
		maxSockets: 100,
	});

	api.addHook("onClose", async () => {
		keepAliveAgent.destroy();
		noKeepAliveAgent.destroy();
		httpsAgent.destroy();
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

	const captureGatewayCookiesHook = async (request: any, reply: any) => {
		const existing = reply.getHeader("set-cookie");
		if (existing !== undefined) {
			request._gatewaySetCookies = Array.isArray(existing)
				? [...existing]
				: [String(existing)];
		}
	};

	// 3. HTTP Proxy with request header rewriting
	await api.register(
		fastifyHttpProxy as any,
		{
			upstream: "http://localhost:3000",
			prefix: "/route/:workspaceId",
			websocket: false,
			undici: false,
			maxRetriesOn503: 0,
			http: {
				agents: {
					"http:": config.server.proxyKeepAlive
						? keepAliveAgent
						: noKeepAliveAgent,
					"https:": httpsAgent,
				},
				requestOptions: {
					timeout: config.server.proxyTimeout,
				},
			},
			replyOptions: {
				maxRetriesOn503: 0,
				retryDelay: () => null,
				getUpstream: (request: any) => {
					return (request as any).tmpUpstream || "http://localhost:3000";
				},
				rewriteRequestHeaders: rewriteHeaders,
				rewriteHeaders: (headers: any) => {
					const rawSetCookie = headers["set-cookie"];
					if (rawSetCookie !== undefined) {
						const list = Array.isArray(rawSetCookie)
							? rawSetCookie
							: [String(rawSetCookie)];
						const filtered = list.filter((entry) => {
							const name = String(entry).split("=", 1)[0]?.trim().toLowerCase();
							return !PROTECTED_NOCR_COOKIES.has(name);
						});
						if (filtered.length === 0) {
							delete headers["set-cookie"];
						} else {
							headers["set-cookie"] = filtered;
						}
					}
					return headers;
				},
				onError: (reply: any, { error }: { error: any }) => {
					setCorsHeaders(reply);
					if (reply.sent) return;
					const isTimeout =
						error?.statusCode === 504 ||
						error?.code === "ETIMEDOUT" ||
						error?.code === "UND_ERR_HEADERS_TIMEOUT" ||
						error?.code === "UND_ERR_CONNECT_TIMEOUT" ||
						error?.name === "HttpRequestTimeoutError" ||
						error?.name === "TimeoutError";
					const status = isTimeout ? 504 : 502;
					const label = isTimeout ? "Gateway Timeout" : "Bad Gateway";
					logger.warn("HTTP proxy upstream error ({status}): {message}", {
						status,
						message: error?.message || String(error),
					});
					reply.status(status).send({
						error: label,
						message: isTimeout
							? "Upstream workspace timed out"
							: "Upstream workspace is unreachable",
					});
				},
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

					// Prevent upstream cookie-tossing of nocr_* cookies and preserve gateway-minted cookies
					stripProtectedUpstreamCookies(reply);
					const gatewayCookies = (request as any)._gatewaySetCookies as
						| string[]
						| undefined;
					if (gatewayCookies?.length) {
						appendSetCookie(reply, gatewayCookies);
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
			preHandler: [rateLimitHook, proxyPreHandler, captureGatewayCookiesHook],
		} as any,
	);
}
