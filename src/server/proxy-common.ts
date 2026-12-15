import path from "node:path";
import type * as k8s from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	InvalidUserIdentityError,
	WORKSPACE_ID_REGEX,
} from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	hasRequiredRole,
	hasRequiredScope,
	isAdminUser,
	type K8sContext,
	parseWorkspaceApis,
	type WorkspaceApi,
} from "~/k8s/index.js";

export { WORKSPACE_ID_REGEX };

const logger = getLogger(["nogoo9", "proxy-common"]);

const FORBIDDEN_STRIPPED_HEADERS = new Set([
	"host",
	"x-user-sub",
	"x-user-roles",
	"x-workspace-jwt",
	"x-forwarded-user",
	"x-forwarded-email",
]);

const NOCR_COOKIE_NAMES = new Set(["nocr_sess", "nocr_refresh", "nocr_token"]);

export interface ProxyRefreshAttemptResult {
	jwtPayload: Record<string, unknown>;
	token: string;
	rotatedRefreshToken: string;
	refreshExpiresIn?: number;
}

export type NormalizeSubpathResult =
	| { ok: true; subpath: string; encodedSubpath: string }
	| { ok: false; status: 400 | 403; error: string };

export type ProxyResolutionResult =
	| {
			ok: true;
			pod: k8s.V1Pod;
			podIP: string;
			port: string;
			annotations: Record<string, string>;
			isNoAuth: boolean;
			matchedApi: WorkspaceApi | null;
			subpath: string;
			upstreamPath: string;
			rewrittenUrl: string | null;
			jwtPayload: Record<string, unknown> | undefined;
			rawToken: string | null;
			userSub: string;
			isAdmin: boolean;
			refreshed: ProxyRefreshAttemptResult | null;
	  }
	| {
			ok: false;
			status: 400 | 401 | 403 | 404 | 405 | 500 | 503;
			error: string;
			message: string;
			allowMethods?: string[];
			requireAuthRedirect?: boolean;
			invalidIdentityError?: InvalidUserIdentityError;
			annotations?: Record<string, string>;
			jwtPayload?: Record<string, unknown>;
			rawToken?: string | null;
			refreshed?: ProxyRefreshAttemptResult | null;
	  };

/**
 * Checks if a specific workspace auth mode annotation is enabled on the workspace pod.
 */
export function isWorkspaceAuthModeEnabled(
	annotations: Record<string, string>,
	mode: string,
): boolean {
	const authMode = annotations[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE] || "";
	return authMode
		.split(",")
		.map((m) => m.trim().toLowerCase())
		.includes(mode.toLowerCase());
}

/**
 * Picks the active pod among candidate pods for a workspace (newest creationTimestamp,
 * preferring Running pods with an assigned podIP).
 */
export function selectActiveWorkspacePod(pods: k8s.V1Pod[]): k8s.V1Pod {
	const sortedPods = [...pods].sort((a, b) => {
		const timeA = new Date(a.metadata?.creationTimestamp || 0).getTime();
		const timeB = new Date(b.metadata?.creationTimestamp || 0).getTime();
		return timeB - timeA;
	});
	return (
		sortedPods.find((p) => p.status?.phase === "Running" && p.status?.podIP) ||
		sortedPods[0]!
	);
}

/**
 * Builds the Kubernetes label selector for looking up workspace pods,
 * enforcing `nogoo9/managed-by=nogoo9-spawner` when `MANAGED_ONLY=true` (ADR-008).
 */
export function buildWorkspaceLabelSelector(workspaceId: string): string {
	const parts = [
		`${ANNOTATION_KEYS.TYPE}=workspace`,
		`${ANNOTATION_KEYS.WORKSPACE_ID}=${workspaceId}`,
	];
	if (config.k8s.managedOnly) {
		parts.push(`${ANNOTATION_KEYS.MANAGED_BY}=nogoo9-spawner`);
	}
	return parts.join(",");
}

/**
 * Discovers the active workspace pod in a namespace by its workspace ID label.
 */
