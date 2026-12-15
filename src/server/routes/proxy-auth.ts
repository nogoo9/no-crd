import { getLogger } from "@logtape/logtape";
import type { FastifyInstance } from "fastify";

declare module "fastify" {
	interface FastifyContextConfig {
		isWorkspaceAuthRoute?: boolean;
	}
}

import {
	appendSetCookie,
	computeRefreshCookieTtl,
	computeTokenCookieTtl,
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	formatClearCookie,
	formatCookie,
	InvalidUserIdentityError,
	resolveCookieSecure,
} from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	createSessionCookie,
	DEFAULT_NAMESPACE,
	decryptRefreshToken,
	encryptRefreshToken,
	extractTokenFromCookie,
	getSessionKey,
	isAdminUser,
	MODE,
	resolveNamespace,
	TokenAudienceError,
	verifySessionCookie,
} from "~/k8s/index.js";
import { OidcRefreshError, performTokenRefresh } from "~/server/auth.js";
import {
	getBasePrefix,
	getRequestHostAndProto,
	setCorsHeaders,
} from "~/server/helpers.js";
import {
	checkRouteScopeAndRole,
	findWorkspacePod,
	isCallerAuthorizedForVisibility,
	isWorkspaceAuthModeEnabled,
	WORKSPACE_ID_REGEX,
} from "~/server/proxy-common.js";
import type { RouteDeps } from "./index.js";

const logger = getLogger(["nogoo9", "routes", "proxy-auth"]);

/**
 * Registers workspace-scoped OAuth and token authentication API routes.
 *
 * Routes registered:
 * - GET `/route/:workspaceId/_auth/token`
 * - GET `/route/:workspaceId/_auth/authorize`
 * - POST `/route/:workspaceId/_auth/refresh`
 */
