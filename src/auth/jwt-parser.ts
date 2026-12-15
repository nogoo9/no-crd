import { createHash } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import { JSONPath } from "jsonpath-plus";

const logger = getLogger(["nogoo9", "auth", "jwt-parser"]);

export const WORKSPACE_ID_REGEX = /^[a-zA-Z0-9_-]{1,63}$/;
export const K8S_LABEL_VALUE_REGEX =
	/^([A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?)$/;
export const SESSION_CLAIMS_SYMBOL = Symbol.for("nogoo9.sessionClaims");

export interface CanonicalSessionClaims {
	sub: string;
	roles: string[];
	scopes: string[];
}

/**
 * Thrown when the configured AUTH_SUB_JSONPATH extracts a user identity that
 * cannot be represented safely as a Kubernetes label value.
 */
export class InvalidUserIdentityError extends Error {
	readonly code = "INVALID_USER_IDENTITY";
	readonly statusCode = 403;
	readonly sub: string;

	constructor(sub: string) {
		super(
			`Forbidden: Extracted user identity from AUTH_SUB_JSONPATH is not a valid Kubernetes label value (must be 1-63 alphanumeric, '-', '_', or '.' characters starting and ending with an alphanumeric character).`,
		);
		this.name = "InvalidUserIdentityError";
		this.sub = sub;
	}
}

/**
 * Validates that a user subject claim satisfies Kubernetes label-value syntax.
 */
export function validateK8sLabelSub(sub: string): string {
	if (!K8S_LABEL_VALUE_REGEX.test(sub)) {
		throw new InvalidUserIdentityError(sub);
	}
	return sub;
}

/**
 * Strips repeated occurrences of a single character from the start and/or end
 * of a string in linear time, avoiding polynomial regex backtracking.
 */
export function trimChar(
	value: string,
	char: string,
	edges: "both" | "end" = "both",
): string {
	let start = 0;
	let end = value.length;
	if (edges === "both") {
		while (start < end && value[start] === char) {
			start++;
		}
	}
	while (end > start && value[end - 1] === char) {
		end--;
	}
	return value.slice(start, end);
}

/**
 * Normalizes an arbitrary identifier (or K8s label-safe sub) into a lowercase
 * RFC 1123 DNS label suitable for Kubernetes Pod and ServiceAccount names.
 */
export function toDns1123Label(value: string, maxLength = 63): string {
	const normalized = trimChar(
		value.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
		"-",
	);

	const base = normalized.length > 0 ? normalized : "u";
	if (base.length <= maxLength) {
		return base;
	}

	const hash = createHash("sha256").update(value).digest("hex").slice(0, 6);
	const prefixLen = Math.max(1, maxLength - 7);
	const prefix = trimChar(base.slice(0, prefixLen), "-", "end") || "u";
	return `${prefix}-${hash}`;
}

function getCanonicalSessionClaims(
	jwtPayload: unknown,
): CanonicalSessionClaims | undefined {
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return undefined;
	}
	const claims = (jwtPayload as Record<PropertyKey, unknown>)[
		SESSION_CLAIMS_SYMBOL
	];
	if (
		claims &&
		typeof claims === "object" &&
		typeof (claims as CanonicalSessionClaims).sub === "string"
	) {
		return claims as CanonicalSessionClaims;
	}
	return undefined;
}

/**
 * Extracts the user sub/identity identifier from a decrypted JWT payload object.
 * Evaluates the specified JsonPath expression (e.g. `"$.sub"` or `"$.identity"`) against the payload
 * and validates the extracted subject against Kubernetes label-value rules.
 *
 * @param jwtPayload Decrypted JWT payload dictionary.
 * @param jsonPathExpr JSONPath expression specifying where the identity claim resides. Defaults to `"$.sub"`.
 * @returns The resolved identity string.
 * @throws InvalidUserIdentityError if the identity violates K8s label rules, or Error if missing/non-primitive.
 */
export function extractUserIdentity(
	jwtPayload: unknown,
	jsonPathExpr = "$.sub",
): string {
	logger.debug(
		"Extracting identity from JWT payload using expression: {expr}",
		{
			expr: jsonPathExpr,
		},
	);
	if (!jwtPayload || typeof jwtPayload !== "object") {
		const err = new Error("Unauthorized: Invalid token payload");
		logger.warn(
			"Identity extraction failed: payload is null or not an object.",
		);
		throw err;
	}

	const canonical = getCanonicalSessionClaims(jwtPayload);
	if (canonical) {
		return validateK8sLabelSub(canonical.sub);
	}

	const match = JSONPath<unknown[]>({
		path: jsonPathExpr,
		json: jwtPayload as object,
		eval: false,
	});
	if (!match || match.length === 0) {
		const err = new Error("Unauthorized: Identity claim not found in token");
		logger.warn(
			"Identity extraction failed: claim path '{expr}' returned no results.",
			{
				expr: jsonPathExpr,
			},
		);
		throw err;
	}

	const identity = match[0];
	if (typeof identity !== "string" && typeof identity !== "number") {
		const err = new Error(
			"Unauthorized: Identity claim must be a string or number",
		);
		logger.warn(
			"Identity extraction failed: claim resolved to a non-primitive type: {type}",
			{
				type: typeof identity,
			},
		);
		throw err;
	}

	const sub = validateK8sLabelSub(String(identity));
	logger.info("Successfully extracted identity claim: {sub}", { sub });
	return sub;
}

