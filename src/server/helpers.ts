import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getLogger } from "@logtape/logtape";
import type { FastifyRequest } from "fastify";
import {
	isFastifyResolvedRequest,
	isTrustedProxyRequest,
} from "~/auth/index.js";
import { config } from "~/config/index.js";

const logger = getLogger(["nogoo9", "server"]);
let warnedWildcardCorsCredentials = false;

export function getBasePrefix(): string {
	const raw = config.server.baseUrl;
	if (!raw) return "";
	const stripped = raw.replace(/\/+$/, "");
	if (!stripped) return "";
	return (stripped.startsWith("/") ? "" : "/") + stripped;
}

function firstHeaderValue(raw: unknown): string | undefined {
	if (Array.isArray(raw)) {
		return firstHeaderValue(raw[0]);
	}
	if (typeof raw !== "string") return undefined;
	const first = raw.split(",")[0]?.trim();
	return first || undefined;
}

export function getRequestHostAndProto(request: FastifyRequest | any) {
	if (isFastifyResolvedRequest(request)) {
		const host =
			request.host || firstHeaderValue(request?.headers?.host) || "localhost";
		let proto = request.protocol || "http";
		if (proto === "ws") proto = "http";
		if (proto === "wss") proto = "https";
		return { host, proto };
	}

	const trustProxy = isTrustedProxyRequest(request);
	const host = trustProxy
		? firstHeaderValue(request?.headers?.["x-forwarded-host"]) ||
			firstHeaderValue(request?.headers?.host) ||
			"localhost"
		: firstHeaderValue(request?.headers?.host) || "localhost";
	let proto = trustProxy
		? firstHeaderValue(request?.headers?.["x-forwarded-proto"]) ||
			request?.protocol ||
			"http"
		: request?.protocol || "http";
	if (proto === "ws") proto = "http";
	if (proto === "wss") proto = "https";
	return { host, proto };
}

/**
 * Builds the RFC 9728 OAuth Protected Resource metadata payload for a resource path suffix.
 */
export function buildOAuthProtectedResourceMetadata(
	request: FastifyRequest | any,
	resourcePathSuffix: string,
) {
	const { host, proto } = getRequestHostAndProto(request);
	const resourceUrl = `${proto}://${host}${resourcePathSuffix}`;
	const authIssuer = config.auth.issuer;
	const scopesSupported = new Set<string>();
	if (config.auth.requiredReadScope) {
		scopesSupported.add(config.auth.requiredReadScope);
	}
	if (config.auth.requiredWriteScope) {
		scopesSupported.add(config.auth.requiredWriteScope);
	}
	if (scopesSupported.size === 0) {
		scopesSupported.add("mcp");
	}
	return {
		resource: resourceUrl,
		authorization_servers: authIssuer ? [authIssuer] : [],
		scopes_supported: Array.from(scopesSupported),
		bearer_methods_supported: ["header"],
	};
}

export function getCorsHeaders(): Record<string, string> {
	const headers: Record<string, string> = {
		"Access-Control-Allow-Origin": config.cors.origin,
		"Access-Control-Allow-Methods": config.cors.methods,
		"Access-Control-Allow-Headers": config.cors.headers,
	};
	if (config.cors.credentials) {
		if (config.cors.origin === "*") {
			if (!warnedWildcardCorsCredentials) {
				warnedWildcardCorsCredentials = true;
				logger.warn(
					"CORS_ALLOW_CREDENTIALS=true is incompatible with wildcard CORS_ALLOWED_ORIGIN='*'; omitting Access-Control-Allow-Credentials.",
				);
			}
		} else {
			headers["Access-Control-Allow-Credentials"] = "true";
		}
	}
	if (config.cors.exposedHeaders) {
		headers["Access-Control-Expose-Headers"] = config.cors.exposedHeaders;
	}
	if (config.cors.maxAge !== undefined) {
		headers["Access-Control-Max-Age"] = String(config.cors.maxAge);
	}
	return headers;
}

export const CORS_HEADERS = new Proxy({} as Record<string, string>, {
	get(_target, prop: string) {
		return getCorsHeaders()[prop];
	},
	ownKeys() {
		return Reflect.ownKeys(getCorsHeaders());
	},
	getOwnPropertyDescriptor(_target, prop) {
		return {
			enumerable: true,
			configurable: true,
			value: getCorsHeaders()[prop as string],
		};
	},
});

/** Sets all CORS response headers on a Fastify reply. */
export function setCorsHeaders(reply: {
	header(key: string, value: string): void;
}) {
	for (const [k, v] of Object.entries(CORS_HEADERS)) {
		reply.header(k, v);
	}
}

/** Extracts display name from CSS content (from a Name comment) or derives from id. */
export function themeDisplayName(id: string, cssContent?: string): string {
	let name = id
		.split("-")
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" ");
	if (cssContent) {
		const match = cssContent.match(/\/\*\s*Name:\s*([^*]+)\*\//i);
		if (match) name = match[1].trim();
	}
	return name;
}

export const VALID_THEME_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

/** Scans a directory for .css theme files, adding unseen themes to the list. */
export function scanThemeDir(
	dir: string,
	seenIds: Set<string>,
	themes: Array<{ id: string; name: string }>,
) {
	let entries: string[];
	try {
		if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
		entries = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const file of entries) {
		if (!file.endsWith(".css")) continue;
		const id = file.slice(0, -4);
		if (!VALID_THEME_ID_REGEX.test(id)) continue;
		const fullPath = path.join(dir, file);
		try {
			if (!fs.statSync(fullPath).isFile()) continue;
		} catch {
			continue;
		}
		if (seenIds.has(id)) continue;
		seenIds.add(id);
		let cssContent: string | undefined;
		try {
			cssContent = fs.readFileSync(fullPath, "utf-8");
		} catch (_) {}
		themes.push({ id, name: themeDisplayName(id, cssContent) });
	}
}

/** Reads a CSS theme file from a directory with path traversal protection. */
export function readThemeCssFile(dir: string, id: string): string | null {
	if (
		!id ||
		!VALID_THEME_ID_REGEX.test(id) ||
		id.includes("/") ||
		id.includes("\\") ||
		id.includes("..") ||
		id.includes("\0")
	) {
		return null;
	}
	const resolvedBaseDir = path.resolve(dir);
	const filePath = path.resolve(resolvedBaseDir, `${id}.css`);
	const rel = path.relative(resolvedBaseDir, filePath);
	if (
		!filePath.startsWith(resolvedBaseDir + path.sep) ||
		rel.startsWith("..") ||
		path.isAbsolute(rel)
	) {
		return null;
	}
	try {
		if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
			return null;
		}
		return fs.readFileSync(filePath, "utf-8");
	} catch {
		return null;
	}
}

/**
 * Generates a UUID v7 compliant string using cryptographically secure random bytes.
 *
 * @returns A UUID v7 string representation.
 */
export function uuidv7(): string {
	const now = Date.now();
	const tsHex = now.toString(16).padStart(12, "0");
	const rand = randomBytes(10);
	const randA = ((rand[0]! << 8) | rand[1]!) & 0x0fff;
	const randAHex = randA.toString(16).padStart(3, "0");
	const randBBytes = Buffer.from(rand.subarray(2, 10));
	randBBytes[0] = 0x80 | (randBBytes[0]! & 0x3f);
	const randB = randBBytes.toString("hex");
	const part1 = tsHex.substring(0, 8);
	const part2 = tsHex.substring(8, 12);
	const part3 = `7${randAHex}`;
	const part4 = randB.substring(0, 4);
	const part5 = randB.substring(4, 16);
	return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}
