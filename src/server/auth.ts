import { getLogger } from "@logtape/logtape";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
	WORKSPACE_ID_REGEX,
} from "~/auth/index.js";
import { config } from "~/config/index.js";
import {
	createSessionCookie,
	DEFAULT_NAMESPACE,
	decryptRefreshToken,
	encryptRefreshToken,
	extractTokenFromCookie,
	getSessionKey,
	hasRequiredRole,
	hasRequiredScope,
	isAdminUser,
	MODE,
	reconstructSessionPayload,
	requestContextStore,
	resolveNamespace,
	validateTokenAudience,
	verifySessionCookie,
	verifyToken,
} from "~/k8s/index.js";
import {
	getBasePrefix,
	getRequestHostAndProto,
	setCorsHeaders,
} from "./helpers.js";
import { authorizeAndResolveWorkspaceProxy } from "./proxy-common.js";

const logger = getLogger(["nogoo9", "auth"]);

const cachedTokenEndpoint = new Map<string, string>();
const lastDiscoveryFetch = new Map<string, number>();
const DISCOVERY_CACHE_TTL = 300000; // 5 minutes

async function getTokenEndpoint(): Promise<string> {
	const tokenUrl = config.auth.serverTokenUrl;
	if (tokenUrl) {
		return tokenUrl;
	}

	const discoveryUrl = config.auth.serverDiscoveryUrl;
	if (!discoveryUrl) {
		throw new Error(
			"Neither OAUTH_SERVER_TOKEN_URL nor OAUTH_SERVER_DISCOVERY_URL is configured on the server",
		);
	}

	const cached = cachedTokenEndpoint.get(discoveryUrl);
	const lastFetch = lastDiscoveryFetch.get(discoveryUrl) ?? 0;
	if (cached && Date.now() - lastFetch < DISCOVERY_CACHE_TTL) {
		return cached;
	}

	try {
		const res = await fetch(discoveryUrl, {
			signal: AbortSignal.timeout(5000),
		});
		if (!res.ok) {
			throw new Error(`OIDC Discovery returned HTTP ${res.status}`);
		}
		const data = (await res.json()) as { token_endpoint?: string };
		if (!data.token_endpoint) {
			throw new Error("OIDC Discovery response is missing token_endpoint");
		}
		cachedTokenEndpoint.set(discoveryUrl, data.token_endpoint);
		lastDiscoveryFetch.set(discoveryUrl, Date.now());
		return data.token_endpoint;
	} catch (err) {
		logger.error("Failed to fetch OIDC discovery document: {error}", {
			error: err instanceof Error ? err.message : String(err),
		});
		if (cached) {
			return cached;
		}
		throw err;
	}
}

export {
	computeRefreshCookieTtl,
	computeTokenCookieTtl,
} from "~/auth/index.js";

import {
	_testInflightRefreshes,
	_testRecentRefreshes,
	deduplicateRefreshCall,
	OidcRefreshError,
	type RefreshResult,
	_resetRefreshCachesForTesting as resetSingleflightCachesForTesting,
} from "./auth-singleflight.js";

export function _resetRefreshCachesForTesting(): void {
	resetSingleflightCachesForTesting();
	cachedTokenEndpoint.clear();
	lastDiscoveryFetch.clear();
}

export { _testInflightRefreshes, _testRecentRefreshes, OidcRefreshError };

function stripTokenQueryParam(rawUrl: string): string {
	try {
		const url = new URL(rawUrl, "http://localhost");
		if (url.searchParams.has("token")) {
			url.searchParams.delete("token");
		}
		return `${url.pathname}${url.search}${url.hash}`;
	} catch {
		return rawUrl;
	}
}

/**
 * Performs a refresh token exchange against the OIDC provider.
 * Uses singleflight deduplication: concurrent calls with the same
 * refresh token share a single in-flight request to avoid race
 * conditions with refresh token rotation, while validating `expectedAudience`
 * per caller using each request's own host/proto.
 */
