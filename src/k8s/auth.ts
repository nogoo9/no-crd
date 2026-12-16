import { AsyncLocalStorage } from "node:async_hooks";
import { getLogger } from "@logtape/logtape";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	InvalidUserIdentityError,
	trimChar,
} from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";

const logger = getLogger(["nogoo9", "k8s-auth"]);

export const requestContextStore = new AsyncLocalStorage<{
	jwtPayload?: any;
}>();

export { extractUserIdentity, InvalidUserIdentityError };

/**
 * Base64url decode a string.
 */
export function base64urlDecode(str: string): string {
	let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
	while (base64.length % 4) {
		base64 += "=";
	}
	// Support cross-runtime UTF-8 base64 decoding (Buffer in Node/Bun, TextDecoder in Deno/Browser)
	if (typeof Buffer !== "undefined") {
		return Buffer.from(base64, "base64").toString("utf8");
	}
	const binary = atob(base64);
	const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
	return new TextDecoder().decode(bytes);
}

/**
 * Decodes the JWT payload without signature verification.
 */
export function decodeJwtPayload(token: string): any {
	const parts = token.split(".");
	if (parts.length !== 3) {
		throw new Error("Invalid token format");
	}
	const payloadStr = base64urlDecode(parts[1]);
	return JSON.parse(payloadStr);
}

/**
 * Base64url decode a string to Uint8Array.
 */