export async function findWorkspacePod(
	coreApi: k8s.CoreV1Api,
	ns: string,
	workspaceId: string,
): Promise<k8s.V1Pod | null> {
	if (!WORKSPACE_ID_REGEX.test(workspaceId)) {
		return null;
	}
	const labelSelector = buildWorkspaceLabelSelector(workspaceId);
	const res = await coreApi.listNamespacedPod({
		namespace: ns,
		labelSelector,
	});
	if (!res.items || res.items.length === 0) {
		return null;
	}
	return selectActiveWorkspacePod(res.items);
}

function hasDangerousPathChars(value: string): boolean {
	const lower = value.toLowerCase();
	return (
		lower.includes("%2e") ||
		lower.includes("%2f") ||
		lower.includes("%5c") ||
		value.includes("\\") ||
		/(^|\/)\.\.(\/|$)/.test(value)
	);
}

function normalizePosixWithTrailingSlash(raw: string): string {
	const rooted = raw.startsWith("/") ? raw : `/${raw}`;
	let normalized = path.posix.normalize(rooted);
	if (raw.endsWith("/") && normalized !== "/" && !normalized.endsWith("/")) {
		normalized += "/";
	}
	return normalized;
}

/**
 * Strictly normalizes and validates a proxied workspace URL subpath, rejecting control
 * characters, malformed percent-encoding, multi-pass encoded slashes/dots, backslashes, and `..`
 * traversal attempts before any routing or API prefix matching occurs.
 * Preserves valid raw URL percent-encoding (e.g. `%20`, `%23`, `%3F`) in `encodedSubpath`.
 */
export function normalizeSubpath(
	rawUrlPath: string,
	stripPrefix: string,
): NormalizeSubpathResult {
	if (/[\r\n\0]/.test(rawUrlPath)) {
		return {
			ok: false,
			status: 400,
			error: "Invalid control character in URL path",
		};
	}

	const qIndex = rawUrlPath.indexOf("?");
	const pathOnly = qIndex !== -1 ? rawUrlPath.substring(0, qIndex) : rawUrlPath;
	const rawSubpath =
		stripPrefix && pathOnly.startsWith(stripPrefix)
			? pathOnly.slice(stripPrefix.length) || "/"
			: pathOnly || "/";

	if (hasDangerousPathChars(rawSubpath)) {
		return {
			ok: false,
			status: 403,
			error: "Path traversal or encoded separator is forbidden",
		};
	}

	let decoded: string;
	try {
		decoded = decodeURIComponent(rawSubpath);
	} catch {
		return {
			ok: false,
			status: 400,
			error: "Malformed percent-encoding in URL path",
		};
	}

	if (/[\r\n\0]/.test(decoded)) {
		return {
			ok: false,
			status: 400,
			error: "Invalid control character in decoded URL path",
		};
	}

	if (hasDangerousPathChars(decoded)) {
		return {
			ok: false,
			status: 403,
			error: "Path traversal or encoded separator is forbidden",
		};
	}

	// Iteratively decode additional percent-encoding passes (e.g. %25%32%65 -> %2e -> .)
	let current = decoded;
	for (let pass = 0; pass < 3; pass++) {
		if (!/%[0-9a-f]{2}/i.test(current)) {
			break;
		}
		let next: string;
		try {
			next = decodeURIComponent(current);
		} catch {
			// Literal '%' decoded from valid '%25' (e.g. '/file%25foo' -> '/file%foo')
			break;
		}
		if (next === current) {
			break;
		}
		if (/[\r\n\0]/.test(next)) {
			return {
				ok: false,
				status: 400,
				error: "Invalid control character in decoded URL path",
			};
		}
		if (hasDangerousPathChars(next)) {
			return {
				ok: false,
				status: 403,
				error: "Path traversal or encoded separator is forbidden",
			};
		}
		current = next;
	}

	const subpath = normalizePosixWithTrailingSlash(decoded);
	const encodedSubpath = normalizePosixWithTrailingSlash(rawSubpath);

	return { ok: true, subpath, encodedSubpath };
}

/**
 * Canonicalizes an API path annotation (trims whitespace, ensures leading `/`,
 * strips trailing slashes while preserving root `"/"`).
 */
export function normalizeApiPath(rawPath: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return "/";
	const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
	const stripped = withLeading.replace(/\/+$/, "");
	return stripped || "/";
}