export async function performTokenRefresh(
	request: FastifyRequest | any,
	decryptedRefresh: string,
	_sessKeyOrBasePrefix?: string,
	maybeBasePrefix?: string,
): Promise<RefreshResult> {
	const basePrefix =
		maybeBasePrefix !== undefined
			? maybeBasePrefix
			: typeof _sessKeyOrBasePrefix === "string" &&
					(_sessKeyOrBasePrefix === "" || _sessKeyOrBasePrefix.startsWith("/"))
				? _sessKeyOrBasePrefix
				: getBasePrefix();

	const result = await deduplicateRefreshCall(decryptedRefresh, () =>
		executeTokenRefresh(decryptedRefresh),
	);

	let expectedAudience: string | undefined;
	try {
		const { host, proto } = getRequestHostAndProto(request);
		expectedAudience = `${proto}://${host}${basePrefix}`;
	} catch (_) {}
	validateTokenAudience(result.jwtPayload, expectedAudience);

	return result;
}

/**
 * Core refresh token exchange logic — called at most once per
 * unique refresh token via the singleflight wrapper above.
 * Intentionally pure and caller-agnostic (no request-specific expectedAudience).
 */
async function executeTokenRefresh(
	decryptedRefresh: string,
): Promise<RefreshResult> {
	let tokenEndpoint: string;
	try {
		tokenEndpoint = await getTokenEndpoint();
	} catch (err) {
		throw new OidcRefreshError(
			err instanceof Error ? err.message : String(err),
			{ isDefinitiveRejection: false },
		);
	}
	const clientId = config.auth.clientId || "";
	const clientSecret = config.auth.clientSecret || "";

	const params = new URLSearchParams({
		grant_type: "refresh_token",
		refresh_token: decryptedRefresh,
	});
	if (clientId) params.set("client_id", clientId);
	if (clientSecret) params.set("client_secret", clientSecret);

	let refreshRes: Response;
	try {
		refreshRes = await fetch(tokenEndpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body: params.toString(),
			signal: AbortSignal.timeout(5000),
		});
	} catch (err) {
		throw new OidcRefreshError(
			`OIDC refresh request failed: ${err instanceof Error ? err.message : String(err)}`,
			{ isDefinitiveRejection: false },
		);
	}

	if (!refreshRes.ok) {
		const errText = await refreshRes.text().catch(() => "");
		let errorCode: string | undefined;
		try {
			const parsedErr = JSON.parse(errText) as { error?: unknown };
			if (typeof parsedErr?.error === "string") {
				errorCode = parsedErr.error;
			}
		} catch (_) {}
		const isDefinitiveRejection =
			refreshRes.status === 400 ||
			refreshRes.status === 401 ||
			errorCode === "invalid_grant" ||
			errorCode === "invalid_token";
		throw new OidcRefreshError(
			`OIDC refresh endpoint returned HTTP ${refreshRes.status}: ${errText}`,
			{
				statusCode: refreshRes.status,
				errorCode,
				isDefinitiveRejection,
			},
		);
	}

	let tokenData: {
		access_token?: string;
		refresh_token?: string;
		refresh_expires_in?: number;
		error?: string;
	};
	try {
		tokenData = (await refreshRes.json()) as typeof tokenData;
	} catch {
		throw new OidcRefreshError("OIDC refresh response contained invalid JSON", {
			statusCode: refreshRes.status,
			isDefinitiveRejection: false,
		});
	}

	if (
		tokenData.error === "invalid_grant" ||
		tokenData.error === "invalid_token"
	) {
		throw new OidcRefreshError(
			`OIDC refresh rejected with ${tokenData.error}`,
			{
				statusCode: refreshRes.status,
				errorCode: tokenData.error,
				isDefinitiveRejection: true,
			},
		);
	}

	if (!tokenData.access_token) {
		throw new OidcRefreshError(
			"OIDC refresh response did not contain access_token",
			{ statusCode: refreshRes.status, isDefinitiveRejection: false },
		);
	}

	// Verify signature, exp, nbf, iss without embedding caller-specific expectedAudience
	let jwtPayload: any;
	try {
		jwtPayload = await verifyToken(tokenData.access_token);
	} catch (err) {
		throw new OidcRefreshError(
			`Refreshed access token verification failed: ${err instanceof Error ? err.message : String(err)}`,
			{ isDefinitiveRejection: false },
		);
	}
	const rotatedRefreshToken = tokenData.refresh_token || decryptedRefresh;

	return {
		jwtPayload,
		token: tokenData.access_token,
		rotatedRefreshToken,
		refreshExpiresIn:
			typeof tokenData.refresh_expires_in === "number"
				? tokenData.refresh_expires_in
				: undefined,
	};
}