export function base64urlDecodeToBuffer(str: string): Uint8Array {
	let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
	while (base64.length % 4) {
		base64 += "=";
	}
	const binary = atob(base64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
}

interface JWK {
	kty: string;
	kid?: string;
	alg?: string;
	crv?: string;
	[key: string]: any;
}

let jwksCache: JWK[] = [];
let jwksCacheTimestamp = 0;
let jwksCacheUri = "";
let jwksLastForceRefreshTimestamp = 0;
let inflightJwksFetch: Promise<JWK[]> | null = null;
const JWKS_CACHE_TTL = 300_000; // 5 minutes
const JWKS_FORCE_REFRESH_COOLDOWN = 10_000; // 10 seconds

/**
 * Clears the in-memory JWKS cache (for unit tests).
 *
 * @internal
 */
export function _resetJwksCacheForTesting(): void {
	jwksCache = [];
	jwksCacheTimestamp = 0;
	jwksCacheUri = "";
	jwksLastForceRefreshTimestamp = 0;
	inflightJwksFetch = null;
}

function isJwkCompatibleWithAlg(jwk: JWK, alg: "RS256" | "ES256"): boolean {
	if (jwk.use !== undefined && jwk.use !== "sig") {
		return false;
	}
	if (jwk.key_ops !== undefined) {
		if (!Array.isArray(jwk.key_ops) || !jwk.key_ops.includes("verify")) {
			return false;
		}
	}
	if (alg === "RS256") {
		return jwk.kty === "RSA" && (!jwk.alg || jwk.alg === "RS256");
	}
	return (
		jwk.kty === "EC" &&
		(!jwk.crv || jwk.crv === "P-256") &&
		(!jwk.alg || jwk.alg === "ES256")
	);
}

async function fetchJwks(
	jwksUri: string,
	forceRefresh = false,
): Promise<JWK[]> {
	const now = Date.now();
	if (jwksUri !== jwksCacheUri) {
		jwksCache = [];
		jwksCacheTimestamp = 0;
		jwksLastForceRefreshTimestamp = 0;
		jwksCacheUri = jwksUri;
		inflightJwksFetch = null;
	}

	if (forceRefresh) {
		if (
			jwksCache.length > 0 &&
			now - jwksLastForceRefreshTimestamp < JWKS_FORCE_REFRESH_COOLDOWN
		) {
			return jwksCache;
		}
	} else if (
		jwksCache.length > 0 &&
		now - jwksCacheTimestamp < JWKS_CACHE_TTL
	) {
		return jwksCache;
	}

	if (inflightJwksFetch) {
		return inflightJwksFetch;
	}

	inflightJwksFetch = (async () => {
		const hadKeysBefore = jwksCache.length > 0;
		try {
			let data: any = null;
			if (jwksUri.startsWith("http://") || jwksUri.startsWith("https://")) {
				const res = await fetch(jwksUri, {
					signal: AbortSignal.timeout(5000),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				data = await res.json();
			} else {
				const { readFileSync } = await import("node:fs");
				let filePath = jwksUri;
				if (jwksUri.startsWith("file://")) {
					try {
						const { fileURLToPath } = await import("node:url");
						filePath = fileURLToPath(jwksUri);
					} catch {
						filePath = jwksUri.substring(7);
						if (process.platform === "win32" && filePath.startsWith("/")) {
							filePath = filePath.substring(1);
						}
					}
				}
				const content = readFileSync(filePath, "utf-8");
				data = JSON.parse(content);
			}

			if (data && Array.isArray(data.keys)) {
				const fetchedAt = Date.now();
				jwksCache = data.keys;
				jwksCacheTimestamp = fetchedAt;
				if (forceRefresh && (hadKeysBefore || data.keys.length > 0)) {
					jwksLastForceRefreshTimestamp = fetchedAt;
				}
				return jwksCache;
			}
			return jwksCache;
		} catch (err) {
			logger.error("Failed to fetch JWKS from {jwksUri}: {error}", {
				jwksUri,
				error: err,
			});
			return jwksCache;
		} finally {
			inflightJwksFetch = null;
		}
	})();

	return inflightJwksFetch;
}

/**
 * Normalizes and checks if a requested resource URL is allowed under a configured resource URL.
 * Follows the standard MCP checkResourceAllowed logic with strict path-boundary matching.
 */
export function checkResourceAllowed({
	requestedResource,
	configuredResource,
}: {
	requestedResource: string;
	configuredResource: string;
}): boolean {
	if (
		typeof requestedResource !== "string" ||
		typeof configuredResource !== "string"
	) {
		return false;
	}
	try {
		const reqUrl = new URL(requestedResource);
		const confUrl = new URL(configuredResource);
		if (reqUrl.username || reqUrl.password) {
			return false;
		}
		if (reqUrl.protocol.toLowerCase() !== confUrl.protocol.toLowerCase()) {
			return false;
		}
		if (reqUrl.host.toLowerCase() !== confUrl.host.toLowerCase()) {
			return false;
		}
		const reqPath = trimChar(reqUrl.pathname, "/", "end") || "/";
		const confPath = trimChar(confUrl.pathname, "/", "end") || "/";
		if (confPath === "/") {
			return reqPath === "/" || reqPath.startsWith("/");
		}
		return reqPath === confPath || reqPath.startsWith(`${confPath}/`);
	} catch (_) {
		const normReq = trimChar(
			requestedResource.trim(),
			"/",
			"end",
		).toLowerCase();
		const normConf = trimChar(
			configuredResource.trim(),
			"/",
			"end",
		).toLowerCase();
		return normReq !== "" && normReq === normConf;
	}
}

/**
 * Typed error raised when a JWT's `aud` claim fails audience validation.
 */
export class TokenAudienceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "TokenAudienceError";
	}
}

/**
 * Validates only the audience (`aud`) claim of an already-verified JWT payload
 * against `config.auth.audience || expectedAudience`.
 */
export function validateTokenAudience(
	payload: unknown,
	expectedAudience?: string,
): void {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new TokenAudienceError("Invalid token payload");
	}
	const claims = payload as Record<string, unknown>;
	const targetAudience = config.auth.audience || expectedAudience;
	if (!targetAudience) {
		return;
	}
	if (claims.aud === undefined || claims.aud === null) {
		throw new TokenAudienceError(
			"Token is missing required audience (aud) claim",
		);
	}
	const rawAudiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (
		rawAudiences.length === 0 ||
		rawAudiences.some((a) => typeof a !== "string" || a.trim() === "")
	) {
		throw new TokenAudienceError("Invalid token audience (aud) claim");
	}
	const audiences = rawAudiences as string[];
	const allowed = audiences.some((a) =>
		checkResourceAllowed({
			requestedResource: a,
			configuredResource: targetAudience,
		}),
	);
	if (!allowed) {
		throw new TokenAudienceError(
			`Token audience '${String(claims.aud)}' does not match expected audience: ${targetAudience}`,
		);
	}
}