function parseClaimList(val: unknown, delimiter: RegExp): string[] | undefined {
	if (Array.isArray(val)) {
		return val.map(String).filter(Boolean);
	}
	if (typeof val === "string") {
		const trimmed = val.trim();
		return trimmed.length > 0 ? trimmed.split(delimiter).filter(Boolean) : [];
	}
	return undefined;
}

/**
 * Extracts user roles array from a JWT payload using JSONPath (`eval: false`),
 * falling back to `$.roles` strictly when `rolesJsonPath` is the default `"$.realm_access.roles"`.
 */
export function extractUserRoles(
	jwtPayload: unknown,
	rolesJsonPath = "$.realm_access.roles",
): string[] {
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return [];
	}

	const canonical = getCanonicalSessionClaims(jwtPayload);
	if (canonical) {
		return [...canonical.roles];
	}

	const effectivePath = rolesJsonPath || "$.realm_access.roles";
	try {
		const match = JSONPath<unknown[]>({
			path: effectivePath,
			json: jwtPayload as object,
			eval: false,
		});
		const rolesVal = match && match.length > 0 ? match[0] : undefined;
		const parsed = parseClaimList(rolesVal, /[\s,]+/);
		if (parsed && parsed.length > 0) {
			return parsed;
		}
		if (effectivePath === "$.realm_access.roles") {
			const fallbackMatch = JSONPath<unknown[]>({
				path: "$.roles",
				json: jwtPayload as object,
				eval: false,
			});
			const fallbackVal =
				fallbackMatch && fallbackMatch.length > 0
					? fallbackMatch[0]
					: undefined;
			const fallbackParsed = parseClaimList(fallbackVal, /[\s,]+/);
			if (fallbackParsed && fallbackParsed.length > 0) {
				return fallbackParsed;
			}
		}
	} catch (err) {
		logger.debug("Failed JSONPath extraction for roles: {error}", {
			error: err,
		});
	}

	return [];
}

/**
 * Extracts user OAuth scopes array from a JWT payload using JSONPath (`eval: false`),
 * falling back to `$.scp` strictly when `scopeJsonPath` is the default `"$.scope"`.
 */
export function extractUserScopes(
	jwtPayload: unknown,
	scopeJsonPath = "$.scope",
): string[] {
	if (!jwtPayload || typeof jwtPayload !== "object") {
		return [];
	}

	const canonical = getCanonicalSessionClaims(jwtPayload);
	if (canonical) {
		return [...canonical.scopes];
	}

	const effectivePath = scopeJsonPath || "$.scope";
	try {
		const match = JSONPath<unknown[]>({
			path: effectivePath,
			json: jwtPayload as object,
			eval: false,
		});
		const scopesVal = match && match.length > 0 ? match[0] : undefined;
		const parsed = parseClaimList(scopesVal, /\s+/);
		if (parsed && parsed.length > 0) {
			return parsed;
		}
		if (effectivePath === "$.scope") {
			const fallbackMatch = JSONPath<unknown[]>({
				path: "$.scp",
				json: jwtPayload as object,
				eval: false,
			});
			const fallbackVal =
				fallbackMatch && fallbackMatch.length > 0
					? fallbackMatch[0]
					: undefined;
			const fallbackParsed = parseClaimList(fallbackVal, /\s+/);
			if (fallbackParsed && fallbackParsed.length > 0) {
				return fallbackParsed;
			}
		}
	} catch (err) {
		logger.debug("Failed JSONPath extraction for scopes: {error}", {
			error: err,
		});
	}

	return [];
}

/**
 * Decodes an unverified JWT string payload (base64url) into a JSON object.
 */
export function decodeJwtPayload(
	token: string,
): Record<string, unknown> | null {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
		const json = decodeURIComponent(
			atob(base64)
				.split("")
				.map((c) => `%${`00${c.charCodeAt(0).toString(16)}`.slice(-2)}`)
				.join(""),
		);
		return JSON.parse(json);
	} catch (_e) {
		return null;
	}
}