/**
 * Evaluates workspace pod ownership/visibility ACL rules for a caller.
 */
export function isCallerAuthorizedForVisibility(input: {
	visibility: string;
	podSub?: string;
	userSub: string;
	isAdmin: boolean;
	jwtPayload: Record<string, unknown>;
}): boolean {
	const { podSub, userSub, isAdmin, jwtPayload } = input;
	const rawVisibility = (input.visibility || "").trim();
	if (!rawVisibility) {
		return userSub === podSub;
	}
	const lower = rawVisibility.toLowerCase();
	if (lower === "internal") {
		return true;
	}
	if (lower === "admin") {
		return userSub === podSub || isAdmin;
	}
	if (lower.startsWith("scope:")) {
		const requiredScope = rawVisibility.slice(6).trim();
		if (!requiredScope) {
			return false;
		}
		return hasRequiredScope(
			jwtPayload,
			requiredScope,
			config.auth.scopeJsonPath,
			true,
		);
	}
	if (lower.startsWith("role:")) {
		const requiredRole = rawVisibility.slice(5).trim();
		if (!requiredRole) {
			return false;
		}
		return hasRequiredRole(
			jwtPayload,
			requiredRole,
			config.auth.rolesJsonPath,
			true,
		);
	}
	if (lower === "private") {
		return userSub === podSub;
	}
	const subjects = rawVisibility
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return userSub === podSub || subjects.includes(userSub);
}

/**
 * Checks route-level scope and role requirements (skipped for `isAdmin` callers).
 */
export function checkRouteScopeAndRole(
	jwtPayload: Record<string, unknown>,
	method: string,
	isAdmin: boolean,
): { ok: true } | { ok: false; message: string } {
	if (isAdmin) return { ok: true };

	const upperMethod = method.toUpperCase();
	const isRead =
		upperMethod === "GET" ||
		upperMethod === "HEAD" ||
		upperMethod === "OPTIONS";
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
		return {
			ok: false,
			message: `Missing required scope: "${requiredScope}". The scopes present in your token are: ${JSON.stringify(presentScopes)}. Scope check JSONPath configuration is "${config.auth.scopeJsonPath}".`,
		};
	}

	const requiredRole = isRead
		? config.auth.requiredReadRole
		: config.auth.requiredWriteRole;
	if (
		requiredRole &&
		!hasRequiredRole(jwtPayload, requiredRole, config.auth.rolesJsonPath)
	) {
		const userRoles = extractUserRoles(jwtPayload, config.auth.rolesJsonPath);
		return {
			ok: false,
			message: `Missing required role: "${requiredRole}". The roles present in your token are: ${JSON.stringify(userRoles)}. Role check JSONPath configuration is "${config.auth.rolesJsonPath}".`,
		};
	}

	return { ok: true };
}

/**
 * Unified workspace routing resolver and authorization gate shared by HTTP proxy,
 * WebSocket upgrade handler, and `_auth/*` preHandlers.
 */