function validateTokenClaims(
	payload: any,
	opts: { requireExp: boolean; expectedAudience?: string },
): void {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("Invalid token payload");
	}
	const now = Math.floor(Date.now() / 1000);

	if (payload.exp !== undefined && payload.exp !== null) {
		if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
			throw new Error("Invalid token expiration (exp) claim");
		}
		if (payload.exp <= now) {
			logger.warn("Token verification failed: token is expired.");
			throw new Error("Token has expired");
		}
	} else if (opts.requireExp) {
		throw new Error("Token is missing required expiration (exp) claim");
	}

	if (payload.nbf !== undefined && payload.nbf !== null) {
		if (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf)) {
			throw new Error("Invalid token not-before (nbf) claim");
		}
		if (now + 30 < payload.nbf) {
			throw new Error("Token is not yet valid (nbf)");
		}
	}

	const expectedIssuer = config.auth.issuer;
	if (expectedIssuer && payload.iss !== expectedIssuer) {
		throw new Error(
			`Token issuer '${payload.iss}' does not match expected issuer: ${expectedIssuer}`,
		);
	}

	validateTokenAudience(payload, opts.expectedAudience);
}

/**
 * Verifies a token's signature and claims, returning its payload.
 * Supports symmetric HMAC (HS256), asymmetric public key PEM (RS256/ES256), dynamic JWKS URL keys, and OAuth Token Introspection (RFC 7662).
 */