export function registerProxyAuthRoutes(
	api: FastifyInstance,
	deps: RouteDeps,
): void {
	const { proxyPreHandler } = deps.guards;
	const basePrefix = getBasePrefix();

	// 1. Path-scoped token retrieval endpoint
	api.get(
		"/route/:workspaceId/_auth/token",
		{
			config: {
				isWorkspaceAuthRoute: true,
				rateLimit: {
					max: config.server.rateLimitMax,
					timeWindow: config.server.rateLimitWindow,
				},
			},
			preHandler: proxyPreHandler,
		},
		async (request, reply) => {
			setCorsHeaders(reply);

			const annotations = (request as any).workspaceAnnotations || {};
			if (!isWorkspaceAuthModeEnabled(annotations, "token-api")) {
				reply.status(403);
				return reply.send({
					error: "Forbidden",
					message: "token-api mode is not enabled for this workspace",
				});
			}

			const token = (request as any).token;
			let session: {
				sub: string;
				roles: string[];
				scopes: string[];
				iat?: number;
				exp?: number;
			} | null = null;

			const sessKey = getSessionKey();
			const sessCookie = extractTokenFromCookie(
				request.headers.cookie,
				"nocr_sess",
			);
			if (sessCookie && sessKey) {
				const verified = verifySessionCookie(sessCookie, sessKey);
				if (verified) {
					session = {
						sub: verified.sub,
						roles: verified.roles,
						scopes: verified.scopes,
						iat: verified.iat,
						exp: verified.exp,
					};
				}
			}

			if (!session && (request as any).jwtPayload) {
				const jwtPayload = (request as any).jwtPayload as Record<
					string,
					unknown
				>;
				let sub = "";
				try {
					sub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
				} catch {
					if (typeof jwtPayload.sub === "string") {
						sub = jwtPayload.sub;
					} else if (typeof jwtPayload.name === "string") {
						sub = jwtPayload.name;
					}
				}

				const roles = extractUserRoles(jwtPayload, config.auth.rolesJsonPath);
				const scopes = extractUserScopes(jwtPayload, config.auth.scopeJsonPath);

				session = {
					sub,
					roles,
					scopes,
					iat: typeof jwtPayload.iat === "number" ? jwtPayload.iat : undefined,
					exp: typeof jwtPayload.exp === "number" ? jwtPayload.exp : undefined,
				};
			}

			return {
				token: token || null,
				session,
			};
		},
	);

	// 2. Redirect authorize endpoint
	api.get(
		"/route/:workspaceId/_auth/authorize",
		{
			config: {
				isWorkspaceAuthRoute: true,
				rateLimit: {
					max: config.server.rateLimitMax,
					timeWindow: config.server.rateLimitWindow,
				},
			},
			preHandler: proxyPreHandler,
		},
		async (request, reply) => {
			setCorsHeaders(reply);

			const annotations = (request as any).workspaceAnnotations || {};
			if (!isWorkspaceAuthModeEnabled(annotations, "token-api")) {
				reply.status(403);
				return reply.send({
					error: "Forbidden",
					message: "token-api mode is not enabled for this workspace",
				});
			}

			const { workspaceId } = request.params as { workspaceId: string };
			const query = request.query as {
				redirect_uri?: string;
				response_mode?: string;
			};
			const redirectUri = query.redirect_uri;
			const responseMode = query.response_mode ?? "fragment";

			if (responseMode !== "query" && responseMode !== "fragment") {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "response_mode must be 'query' or 'fragment'",
				});
			}

			if (!redirectUri) {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "Missing redirect_uri query parameter",
				});
			}

			// Reject backslashes and ASCII control characters before URL parsing
			// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional security validation for redirect_uri
			if (/[\x00-\x1f\x7f\\]/.test(redirectUri)) {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "Invalid characters in redirect_uri",
				});
			}

			let relativePath = "";
			try {
				const { host, proto } = getRequestHostAndProto(request);
				const baseUrl = new URL(`${proto}://${host}`);
				const url = new URL(redirectUri, baseUrl);
				if (
					url.host !== baseUrl.host ||
					(url.protocol !== "http:" && url.protocol !== "https:")
				) {
					reply.status(400);
					return reply.send({
						error: "Bad Request",
						message: "redirect_uri must be same-origin",
					});
				}
				const workspacePrefix = `${basePrefix}/route/${workspaceId}`;
				if (
					url.pathname !== workspacePrefix &&
					!url.pathname.startsWith(`${workspacePrefix}/`)
				) {
					reply.status(400);
					return reply.send({
						error: "Bad Request",
						message: "redirect_uri must stay within workspace route prefix",
					});
				}
				relativePath = url.pathname + url.search + url.hash;
				if (!relativePath.startsWith("/") || relativePath.startsWith("//")) {
					reply.status(400);
					return reply.send({
						error: "Bad Request",
						message: "Invalid redirect_uri path",
					});
				}
			} catch {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "Invalid redirect_uri format",
				});
			}

			const token = (request as any).token as string | undefined;
			if (!token) {
				reply.status(401);
				return reply.send({
					error: "Unauthorized",
					message: "Access token required for authorization redirect",
				});
			}

			const separator =
				responseMode === "query"
					? relativePath.includes("?")
						? "&"
						: "?"
					: "#";
			const redirectUrl = `${relativePath}${separator}token=${encodeURIComponent(token)}`;

			return reply.redirect(redirectUrl);
		},
	);

	// 3. Refresh endpoint for SPAs
	api.post(
		"/route/:workspaceId/_auth/refresh",
		{
			config: {
				rateLimit: {
					max: config.server.rateLimitMax,
					timeWindow: config.server.rateLimitWindow,
				},
			},
		},
		async (request, reply) => {
			setCorsHeaders(reply);

			const { workspaceId } = request.params as { workspaceId: string };
			if (!workspaceId || !WORKSPACE_ID_REGEX.test(workspaceId)) {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "Invalid workspace ID",
				});
			}

			if (!config.auth.enabled) {
				reply.status(400);
				return reply.send({
					error: "Bad Request",
					message: "Authentication is not enabled",
				});
			}

			const sessKey = getSessionKey();
			const encryptedRefresh = extractTokenFromCookie(
				request.headers.cookie,
				"nocr_refresh",
			);
			if (!encryptedRefresh || !sessKey) {
				reply.status(401);
				return reply.send({
					error: "Unauthorized",
					message: "No refresh token cookie found",
				});
			}

			const decryptedRefresh = decryptRefreshToken(encryptedRefresh, sessKey);
			if (!decryptedRefresh) {
				reply.status(401);
				return reply.send({
					error: "Unauthorized",
					message: "Invalid or corrupted refresh token cookie",
				});
			}

			const ns = resolveNamespace(undefined, MODE, DEFAULT_NAMESPACE);
			const k8sCtx = deps.getK8sContext();
			let pod: Awaited<ReturnType<typeof findWorkspacePod>>;
			try {
				pod = await findWorkspacePod(k8sCtx.coreApi, ns, workspaceId);
			} catch (err) {
				logger.error(
					"Failed to lookup workspace pod during _auth/refresh: {error}",
					{
						error: err,
					},
				);
				reply.status(500);
				return reply.send({
					error: "Internal Server Error",
					message: "Internal Server Error",
				});
			}

			if (!pod) {
				reply.status(404);
				return reply.send({
					error: "Not Found",
					message: `Workspace "${workspaceId}" not found`,
				});
			}

			const annotations = pod.metadata?.annotations || {};
			if (!isWorkspaceAuthModeEnabled(annotations, "token-api")) {
				reply.status(403);
				return reply.send({
					error: "Forbidden",
					message: "token-api mode is not enabled for this workspace",
				});
			}

			const secureCookie = resolveCookieSecure(request);
			const sessionCookiePath = `${basePrefix}/`;
			const tokenCookiePath = `${basePrefix}/route/${workspaceId}/`;
			const isNoAuth = isWorkspaceAuthModeEnabled(annotations, "no-auth");
			const podSub =
				pod.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB] ||
				pod.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB];

			const checkAuthorizedForWorkspace = (
				payload: Record<string, unknown>,
			):
				| { ok: true }
				| { ok: false; status: number; error: string; message: string } => {
				if (isNoAuth) {
					return { ok: true };
				}
				const userSub = extractUserIdentity(payload, config.auth.subJsonPath);
				const isAdmin = isAdminUser(payload);
				const routeAuth = checkRouteScopeAndRole(payload, "GET", isAdmin);
				if (!routeAuth.ok) {
					return {
						ok: false,
						status: 403,
						error: "Forbidden",
						message: routeAuth.message,
					};
				}
				if (
					!isCallerAuthorizedForVisibility({
						visibility: "private",
						podSub,
						userSub,
						isAdmin,
						jwtPayload: payload,
					})
				) {
					return {
						ok: false,
						status: 403,
						error: "Forbidden",
						message: `Access Denied: Caller "${userSub}" does not own workspace "${workspaceId}".`,
					};
				}
				return { ok: true };
			};

			// Authorize caller identity BEFORE refreshing if already authenticated (e.g. via nocr_sess)
			const preJwtPayload = (request as any).jwtPayload as
				| Record<string, unknown>
				| undefined;
			const preInvalidIdentityError = (request as any).invalidIdentityError as
				| InvalidUserIdentityError
				| undefined;
			if (preInvalidIdentityError && !isNoAuth) {
				reply.status(403);
				return reply.send({
					error: "Forbidden",
					message: `${preInvalidIdentityError.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
				});
			}
			if (preJwtPayload) {
				try {
					const preCheck = checkAuthorizedForWorkspace(preJwtPayload);
					if (!preCheck.ok) {
						reply.status(preCheck.status);
						return reply.send({
							error: preCheck.error,
							message: preCheck.message,
						});
					}
				} catch (err) {
					if (err instanceof InvalidUserIdentityError) {
						reply.status(403);
						return reply.send({
							error: "Forbidden",
							message: `${err.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
						});
					}
					reply.status(403);
					return reply.send({
						error: "Forbidden",
						message: "Forbidden",
					});
				}
			}

			let result: Awaited<ReturnType<typeof performTokenRefresh>>;
			try {
				result = await performTokenRefresh(
					request,
					decryptedRefresh,
					sessKey,
					basePrefix,
				);
			} catch (err) {
				logger.warn("Token refresh failed on _auth/refresh: {error}", {
					error: err instanceof Error ? err.message : String(err),
				});
				if (err instanceof TokenAudienceError) {
					reply.status(401);
					return reply.send({
						error: "Unauthorized",
						message: err.message,
					});
				}
				if (err instanceof OidcRefreshError && err.isDefinitiveRejection) {
					appendSetCookie(
						reply,
						formatClearCookie("nocr_refresh", sessionCookiePath, secureCookie),
					);
					reply.status(401);
					return reply.send({
						error: "Unauthorized",
						message: "Failed to refresh token",
					});
				}
				reply.status(503);
				return reply.send({
					error: "Service Unavailable",
					message: "Identity provider temporarily unavailable",
				});
			}

			const persistRotatedSessionAndRefreshCookies = () => {
				const newSessCookie = createSessionCookie(
					result.jwtPayload,
					sessKey,
					config.auth.sessionTtlSeconds,
					config.auth.subJsonPath,
					config.auth.rolesJsonPath,
					config.auth.scopeJsonPath,
				);
				const encryptedNewRefresh = encryptRefreshToken(
					result.rotatedRefreshToken,
					sessKey,
				);
				const refreshTtl = computeRefreshCookieTtl(result.refreshExpiresIn);

				appendSetCookie(
					reply,
					formatCookie(
						"nocr_sess",
						newSessCookie,
						{
							path: sessionCookiePath,
							httpOnly: true,
							sameSite: "Lax",
							maxAge: config.auth.sessionTtlSeconds,
						},
						secureCookie,
					),
				);
				appendSetCookie(
					reply,
					formatCookie(
						"nocr_refresh",
						encryptedNewRefresh,
						{
							path: sessionCookiePath,
							httpOnly: true,
							sameSite: "Lax",
							maxAge: refreshTtl,
						},
						secureCookie,
					),
				);
			};

			try {
				const postCheck = checkAuthorizedForWorkspace(result.jwtPayload);
				if (!postCheck.ok) {
					// Never burn a rotated single-use refresh token when refresh ran before 403
					if (result.rotatedRefreshToken !== decryptedRefresh) {
						try {
							persistRotatedSessionAndRefreshCookies();
						} catch {}
					}
					reply.status(postCheck.status);
					return reply.send({
						error: postCheck.error,
						message: postCheck.message,
					});
				}
			} catch (err) {
				if (err instanceof InvalidUserIdentityError) {
					reply.status(403);
					return reply.send({
						error: "Forbidden",
						message: `${err.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
					});
				}
				reply.status(403);
				return reply.send({
					error: "Forbidden",
					message: "Forbidden",
				});
			}

			persistRotatedSessionAndRefreshCookies();
			const tokenTtl = computeTokenCookieTtl(result.jwtPayload);
			if (tokenTtl > 0) {
				appendSetCookie(
					reply,
					formatCookie(
						"nocr_token",
						result.token,
						{
							path: tokenCookiePath,
							httpOnly: true,
							sameSite: "Lax",
							maxAge: tokenTtl,
						},
						secureCookie,
					),
				);
			} else {
				appendSetCookie(
					reply,
					formatClearCookie("nocr_token", tokenCookiePath, secureCookie),
				);
			}
			reply.header("x-refreshed-token", result.token);

			return { token: result.token };
		},
	);
}