async function sendErrorResponse(
	request: FastifyRequest,
	reply: FastifyReply,
	status: number,
	error: string,
	message: string,
	basePrefix: string,
) {
	(request as any)._authResponseSent = true;
	const acceptHeader = request.headers.accept || "";
	if (request.method === "GET" && acceptHeader.includes("text/html")) {
		const redirectUrl = `${basePrefix || ""}/error.html?error=${encodeURIComponent(
			error,
		)}&message=${encodeURIComponent(message)}`;
		reply.redirect(redirectUrl);
		await reply;
		return reply;
	}

	reply.status(status);
	setCorsHeaders(reply);
	reply.send({
		error,
		message,
	});
	await reply;
	return reply;
}

export function registerAuthHooks(
	api: FastifyInstance,
	deps: {
		getK8sContext: () => any;
	},
) {
	const basePrefix = getBasePrefix();

	const sessionCookiePath = `${basePrefix}/`;

	const emitSessionCookie = (
		reply: FastifyReply,
		payload: Record<string, unknown>,
		sessKey: string,
		secureCookie: boolean,
	) => {
		const sessCookie = createSessionCookie(
			payload,
			sessKey,
			config.auth.sessionTtlSeconds,
			config.auth.subJsonPath,
			config.auth.rolesJsonPath,
			config.auth.scopeJsonPath,
		);
		appendSetCookie(
			reply,
			formatCookie(
				"nocr_sess",
				sessCookie,
				{
					path: sessionCookiePath,
					httpOnly: true,
					sameSite: "Lax",
					maxAge: config.auth.sessionTtlSeconds,
				},
				secureCookie,
			),
		);
	};

	const emitRefreshCookie = (
		reply: FastifyReply,
		rotatedRefreshToken: string,
		refreshExpiresIn: number | undefined,
		sessKey: string,
		secureCookie: boolean,
	) => {
		const encryptedNewRefresh = encryptRefreshToken(
			rotatedRefreshToken,
			sessKey,
		);
		const refreshTtl = computeRefreshCookieTtl(refreshExpiresIn);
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

	const emitTokenCookie = (
		reply: FastifyReply,
		rawToken: string,
		payload: Record<string, unknown>,
		workspaceId: string,
		secureCookie: boolean,
	) => {
		const tokenPath = `${basePrefix}/route/${workspaceId}/`;
		const tokenTtl = computeTokenCookieTtl(payload);
		if (tokenTtl > 0) {
			appendSetCookie(
				reply,
				formatCookie(
					"nocr_token",
					rawToken,
					{
						path: tokenPath,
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
				formatClearCookie("nocr_token", tokenPath, secureCookie),
			);
		}
	};

	// Global hooks for token parsing
	api.addHook("preHandler", async (request, reply) => {
		if (!config.auth.enabled) {
			return;
		}

		const reqPathOnly = (request.url || "").split("?")[0] || "";
		const isExplicitRefreshRoute = reqPathOnly.endsWith("/_auth/refresh");
		const isLogoutRoute =
			request.method === "POST" &&
			(reqPathOnly === `${basePrefix}/logout` ||
				reqPathOnly === `${basePrefix}/mcp/logout`);
		const workspaceIdParam = (
			request.params as { workspaceId?: string } | undefined
		)?.workspaceId;
		const validWorkspaceId =
			workspaceIdParam && WORKSPACE_ID_REGEX.test(workspaceIdParam)
				? workspaceIdParam
				: undefined;
		const tokenCookiePath = validWorkspaceId
			? `${basePrefix}/route/${validWorkspaceId}/`
			: "/";

		let token: string | null = null;
		let tokenSource: "bearer" | "query" | "cookie" | null = null;
		const authHeader = request.headers.authorization;
		if (authHeader?.toLowerCase().startsWith("bearer ")) {
			token = authHeader.substring(7);
			tokenSource = "bearer";
		} else {
			try {
				const urlObj = new URL(
					request.url,
					`http://${request.headers.host || "localhost"}`,
				);
				const queryToken = urlObj.searchParams.get("token");
				if (queryToken) {
					token = queryToken;
					tokenSource = "query";
				}
			} catch (_) {}
			if (!token) {
				const cookieToken = extractTokenFromCookie(
					request.headers.cookie,
					"nocr_token",
				);
				if (cookieToken) {
					token = cookieToken;
					tokenSource = "cookie";
				}
			}
		}

		let jwtPayload: any;
		let authError: Error | null = null;

		const sessKey = getSessionKey();
		const secureCookie = resolveCookieSecure(request);

		const tryAuthenticateSessionCookie = () => {
			if (!sessKey) return false;
			const sessCookie = extractTokenFromCookie(
				request.headers.cookie,
				"nocr_sess",
			);
			if (!sessCookie) return false;
			const sessPayload = verifySessionCookie(sessCookie, sessKey);
			if (!sessPayload) return false;
			jwtPayload = reconstructSessionPayload(
				sessPayload.sub,
				sessPayload.roles,
				sessPayload.scopes,
			);
			(request as any).sessionAuthenticated = true;
			authError = null;
			logger.debug("Authenticated via session cookie for user {sub}", {
				sub: sessPayload.sub,
			});
			if (!isLogoutRoute) {
				emitSessionCookie(reply, jwtPayload, sessKey, secureCookie);
			}
			return true;
		};

		// Check nocr_sess session cookie before JWT verification when no token is present
		if (!token && sessKey) {
			tryAuthenticateSessionCookie();
		}

		if (!jwtPayload && token) {
			try {
				let expectedAudience: string | undefined;
				try {
					const { host, proto } = getRequestHostAndProto(request);
					expectedAudience = `${proto}://${host}${basePrefix}`;
				} catch (_) {}
				jwtPayload = await verifyToken(token, expectedAudience);

				// Validate user identity claim is K8s-label-safe before creating session cookies
				try {
					extractUserIdentity(jwtPayload, config.auth.subJsonPath);
				} catch (idErr) {
					if (idErr instanceof InvalidUserIdentityError) {
						(request as any).invalidIdentityError = idErr;
						(request as any).jwtPayload = undefined;
						(request as any).token = undefined;
						(request as any).authError = idErr;
						return;
					}
					throw idErr;
				}

				// Mint nocr_sess on successful JWT verification
				if (jwtPayload && sessKey && !isLogoutRoute) {
					emitSessionCookie(reply, jwtPayload, sessKey, secureCookie);
				}
			} catch (err) {
				authError = err instanceof Error ? err : new Error(String(err));
				logger.warn("Token verification failed: {error}", {
					error: authError.message,
				});
				jwtPayload = undefined;
				token = null;
				if (tokenSource === "cookie") {
					appendSetCookie(
						reply,
						formatClearCookie("nocr_token", tokenCookiePath, secureCookie),
					);
				}
			}
		}

		// Try transparent token refresh using nocr_refresh cookie if not authenticated
		// (skip explicit /_auth/refresh and POST /logout calls)
		let refreshDefinitivelyRejected = false;
		if (
			!jwtPayload &&
			!isExplicitRefreshRoute &&
			!isLogoutRoute &&
			config.auth.enabled &&
			sessKey
		) {
			const refreshCookie = extractTokenFromCookie(
				request.headers.cookie,
				"nocr_refresh",
			);
			if (refreshCookie) {
				try {
					const decryptedRefresh = decryptRefreshToken(refreshCookie, sessKey);
					if (decryptedRefresh) {
						logger.debug(
							"Attempting transparent token refresh using refresh cookie",
						);
						const result = await performTokenRefresh(
							request,
							decryptedRefresh,
							sessKey,
							basePrefix,
						);

						let refreshedSub = "";
						try {
							refreshedSub = extractUserIdentity(
								result.jwtPayload,
								config.auth.subJsonPath,
							);
						} catch (idErr) {
							if (idErr instanceof InvalidUserIdentityError) {
								(request as any).invalidIdentityError = idErr;
								(request as any).jwtPayload = undefined;
								(request as any).token = undefined;
								(request as any).authError = idErr;
								return;
							}
							throw idErr;
						}

						jwtPayload = result.jwtPayload;
						token = result.token;
						authError = null;

						logger.info("Transparent token refresh successful for user {sub}", {
							sub: refreshedSub,
						});

						emitSessionCookie(reply, jwtPayload, sessKey, secureCookie);
						emitRefreshCookie(
							reply,
							result.rotatedRefreshToken,
							result.refreshExpiresIn,
							sessKey,
							secureCookie,
						);
						if (validWorkspaceId) {
							emitTokenCookie(
								reply,
								token,
								jwtPayload,
								validWorkspaceId,
								secureCookie,
							);
						}
						reply.header("x-refreshed-token", token);
					}
				} catch (err) {
					logger.warn("Failed transparent token refresh: {error}", {
						error: err instanceof Error ? err.message : String(err),
					});
					// Clear the stale refresh cookie ONLY on definitive IdP token rejection
					if (err instanceof OidcRefreshError && err.isDefinitiveRejection) {
						refreshDefinitivelyRejected = true;
						appendSetCookie(
							reply,
							formatClearCookie(
								"nocr_refresh",
								sessionCookiePath,
								secureCookie,
							),
						);
					}
				}
			}
		}

		// If an expired/invalid nocr_token cookie was cleared and refresh was absent or transiently unavailable,
		// fall through cleanly to nocr_sess so active sessions remain authenticated.
		if (
			!jwtPayload &&
			tokenSource === "cookie" &&
			!refreshDefinitivelyRejected &&
			sessKey
		) {
			tryAuthenticateSessionCookie();
		}

		(request as any).jwtPayload = jwtPayload;
		(request as any).token = token;
		(request as any).authError = authError;
	});

	// Global hook for AsyncLocalStorage context run
	api.addHook("preHandler", (request, _reply, done) => {
		requestContextStore.run({ jwtPayload: (request as any).jwtPayload }, () => {
			done();
		});
	});

	// Authentication guards
	const requireAuth = async (request: FastifyRequest, reply: FastifyReply) => {
		if (!config.auth.enabled) {
			return;
		}

		const invalidIdentityError = (request as any).invalidIdentityError as
			| InvalidUserIdentityError
			| undefined;
		if (invalidIdentityError) {
			return await sendErrorResponse(
				request,
				reply,
				403,
				"Forbidden",
				`${invalidIdentityError.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
				basePrefix,
			);
		}

		const jwtPayload = (request as any).jwtPayload;
		const authError = (request as any).authError;

		if (!jwtPayload) {
			const acceptHeader = request.headers.accept || "";
			if (request.method === "GET" && acceptHeader.includes("text/html")) {
				(request as any)._authResponseSent = true;
				const currentUrl = stripTokenQueryParam(request.url);
				const loginUrl = `${basePrefix || ""}/?redirect_uri=${encodeURIComponent(currentUrl)}`;
				reply.redirect(loginUrl);
				await reply;
				return reply;
			}

			const { host, proto } = getRequestHostAndProto(request);
			const metadataUrl = `${proto}://${host}${basePrefix}/.well-known/oauth-protected-resource`;

			reply.header(
				"WWW-Authenticate",
				`Bearer resource_metadata="${metadataUrl}"`,
			);
			reply.header("Link", `<${metadataUrl}>; rel="oauth-protected-resource"`);

			const message = authError
				? `Unauthorized: ${authError.message}. Access token is missing, expired, or invalid.`
				: "Unauthorized: Valid JWT token required. Please check your credentials/cookies.";
			return await sendErrorResponse(
				request,
				reply,
				401,
				"Unauthorized",
				message,
				basePrefix,
			);
		}
	};

	const requireMcpAuth = async (
		request: FastifyRequest,
		reply: FastifyReply,
	) => {
		await requireAuth(request, reply);
		if (
			(request as any)._authResponseSent ||
			reply.sent ||
			reply.raw.headersSent
		) {
			return reply;
		}

		if (config.auth.enabled) {
			const jwtPayload = (request as any).jwtPayload;
			try {
				if (isAdminUser(jwtPayload)) {
					return;
				}
			} catch (err) {
				if (err instanceof InvalidUserIdentityError) {
					return sendErrorResponse(
						request,
						reply,
						403,
						"Forbidden",
						`${err.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
						basePrefix,
					);
				}
				throw err;
			}

			const requiredScope = config.auth.requiredReadScope;
			if (
				requiredScope &&
				!hasRequiredScope(jwtPayload, requiredScope, config.auth.scopeJsonPath)
			) {
				const presentScopes = extractUserScopes(
					jwtPayload,
					config.auth.scopeJsonPath,
				);
				return sendErrorResponse(
					request,
					reply,
					403,
					"Forbidden",
					`Missing required scope: "${requiredScope}". The scopes present in your token are: ${JSON.stringify(presentScopes)}. Scope check JSONPath configuration is "${config.auth.scopeJsonPath}".`,
					basePrefix,
				);
			}

			const requiredRole = config.auth.requiredReadRole;
			if (
				requiredRole &&
				!hasRequiredRole(jwtPayload, requiredRole, config.auth.rolesJsonPath)
			) {
				const userRoles = extractUserRoles(
					jwtPayload,
					config.auth.rolesJsonPath,
				);
				return sendErrorResponse(
					request,
					reply,
					403,
					"Forbidden",
					`Missing required role: "${requiredRole}". The roles present in your token are: ${JSON.stringify(userRoles)}. Role check JSONPath configuration is "${config.auth.rolesJsonPath}".`,
					basePrefix,
				);
			}
		}
	};

	const requireRouteAuth = async (
		request: FastifyRequest,
		reply: FastifyReply,
	) => {
		await requireAuth(request, reply);
		if (
			(request as any)._authResponseSent ||
			reply.sent ||
			reply.raw.headersSent
		) {
			return reply;
		}

		if (config.auth.enabled) {
			const jwtPayload = (request as any).jwtPayload;
			try {
				if (isAdminUser(jwtPayload)) {
					return;
				}
			} catch (err) {
				if (err instanceof InvalidUserIdentityError) {
					return sendErrorResponse(
						request,
						reply,
						403,
						"Forbidden",
						`${err.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
						basePrefix,
					);
				}
				throw err;
			}

			const isRead =
				request.method === "GET" ||
				request.method === "HEAD" ||
				request.method === "OPTIONS";
			const requiredScope = isRead
				? config.auth.requiredReadScope
				: config.auth.requiredWriteScope;

			if (
				requiredScope &&
				!hasRequiredScope(jwtPayload, requiredScope, config.auth.scopeJsonPath)
			) {
				const presentScopes = extractUserScopes(
					jwtPayload,
					config.auth.scopeJsonPath,
				);
				return sendErrorResponse(
					request,
					reply,
					403,
					"Forbidden",
					`Missing required scope: "${requiredScope}". The scopes present in your token are: ${JSON.stringify(presentScopes)}. Scope check JSONPath configuration is "${config.auth.scopeJsonPath}".`,
					basePrefix,
				);
			}

			const requiredRole = isRead
				? config.auth.requiredReadRole
				: config.auth.requiredWriteRole;

			if (
				requiredRole &&
				!hasRequiredRole(jwtPayload, requiredRole, config.auth.rolesJsonPath)
			) {
				const userRoles = extractUserRoles(
					jwtPayload,
					config.auth.rolesJsonPath,
				);
				return sendErrorResponse(
					request,
					reply,
					403,
					"Forbidden",
					`Missing required role: "${requiredRole}". The roles present in your token are: ${JSON.stringify(userRoles)}. Role check JSONPath configuration is "${config.auth.rolesJsonPath}".`,
					basePrefix,
				);
			}
		}
	};

	const proxyPreHandler = async (
		request: FastifyRequest,
		reply: FastifyReply,
	) => {
		const { workspaceId } = request.params as { workspaceId: string };
		try {
			const ns = resolveNamespace(undefined, MODE, DEFAULT_NAMESPACE);
			const k8sCtx = deps.getK8sContext();
			const secureCookie = resolveCookieSecure(request);

			const resolution = await authorizeAndResolveWorkspaceProxy({
				k8sContext: k8sCtx,
				namespace: ns,
				workspaceId,
				rawPath: request.url,
				method: request.method,
				isWebSocket: false,
				skipApiMatching: Boolean(
					(
						request.routeOptions?.config as
							| { isWorkspaceAuthRoute?: boolean }
							| undefined
					)?.isWorkspaceAuthRoute,
				),
				jwtPayload: (request as any).jwtPayload,
				rawToken: (request as any).token || null,
				usedSessionCookie: Boolean((request as any).sessionAuthenticated),
				basePrefix,
				invalidIdentityError: (request as any).invalidIdentityError,
				authError: (request as any).authError,
				attemptRefresh: async () => {
					const sessKey = getSessionKey();
					const refreshCookie = extractTokenFromCookie(
						request.headers.cookie,
						"nocr_refresh",
					);
					if (!sessKey || !refreshCookie) return null;
					const decryptedRefresh = decryptRefreshToken(refreshCookie, sessKey);
					if (!decryptedRefresh) return null;
					try {
						const result = await performTokenRefresh(
							request,
							decryptedRefresh,
							sessKey,
							basePrefix,
						);
						extractUserIdentity(result.jwtPayload, config.auth.subJsonPath);
						return result;
					} catch (err) {
						if (err instanceof InvalidUserIdentityError) {
							throw err;
						}
						if (err instanceof OidcRefreshError && err.isDefinitiveRejection) {
							appendSetCookie(
								reply,
								formatClearCookie(
									"nocr_refresh",
									sessionCookiePath,
									secureCookie,
								),
							);
						}
						return null;
					}
				},
			});

			if (resolution.annotations) {
				(request as any).workspaceAnnotations = resolution.annotations;
			}

			if (resolution.refreshed) {
				const sessKey = getSessionKey();
				(request as any).jwtPayload = resolution.jwtPayload;
				(request as any).token = resolution.rawToken;
				(request as any).authError = null;
				(request as any).sessionAuthenticated = false;

				if (sessKey && resolution.jwtPayload) {
					emitSessionCookie(
						reply,
						resolution.jwtPayload,
						sessKey,
						secureCookie,
					);
					emitRefreshCookie(
						reply,
						resolution.refreshed.rotatedRefreshToken,
						resolution.refreshed.refreshExpiresIn,
						sessKey,
						secureCookie,
					);
					if (resolution.rawToken && resolution.ok) {
						emitTokenCookie(
							reply,
							resolution.rawToken,
							resolution.jwtPayload,
							workspaceId,
							secureCookie,
						);
					}
				}
				if (resolution.rawToken) {
					reply.header("x-refreshed-token", resolution.rawToken);
				}
			}

			if (!resolution.ok) {
				if (resolution.invalidIdentityError) {
					return sendErrorResponse(
						request,
						reply,
						403,
						"Forbidden",
						`${resolution.invalidIdentityError.message} Check AUTH_SUB_JSONPATH (currently: ${config.auth.subJsonPath}).`,
						basePrefix,
					);
				}

				if (resolution.status === 401 && resolution.requireAuthRedirect) {
					const acceptHeader = request.headers.accept || "";
					if (request.method === "GET" && acceptHeader.includes("text/html")) {
						(request as any)._authResponseSent = true;
						const currentUrl = stripTokenQueryParam(request.url);
						const loginUrl = `${basePrefix || ""}/?redirect_uri=${encodeURIComponent(currentUrl)}`;
						reply.redirect(loginUrl);
						await reply;
						return reply;
					}
					const { host, proto } = getRequestHostAndProto(request);
					const metadataUrl = `${proto}://${host}${basePrefix}/.well-known/oauth-protected-resource`;
					reply.header(
						"WWW-Authenticate",
						`Bearer resource_metadata="${metadataUrl}"`,
					);
					reply.header(
						"Link",
						`<${metadataUrl}>; rel="oauth-protected-resource"`,
					);
				}

				if (resolution.status === 405 && resolution.allowMethods?.length) {
					reply.header("Allow", resolution.allowMethods.join(", "));
				}

				return sendErrorResponse(
					request,
					reply,
					resolution.status,
					resolution.error,
					resolution.message,
					basePrefix,
				);
			}

			if (resolution.rewrittenUrl && request.raw) {
				request.raw.url = resolution.rewrittenUrl;
			}

			const upstreamHost = resolution.podIP.includes(":")
				? `[${resolution.podIP}]`
				: resolution.podIP;
			const upstreamUrl = `http://${upstreamHost}:${resolution.port}`;
			(request as any).tmpUpstream = upstreamUrl;
			(request as any).workspaceId = workspaceId;
			(request as any).workspaceAnnotations = resolution.annotations;
			(request as any).isAdmin = resolution.isAdmin;

			logger.info(
				"Resolved workspace {workspaceId} upstream to {upstreamUrl}",
				{ workspaceId, upstreamUrl },
			);
		} catch (err) {
			logger.error("Failed to resolve workspace {workspaceId}: {error}", {
				workspaceId,
				error: err,
			});
			return sendErrorResponse(
				request,
				reply,
				500,
				"Internal Server Error",
				"Internal Server Error",
				basePrefix,
			);
		}
	};

	return {
		requireAuth,
		requireMcpAuth,
		requireRouteAuth,
		proxyPreHandler,
	};
}