export async function verifyToken(
	token: string,
	expectedAudience?: string,
): Promise<any> {
	const introspectionEndpoint = config.auth.introspectionEndpoint;

	if (introspectionEndpoint) {
		logger.debug("Performing token verification via introspection endpoint.");
		const clientId = config.auth.clientId || "";
		const clientSecret = config.auth.clientSecret || "";

		const params = new URLSearchParams({ token });
		if (clientId) params.set("client_id", clientId);
		if (clientSecret) params.set("client_secret", clientSecret);

		let response: Response;
		try {
			response = await fetch(introspectionEndpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: params.toString(),
				signal: AbortSignal.timeout(5000),
			});
		} catch (e) {
			logger.error("Token introspection fetch failed: {error}", { error: e });
			throw new Error("Introspection endpoint communication error");
		}

		if (!response.ok) {
			const _txt = await response.text();
			logger.warn("Token introspection returned non-OK status: {status}", {
				status: response.status,
			});
			throw new Error("Introspection token verification failed");
		}

		const data = await response.json();
		if (data?.active !== true) {
			throw new Error("Token is not active");
		}

		validateTokenClaims(data, { requireExp: false, expectedAudience });
		return data;
	}

	// 2. Default JWT validation path
	const parts = token.split(".");
	if (parts.length !== 3) {
		throw new Error("Invalid token format");
	}
	const header = JSON.parse(base64urlDecode(parts[0]));
	const payload = JSON.parse(base64urlDecode(parts[1]));
	if (!header || typeof header !== "object" || Array.isArray(header)) {
		throw new Error("Invalid token header");
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("Invalid token payload");
	}
	const signature = parts[2];

	// 2.1 Validate signature if required
	if (config.auth.verificationRequired) {
		const rawAlg = typeof header?.alg === "string" ? header.alg : "";
		if (!rawAlg || rawAlg.toLowerCase() === "none") {
			throw new Error(`Unsupported token algorithm: ${rawAlg || "missing"}`);
		}

		const publicKeyPem = config.auth.publicKey;
		const jwksUri = config.auth.jwksUri;
		const secret = config.auth.secret;
		const hasAsymmetric = Boolean(publicKeyPem || jwksUri);
		const hasSymmetric = Boolean(secret);

		const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
		const sigBytes = base64urlDecodeToBuffer(signature);
		let cryptoKey: CryptoKey | null = null;
		let algorithmName = "";

		if (rawAlg === "HS256") {
			if (hasAsymmetric) {
				throw new Error(
					"Algorithm HS256 is not allowed when asymmetric keys are configured",
				);
			}
			if (!hasSymmetric || !secret) {
				throw new Error("JWT_SECRET is not configured on the server");
			}
			algorithmName = "HMAC";
			cryptoKey = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode(secret),
				{ name: "HMAC", hash: { name: "SHA-256" } },
				false,
				["verify"],
			);
		} else if (rawAlg === "RS256" || rawAlg === "ES256") {
			if (!hasAsymmetric) {
				throw new Error(
					"Neither JWT_PUBLIC_KEY nor JWKS_URI is configured on the server",
				);
			}
			algorithmName = rawAlg === "RS256" ? "RSASSA-PKCS1-v1_5" : "ECDSA";

			if (publicKeyPem) {
				const pemContents = publicKeyPem
					.replace(/-----BEGIN PUBLIC KEY-----/g, "")
					.replace(/-----END PUBLIC KEY-----/g, "")
					.replace(/\s+/g, "");
				const derBytes = Uint8Array.from(atob(pemContents), (c) =>
					c.charCodeAt(0),
				);
				cryptoKey = await crypto.subtle.importKey(
					"spki",
					derBytes,
					{
						name: algorithmName,
						hash: { name: "SHA-256" },
						...(rawAlg === "ES256" ? { namedCurve: "P-256" } : {}),
					},
					false,
					["verify"],
				);
			} else if (jwksUri) {
				let keys = await fetchJwks(jwksUri);
				let jwk: JWK | undefined;

				if (header.kid !== undefined) {
					if (typeof header.kid !== "string" || header.kid.length === 0) {
						throw new Error("Invalid key id (kid) in token header");
					}
					jwk = keys.find((k) => k.kid === header.kid);
					if (!jwk) {
						keys = await fetchJwks(jwksUri, true);
						jwk = keys.find((k) => k.kid === header.kid);
					}
					if (!jwk) {
						throw new Error(`No key found in JWKS for kid: ${header.kid}`);
					}
				} else {
					if (keys.length === 1 && !keys[0]?.kid) {
						jwk = keys[0];
					} else {
						throw new Error("No key found in JWKS: token header missing kid");
					}
				}

				if (!isJwkCompatibleWithAlg(jwk, rawAlg)) {
					throw new Error(`Incompatible JWKS key for algorithm ${rawAlg}`);
				}

				cryptoKey = await crypto.subtle.importKey(
					"jwk",
					jwk,
					{
						name: jwk.kty === "RSA" ? "RSASSA-PKCS1-v1_5" : "ECDSA",
						hash: { name: "SHA-256" },
						...(jwk.kty === "EC" ? { namedCurve: "P-256" } : {}),
					},
					false,
					["verify"],
				);
			}
		} else {
			throw new Error(`Unsupported token algorithm: ${rawAlg}`);
		}

		if (!cryptoKey) {
			throw new Error("Verification key could not be resolved");
		}

		const isValid = await crypto.subtle.verify(
			(algorithmName === "HMAC"
				? "HMAC"
				: {
						name: algorithmName,
						...(algorithmName === "ECDSA" ? { hash: { name: "SHA-256" } } : {}),
					}) as any,
			cryptoKey,
			sigBytes as any,
			data as any,
		);

		if (!isValid) {
			throw new Error("Invalid token signature");
		}

		validateTokenClaims(payload, { requireExp: true, expectedAudience });
	} else {
		validateTokenClaims(payload, { requireExp: false, expectedAudience });
	}

	return payload;
}

/**
 * Checks if the configured admin role is present in the JWT roles.
 */
export function extractAdminRole(
	jwtPayload: unknown,
	jsonPathExpr = "$.realm_access.roles",
	adminRole = "nogoo9-admin",
): boolean {
	logger.debug(
		"Checking admin role in JWT payload using expression '{expr}' and role name '{role}'",
		{
			expr: jsonPathExpr,
			role: adminRole,
		},
	);
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return false;
	}
	return extractUserRoles(jwtPayload, jsonPathExpr).includes(adminRole);
}

/**
 * Utility to extract a cookie value from a `Cookie` header.
 *
 * @param cookieHeader The raw `Cookie` header value.
 * @param cookieName The name of the cookie to extract. Defaults to `"nocr_token"`.
 * @returns The cookie value, or undefined if not found.
 */
export function extractTokenFromCookie(
	cookieHeader: string | undefined | null,
	cookieName = "nocr_token",
): string | undefined {
	if (!cookieHeader) return undefined;
	const cookies = cookieHeader.split(";");
	for (const cookie of cookies) {
		const parts = cookie.trim().split("=");
		const name = parts[0];
		if (name === cookieName) {
			return parts.slice(1).join("=");
		}
	}
	return undefined;
}