export async function authorizeAndResolveWorkspaceProxy(input: {
	k8sContext: K8sContext;
	namespace: string;
	workspaceId: string;
	rawPath: string;
	method: string;
	isWebSocket?: boolean;
	skipApiMatching?: boolean;
	jwtPayload: Record<string, unknown> | undefined;
	rawToken: string | null;
	usedSessionCookie: boolean;
	basePrefix: string;
	invalidIdentityError?: InvalidUserIdentityError;
	authError?: Error | null;
	attemptRefresh?: () => Promise<ProxyRefreshAttemptResult | null>;
}): Promise<ProxyResolutionResult> {
	const { workspaceId, namespace, k8sContext, basePrefix, method } = input;
	if (!workspaceId || !WORKSPACE_ID_REGEX.test(workspaceId)) {
		return {
			ok: false,
			status: 400,
			error: "Bad Request",
			message: "Invalid or missing workspace ID",
		};
	}

	const qIndex = input.rawPath.indexOf("?");
	const rawPathOnly =
		qIndex !== -1 ? input.rawPath.substring(0, qIndex) : input.rawPath;
	const rawQuery = qIndex !== -1 ? input.rawPath.substring(qIndex) : "";

	const prefixedRoute = basePrefix ? `${basePrefix}/route/${workspaceId}` : "";
	const bareRoute = `/route/${workspaceId}`;
	const stripPrefix =
		prefixedRoute && rawPathOnly.startsWith(prefixedRoute)
			? prefixedRoute
			: bareRoute;

	const normalizedResult = normalizeSubpath(rawPathOnly, stripPrefix);
	if (!normalizedResult.ok) {
		return {
			ok: false,
			status: normalizedResult.status,
			error: normalizedResult.status === 400 ? "Bad Request" : "Forbidden",
			message: normalizedResult.error,
		};
	}
	const { subpath, encodedSubpath } = normalizedResult;

	let pod: k8s.V1Pod;
	let jwtPayload = input.jwtPayload;
	let rawToken = input.rawToken;
	let invalidIdentityError = input.invalidIdentityError;
	let refreshed: ProxyRefreshAttemptResult | null = null;

	try {
		const res = await k8sContext.coreApi.listNamespacedPod({
			namespace,
			labelSelector: buildWorkspaceLabelSelector(workspaceId),
		});

		if (!res.items || res.items.length === 0) {
			if (config.auth.enabled) {
				if (invalidIdentityError) {
					return {
						ok: false,
						status: 403,
						error: "Forbidden",
						message: invalidIdentityError.message,
						invalidIdentityError,
					};
				}
				if (!jwtPayload) {
					return {
						ok: false,
						status: 401,
						error: "Unauthorized",
						message: input.authError
							? `Unauthorized: ${input.authError.message}. Access token is missing, expired, or invalid.`
							: "Unauthorized: Valid JWT token required. Please check your credentials/cookies.",
						requireAuthRedirect: true,
					};
				}
				try {
					const isAdmin = isAdminUser(jwtPayload);
					const routeAuth = checkRouteScopeAndRole(jwtPayload, method, isAdmin);
					if (!routeAuth.ok) {
						return {
							ok: false,
							status: 403,
							error: "Forbidden",
							message: routeAuth.message,
						};
					}
				} catch (err) {
					if (err instanceof InvalidUserIdentityError) {
						return {
							ok: false,
							status: 403,
							error: "Forbidden",
							message: err.message,
							invalidIdentityError: err,
						};
					}
					throw err;
				}
			}

			return {
				ok: false,
				status: 404,
				error: "Not Found",
				message: `Workspace "${workspaceId}" not found in Kubernetes namespace "${namespace}".`,
			};
		}

		pod = selectActiveWorkspacePod(res.items);
	} catch (err) {
		logger.error("Failed to list pods during proxy resolution: {error}", {
			error: err,
		});
		return {
			ok: false,
			status: 500,
			error: "Internal Server Error",
			message: "Failed to retrieve workspace status from cluster.",
		};
	}

	const annotations = pod.metadata?.annotations || {};
	const isNoAuth = isWorkspaceAuthModeEnabled(annotations, "no-auth");
	const requireToken =
		annotations[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN] === "true";

	// Match API annotations longest-path-first using normalized subpath & method
	const apis = input.skipApiMatching ? [] : parseWorkspaceApis(annotations);
	const targetPortAnnotation = annotations[ANNOTATION_KEYS.WORKSPACE_PORT];
	const workspacePort = String(
		targetPortAnnotation || config.k8s.defaultWorkspacePort || "3000",
	);
	let port = workspacePort;
	let matchedApi: WorkspaceApi | null = null;
	let methodMismatchApis: WorkspaceApi[] = [];
	let allowMethods: string[] = [];
	let apiStripped = false;
	let upstreamSubpath = encodedSubpath;

	const upperMethod = method.toUpperCase();
	const normalizedApis = apis.map((api) => ({
		api,
		apiPath: normalizeApiPath(api.path),
	}));
	normalizedApis.sort((a, b) => b.apiPath.length - a.apiPath.length);

	const matchingByPath = normalizedApis.filter(({ apiPath }) =>
		apiPath === "/"
			? true
			: subpath === apiPath || subpath.startsWith(`${apiPath}/`),
	);

	if (matchingByPath.length > 0) {
		const longestPath = matchingByPath[0]!.apiPath;
		const longestCandidates = matchingByPath.filter(
			(item) => item.apiPath === longestPath,
		);

		const isMethodAllowed = (api: WorkspaceApi): boolean => {
			const methods = api.method
				? api.method
						.split(",")
						.map((m) => m.trim().toUpperCase())
						.filter(Boolean)
				: [];
			if (methods.length === 0 || methods.includes("*")) {
				return true;
			}
			if (input.isWebSocket) {
				return methods.some(
					(m) => m === "WS" || m === "WEBSOCKET" || m === upperMethod,
				);
			}
			return methods.includes(upperMethod);
		};

		const matchedEntry = longestCandidates.find(({ api }) =>
			isMethodAllowed(api),
		);
		if (matchedEntry) {
			matchedApi = matchedEntry.api;
			port = String(matchedApi.port);
			if (port !== workspacePort) {
				apiStripped = true;
				if (longestPath === "/") {
					upstreamSubpath = encodedSubpath;
				} else if (
					encodedSubpath === longestPath ||
					encodedSubpath.startsWith(`${longestPath}/`)
				) {
					upstreamSubpath = encodedSubpath.slice(longestPath.length) || "/";
				} else {
					const decodedRest = subpath.slice(longestPath.length) || "/";
					upstreamSubpath =
						decodedRest
							.split("/")
							.map((seg) => encodeURIComponent(seg))
							.join("/") || "/";
				}
			}
		} else {
			methodMismatchApis = longestCandidates.map((c) => c.api);
			const allowSet = new Set<string>();
			for (const c of methodMismatchApis) {
				if (c.method) {
					for (const m of c.method
						.split(",")
						.map((item) => item.trim().toUpperCase())
						.filter(Boolean)) {
						allowSet.add(m);
					}
				}
			}
			allowMethods = Array.from(allowSet);
		}
	}

	let userSub = "anonymous";
	let isAdmin = false;

	if (config.auth.enabled && !isNoAuth) {
		if (invalidIdentityError) {
			return {
				ok: false,
				status: 403,
				error: "Forbidden",
				message: invalidIdentityError.message,
				invalidIdentityError,
				annotations,
			};
		}

		if (!jwtPayload) {
			return {
				ok: false,
				status: 401,
				error: "Unauthorized",
				message: input.authError
					? `Unauthorized: ${input.authError.message}. Access token is missing, expired, or invalid.`
					: "Unauthorized: Valid JWT token required. Please check your credentials/cookies.",
				requireAuthRedirect: true,
				annotations,
			};
		}

		const authorizePayload = (
			payload: Record<string, unknown>,
			currentRefreshed: ProxyRefreshAttemptResult | null,
			currentRawToken: string | null,
		):
			| { ok: true; userSub: string; isAdmin: boolean }
			| ProxyResolutionResult => {
			let resolvedAdmin = false;
			let resolvedSub = "anonymous";
			try {
				resolvedAdmin = isAdminUser(payload);
				resolvedSub = extractUserIdentity(payload, config.auth.subJsonPath);
			} catch (err) {
				if (err instanceof InvalidUserIdentityError) {
					invalidIdentityError = err;
					return {
						ok: false,
						status: 403,
						error: "Forbidden",
						message: err.message,
						invalidIdentityError: err,
						annotations,
						...(currentRefreshed
							? {
									refreshed: currentRefreshed,
									jwtPayload: payload,
									rawToken: currentRawToken,
								}
							: {}),
					};
				}
				return {
					ok: false,
					status: 401,
					error: "Unauthorized",
					message: `Failed to extract user identity from JWT: ${err instanceof Error ? err.message : String(err)}. Check AUTH_SUB_JSONPATH setting (currently: ${config.auth.subJsonPath}).`,
					requireAuthRedirect: true,
					annotations,
				};
			}

			const routeAuth = checkRouteScopeAndRole(payload, method, resolvedAdmin);
			if (!routeAuth.ok) {
				return {
					ok: false,
					status: 403,
					error: "Forbidden",
					message: routeAuth.message,
					annotations,
					...(currentRefreshed
						? {
								refreshed: currentRefreshed,
								jwtPayload: payload,
								rawToken: currentRawToken,
							}
						: {}),
				};
			}

			const podSub =
				pod.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB] ||
				pod.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB];

			let visibilityAuthorized = false;
			let visibilityLabel = "private";
			if (input.skipApiMatching) {
				visibilityLabel = "private";
				visibilityAuthorized = isCallerAuthorizedForVisibility({
					visibility: "private",
					podSub,
					userSub: resolvedSub,
					isAdmin: resolvedAdmin,
					jwtPayload: payload,
				});
			} else if (methodMismatchApis.length > 0) {
				visibilityLabel = methodMismatchApis
					.map((a) => a.visibility ?? "private")
					.join(" | ");
				visibilityAuthorized = methodMismatchApis.some((api) =>
					isCallerAuthorizedForVisibility({
						visibility: api.visibility ?? "private",
						podSub,
						userSub: resolvedSub,
						isAdmin: resolvedAdmin,
						jwtPayload: payload,
					}),
				);
			} else {
				visibilityLabel = matchedApi?.visibility ?? "private";
				visibilityAuthorized = isCallerAuthorizedForVisibility({
					visibility: visibilityLabel,
					podSub,
					userSub: resolvedSub,
					isAdmin: resolvedAdmin,
					jwtPayload: payload,
				});
			}

			if (!visibilityAuthorized) {
				return {
					ok: false,
					status: 403,
					error: "Forbidden",
					message: `Access Denied: Visibility mode is "${visibilityLabel}". Owner: "${podSub || "none"}", Caller: "${resolvedSub}".`,
					annotations,
					...(currentRefreshed
						? {
								refreshed: currentRefreshed,
								jwtPayload: payload,
								rawToken: currentRawToken,
							}
						: {}),
				};
			}

			return { ok: true, userSub: resolvedSub, isAdmin: resolvedAdmin };
		};

		// Authorize session/token identity BEFORE calling attemptRefresh() so unauthorized callers
		// do not trigger or burn a rotated refresh token at the IdP.
		const preAuth = authorizePayload(jwtPayload, null, rawToken);
		if (!preAuth.ok) {
			return preAuth;
		}
		userSub = preAuth.userSub;
		isAdmin = preAuth.isAdmin;

		if (requireToken && !rawToken) {
			if (input.usedSessionCookie && input.attemptRefresh) {
				try {
					refreshed = await input.attemptRefresh();
				} catch (err) {
					if (err instanceof InvalidUserIdentityError) {
						return {
							ok: false,
							status: 403,
							error: "Forbidden",
							message: err.message,
							invalidIdentityError: err,
							annotations,
						};
					}
					logger.warn(
						"Server-side refresh attempt failed for workspace {workspaceId}: {error}",
						{
							workspaceId,
							error: err instanceof Error ? err.message : String(err),
						},
					);
					refreshed = null;
				}
				if (refreshed) {
					jwtPayload = refreshed.jwtPayload;
					rawToken = refreshed.token;
					const postAuth = authorizePayload(jwtPayload, refreshed, rawToken);
					if (!postAuth.ok) {
						return postAuth;
					}
					userSub = postAuth.userSub;
					isAdmin = postAuth.isAdmin;
				}
			}
			if (!rawToken) {
				return {
					ok: false,
					status: 401,
					error: "Unauthorized",
					message:
						"This workspace strictly requires a valid OIDC access token, but only session authentication is present.",
					requireAuthRedirect: true,
					annotations,
				};
			}
		}
	}

	if (methodMismatchApis.length > 0) {
		return {
			ok: false,
			status: 405,
			error: "Method Not Allowed",
			message: `Method "${upperMethod}" is not allowed for path "${subpath}".`,
			allowMethods,
			annotations,
			...(refreshed ? { refreshed, jwtPayload, rawToken } : {}),
		};
	}

	if (pod.status?.phase !== "Running") {
		return {
			ok: false,
			status: 503,
			error: "Service Unavailable",
			message: `Workspace is not running. Current pod phase is "${pod.status?.phase || "Unknown"}". Waiting for pod to start.`,
			annotations,
			...(refreshed ? { refreshed, jwtPayload, rawToken } : {}),
		};
	}

	const podIP = pod.status?.podIP;
	if (!podIP) {
		return {
			ok: false,
			status: 503,
			error: "Service Unavailable",
			message:
				"Workspace IP address not assigned yet by Kubernetes cluster scheduler.",
			annotations,
			...(refreshed ? { refreshed, jwtPayload, rawToken } : {}),
		};
	}

	const envs = pod.spec?.containers?.[0]?.env || [];
	const hasSubfolder = envs.some((e) => e.name === "SUBFOLDER" && e.value);
	const upstreamPath =
		hasSubfolder && !apiStripped
			? `/route/${workspaceId}${upstreamSubpath}`
			: upstreamSubpath;
	const rewrittenUrl = `${stripPrefix}${upstreamPath}${rawQuery}`;

	return {
		ok: true,
		pod,
		podIP,
		port: String(port),
		annotations,
		isNoAuth,
		matchedApi,
		subpath,
		upstreamPath,
		rewrittenUrl,
		jwtPayload: isNoAuth ? undefined : jwtPayload,
		rawToken: isNoAuth ? null : rawToken,
		userSub,
		isAdmin,
		refreshed,
	};
}