/**
 * Checks if the JWT payload contains the required scope. Fails closed when scopes are missing.
 */
export function hasRequiredScope(
	jwtPayload: unknown,
	requiredScope?: string,
	jsonPathExpr = "$.scope",
	strict = false,
): boolean {
	const trimmedScope = requiredScope?.trim();
	if (!trimmedScope) {
		return !strict;
	}
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return false;
	}

	const userScopes = extractUserScopes(jwtPayload, jsonPathExpr);
	if (userScopes.length === 0) {
		return false;
	}

	if (userScopes.includes(trimmedScope)) {
		return true;
	}

	if (!strict) {
		const adminScope = config.auth.requiredAdminScope;
		const readScope = config.auth.requiredReadScope;
		const writeScope = config.auth.requiredWriteScope;

		if (
			adminScope &&
			userScopes.includes(adminScope) &&
			(trimmedScope === readScope ||
				trimmedScope === writeScope ||
				trimmedScope === adminScope)
		) {
			return true;
		}

		if (
			readScope &&
			writeScope &&
			trimmedScope === readScope &&
			userScopes.includes(writeScope)
		) {
			return true;
		}
	}

	return false;
}

/**
 * Validates scope against JWT payload, throwing a clear error if mismatch.
 */
export function verifyScopeOrThrow(
	jwtPayload: unknown,
	requiredScope?: string,
	jsonPathExpr = "$.scope",
): void {
	if (!requiredScope) {
		return;
	}
	if (!hasRequiredScope(jwtPayload, requiredScope, jsonPathExpr)) {
		throw new Error(`Forbidden: Missing required scope: ${requiredScope}`);
	}
}

/**
 * Checks if the JWT payload contains the required role.
 * Supports checking roles arrays or delimited role strings, and always allows admins.
 */
export function hasRequiredRole(
	jwtPayload: unknown,
	requiredRole?: string,
	jsonPathExpr = "$.realm_access.roles",
	strict = false,
): boolean {
	const trimmedRole = requiredRole?.trim();
	if (!trimmedRole) {
		return !strict;
	}
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return false;
	}

	// Full admin-role bypass only when not in strict check mode
	if (!strict) {
		const adminRole = config.auth.adminRole;
		const adminJsonPath = config.auth.rolesJsonPath;
		if (extractAdminRole(jwtPayload, adminJsonPath, adminRole)) {
			return true;
		}
	}

	const userRoles = extractUserRoles(jwtPayload, jsonPathExpr);
	if (userRoles.length === 0) {
		return !strict && trimmedRole === config.auth.defaultRole;
	}
	return userRoles.includes(trimmedRole);
}

/**
 * Validates role against JWT payload, throwing a clear error if mismatch.
 */
export function verifyRoleOrThrow(
	jwtPayload: unknown,
	requiredRole?: string,
	jsonPathExpr = "$.realm_access.roles",
): void {
	if (!requiredRole) {
		return;
	}
	if (!hasRequiredRole(jwtPayload, requiredRole, jsonPathExpr)) {
		throw new Error(`Forbidden: Missing required role: ${requiredRole}`);
	}
}

/**
 * Verifies both scope and role constraints against the JWT payload for a given action.
 */
export function verifyAccessOrThrow(
	jwtPayload: unknown,
	action:
		| "read"
		| "write"
		| "workspace:write"
		| "template:create"
		| "template:write"
		| "admin",
): void {
	if (config.auth.adminUsers.length > 0) {
		try {
			const sub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
			if (config.auth.adminUsers.includes(sub)) {
				return;
			}
		} catch (err) {
			if (err instanceof InvalidUserIdentityError) {
				throw err;
			}
			// Ignore missing/non-object identity extraction failures
		}
	}

	// 1. Verify Scope
	const requiredScope =
		action === "admin"
			? config.auth.requiredAdminScope
			: action === "read"
				? config.auth.requiredReadScope
				: config.auth.requiredWriteScope;
	const scopeJsonPath = config.auth.scopeJsonPath;
	if (
		requiredScope &&
		!hasRequiredScope(jwtPayload, requiredScope, scopeJsonPath)
	) {
		throw new Error(`Forbidden: Missing required scope: ${requiredScope}`);
	}

	// 2. Verify Role
	const adminRole = config.auth.adminRole;
	const writeRole = config.auth.requiredWriteRole;
	const readRole = config.auth.requiredReadRole;
	const rolesJsonPath = config.auth.rolesJsonPath;

	let allowedRoles: (string | undefined)[] = [];
	if (action === "admin") {
		allowedRoles = [adminRole];
	} else if (
		action === "template:create" ||
		action === "template:write" ||
		action === "write"
	) {
		allowedRoles = [adminRole, writeRole];
	} else {
		allowedRoles = [adminRole, writeRole, readRole];
	}

	const primaryRole =
		action === "admin"
			? adminRole
			: action === "template:create" ||
					action === "template:write" ||
					action === "write"
				? writeRole
				: readRole;

	let hasRole = false;
	if (!primaryRole) {
		hasRole = true;
	} else {
		for (const role of allowedRoles) {
			if (role && hasRequiredRole(jwtPayload, role, rolesJsonPath)) {
				hasRole = true;
				break;
			}
		}
	}

	if (!hasRole) {
		const displayRole =
			action === "admin"
				? adminRole
				: action === "template:create" || action === "template:write"
					? writeRole
					: readRole;
		throw new Error(`Forbidden: Missing required role: ${displayRole}`);
	}
}

/**
 * Checks if the caller has administrator privileges, either via OIDC scope/role checks or the AUTH_ADMIN_USERS whitelist.
 */
export function isAdminUser(jwtPayload: unknown): boolean {
	if (config.auth.adminUsers.length > 0) {
		try {
			const sub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
			if (config.auth.adminUsers.includes(sub)) {
				return true;
			}
		} catch (err) {
			if (err instanceof InvalidUserIdentityError) {
				throw err;
			}
			// Ignore missing/non-object identity extraction failures
		}
	}
	try {
		verifyAccessOrThrow(jwtPayload, "admin");
		return true;
	} catch (err) {
		if (err instanceof InvalidUserIdentityError) {
			throw err;
		}
		return false;
	}
}

/**
 * Verifies that the user has required roles/scopes specified in template annotations (nogoo9/allowed-roles, nogoo9/allowed-scopes).
 * Admins always bypass template access restrictions.
 * Evaluates using AND rule: caller must possess at least one allowed role AND at least one allowed scope if both annotations are present.
 */
export function verifyTemplateAccessOrThrow(
	annotations: Record<string, string> | undefined,
	jwtPayload: unknown,
	isAdmin = false,
	templateRef = "template",
): void {
	if (!config.auth.enabled || !annotations) {
		return;
	}
	if (isAdmin || isAdminUser(jwtPayload)) {
		return;
	}

	const allowedRolesRaw = annotations[ANNOTATION_KEYS.ALLOWED_ROLES];
	if (allowedRolesRaw) {
		const allowedRoles = allowedRolesRaw
			.split(",")
			.map((r) => r.trim())
			.filter(Boolean);
		if (allowedRoles.length > 0) {
			const rolesJsonPath = config.auth.rolesJsonPath;
			const hasRole = allowedRoles.some((role) =>
				hasRequiredRole(jwtPayload, role, rolesJsonPath, true),
			);
			if (!hasRole) {
				throw new Error(
					`Forbidden: Missing required role for template "${templateRef}". Required one of: ${allowedRoles.join(", ")}`,
				);
			}
		}
	}

	const allowedScopesRaw = annotations[ANNOTATION_KEYS.ALLOWED_SCOPES];
	if (allowedScopesRaw) {
		const allowedScopes = allowedScopesRaw
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		if (allowedScopes.length > 0) {
			const scopeJsonPath = config.auth.scopeJsonPath;
			const hasScope = allowedScopes.some((scope) =>
				hasRequiredScope(jwtPayload, scope, scopeJsonPath, true),
			);
			if (!hasScope) {
				throw new Error(
					`Forbidden: Missing required scope for template "${templateRef}". Required one of: ${allowedScopes.join(", ")}`,
				);
			}
		}
	}
}