function flattenCookieValues(value: string | string[]): string[] {
	const entries = Array.isArray(value) ? value : [value];
	const parts: string[] = [];
	for (const entry of entries) {
		for (const seg of String(entry).split(";")) {
			const trimmed = seg.trim();
			if (trimmed) {
				parts.push(trimmed);
			}
		}
	}
	return parts;
}

/**
 * Sanitizes incoming request headers before forwarding to workspace pods and injects
 * verified caller identity / workspace JWT headers only according to workspace mode.
 * Never injects identity or credential headers on `no-auth` workspaces.
 */
export function buildSanitizedUpstreamHeaders(input: {
	incomingHeaders: Record<string, string | string[] | undefined>;
	annotations?: Record<string, string>;
	jwtPayload?: Record<string, unknown>;
	rawToken?: string | null;
	isAdmin?: boolean;
}): Record<string, string> {
	const isNoAuth = isWorkspaceAuthModeEnabled(
		input.annotations || {},
		"no-auth",
	);
	const injectHeaders =
		!isNoAuth &&
		(config.auth.enabled ||
			isWorkspaceAuthModeEnabled(input.annotations || {}, "inject-headers"));

	const headers: Record<string, string> = {};
	const keptCookies: string[] = [];

	for (const [key, value] of Object.entries(input.incomingHeaders)) {
		if (value === undefined) continue;
		const lower = key.toLowerCase();
		if (FORBIDDEN_STRIPPED_HEADERS.has(lower)) continue;
		if (lower === "authorization") continue;

		if (lower === "cookie") {
			for (const part of flattenCookieValues(value)) {
				const eqIdx = part.indexOf("=");
				const cookieName = (eqIdx !== -1 ? part.slice(0, eqIdx) : part).trim();
				if (!NOCR_COOKIE_NAMES.has(cookieName.toLowerCase())) {
					keptCookies.push(part);
				}
			}
			continue;
		}

		const strVal = Array.isArray(value) ? value.join(", ") : String(value);
		headers[key] = strVal;
	}

	if (keptCookies.length > 0) {
		headers.cookie = keptCookies.join("; ");
	}

	if (injectHeaders) {
		if (input.jwtPayload) {
			let sub = "";
			try {
				sub = extractUserIdentity(input.jwtPayload, config.auth.subJsonPath);
			} catch {
				if (typeof input.jwtPayload.sub === "string") {
					sub = input.jwtPayload.sub;
				}
			}
			if (sub) {
				headers["x-user-sub"] = sub;
				headers["x-forwarded-user"] = sub;
			}
			const roles = extractUserRoles(
				input.jwtPayload,
				config.auth.rolesJsonPath,
			);
			if (roles.length > 0) {
				headers["x-user-roles"] = roles.join(",");
			}
			if (
				typeof input.jwtPayload.email === "string" &&
				input.jwtPayload.email
			) {
				headers["x-forwarded-email"] = input.jwtPayload.email;
			}
		}

		if (input.rawToken) {
			if (config.auth.injectWorkspaceJwt) {
				headers["x-workspace-jwt"] = input.rawToken;
			}
			headers.authorization = `Bearer ${input.rawToken}`;
		}
	}

	return headers;
}
