import net from "node:net";
import { config } from "~/config/index.js";
import type { TrustProxyConfig } from "~/config/server.js";

export interface CookieFormatOptions {
	path?: string;
	maxAge?: number;
	httpOnly?: boolean;
	sameSite?: "Lax" | "Strict" | "None";
	expires?: string;
}

/**
 * Computes cookie Max-Age from a JWT's exp claim, capped by configured upper bound (Issue #33).
 */
export function computeTokenCookieTtl(jwtPayload: any): number {
	const configuredMax = config.auth.tokenCookieTtlSeconds;
	if (typeof jwtPayload?.exp !== "number" || !Number.isFinite(jwtPayload.exp)) {
		return configuredMax;
	}
	const remaining = Math.floor(jwtPayload.exp - Date.now() / 1000);
	if (remaining <= 0) {
		return 0;
	}
	return Math.min(remaining, configuredMax);
}

/**
 * Computes cookie Max-Age for the refresh token cookie, capped by configured upper bound (Issue #33).
 */
export function computeRefreshCookieTtl(refreshExpiresIn?: number): number {
	const configuredMax = config.auth.refreshCookieTtlSeconds;
	if (
		typeof refreshExpiresIn !== "number" ||
		!Number.isFinite(refreshExpiresIn) ||
		refreshExpiresIn <= 0
	) {
		return configuredMax;
	}
	return Math.min(Math.max(1, Math.floor(refreshExpiresIn)), configuredMax);
}

const NAMED_PROXY_CIDRS: Record<string, string[]> = {
	loopback: ["127.0.0.0/8", "::1/128"],
	linklocal: ["169.254.0.0/16", "fe80::/10"],
	uniquelocal: ["fc00::/7", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
};

function normalizeRemoteAddress(rawIp: string | undefined | null): string {
	if (!rawIp) return "";
	let ip = rawIp.trim().replace(/^::ffff:/i, "");
	const zoneIdx = ip.indexOf("%");
	if (zoneIdx !== -1) {
		ip = ip.slice(0, zoneIdx);
	}
	return ip;
}

function addTrustProxyEntry(blockList: net.BlockList, entry: string): void {
	const trimmed = entry.trim();
	if (!trimmed) return;
	const named = NAMED_PROXY_CIDRS[trimmed.toLowerCase()];
	if (named) {
		for (const cidr of named) {
			addTrustProxyEntry(blockList, cidr);
		}
		return;
	}

	const slashIdx = trimmed.indexOf("/");
	if (slashIdx !== -1) {
		const baseIp = normalizeRemoteAddress(trimmed.slice(0, slashIdx));
		const prefix = Number(trimmed.slice(slashIdx + 1));
		const family = net.isIP(baseIp);
		if (
			(family === 4 || family === 6) &&
			Number.isInteger(prefix) &&
			prefix >= 0 &&
			prefix <= (family === 4 ? 32 : 128)
		) {
			blockList.addSubnet(baseIp, prefix, family === 4 ? "ipv4" : "ipv6");
		}
		return;
	}

	const singleIp = normalizeRemoteAddress(trimmed);
	const family = net.isIP(singleIp);
	if (family === 4 || family === 6) {
		blockList.addAddress(singleIp, family === 4 ? "ipv4" : "ipv6");
	}
}

/**
 * Checks whether a socket remote IP is trusted under the configured Fastify `trustProxy` setting.
 */
export function isTrustedProxyRemoteAddress(
	remoteAddress: string | undefined | null,
	trustProxy: TrustProxyConfig | undefined,
): boolean {
	if (trustProxy === undefined || trustProxy === false || trustProxy === 0) {
		return false;
	}
	if (trustProxy === true) {
		return true;
	}
	if (typeof trustProxy === "number") {
		return Number.isFinite(trustProxy) && trustProxy > 0;
	}
	const ip = normalizeRemoteAddress(remoteAddress);
	const family = net.isIP(ip);
	if (family !== 4 && family !== 6) {
		return false;
	}
	const entries = Array.isArray(trustProxy) ? trustProxy : [trustProxy];
	const blockList = new net.BlockList();
	for (const entry of entries) {
		if (typeof entry === "string") {
			for (const part of entry.split(",")) {
				addTrustProxyEntry(blockList, part);
			}
		}
	}
	return blockList.check(ip, family === 4 ? "ipv4" : "ipv6");
}

/**
 * Returns true if `request` appears to be a real FastifyRequest whose `host` and `protocol`
 * getters already enforce Fastify's IP-verified `trustProxy` policy.
 */
export function isFastifyResolvedRequest(request: any): boolean {
	return Boolean(
		request &&
			request.raw !== undefined &&
			typeof request.host === "string" &&
			typeof request.protocol === "string",
	);
}

/**
 * Checks if forwarding headers (`x-forwarded-*`) on a non-Fastify or synthetic request
 * come from a peer trusted by the server's `trustProxy` configuration.
 */
export function isTrustedProxyRequest(request: any): boolean {
	const trustProxy = (request?.server?.trustProxyConfig ??
		request?.server?.initialConfig?.trustProxy ??
		false) as TrustProxyConfig;
	const remoteAddr =
		request?.socket?.remoteAddress ?? request?.raw?.socket?.remoteAddress;
	return isTrustedProxyRemoteAddress(remoteAddr, trustProxy);
}

/**
 * Determines whether auth cookies should include the `Secure` attribute.
 */
export function resolveCookieSecure(request?: any): boolean {
	const mode = config.auth.cookieSecure;
	if (mode === "true") {
		return true;
	}
	if (mode === "false") {
		return false;
	}
	if (config.tls.cert) {
		return true;
	}
	if (isFastifyResolvedRequest(request)) {
		return request.protocol === "https";
	}
	if (request?.protocol === "https") {
		return true;
	}
	if (isTrustedProxyRequest(request)) {
		const rawProto = request?.headers?.["x-forwarded-proto"];
		const firstVal = Array.isArray(rawProto) ? rawProto[0] : rawProto;
		if (typeof firstVal === "string") {
			const proto = firstVal.split(",")[0]?.trim().toLowerCase();
			if (proto === "https") {
				return true;
			}
		}
	}
	return false;
}

/**
 * Serializes a single HTTP Set-Cookie header value.
 */
export function formatCookie(
	name: string,
	value: string,
	options: CookieFormatOptions,
	isSecure: boolean,
): string {
	const parts: string[] = [`${name}=${value}`];
	parts.push(`Path=${options.path ?? "/"}`);
	parts.push(`SameSite=${options.sameSite ?? "Lax"}`);
	if (options.httpOnly !== false) {
		parts.push("HttpOnly");
	}
	if (options.maxAge !== undefined) {
		parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
	}
	if (options.expires) {
		parts.push(`Expires=${options.expires}`);
	}
	if (isSecure) {
		parts.push("Secure");
	}
	return parts.join("; ");
}

/**
 * Serializes a cookie deletion Set-Cookie header matching Secure/Path attributes.
 */
export function formatClearCookie(
	name: string,
	path: string,
	isSecure: boolean,
): string {
	return formatCookie(
		name,
		"",
		{
			path,
			maxAge: 0,
			httpOnly: true,
			sameSite: "Lax",
			expires: "Thu, 01 Jan 1970 00:00:00 GMT",
		},
		isSecure,
	);
}

function getCookieIdentityKey(cookieHeader: string): string {
	const segments = cookieHeader.split(";");
	const namePair = segments[0]?.trim() || "";
	const eqIdx = namePair.indexOf("=");
	const name = eqIdx >= 0 ? namePair.slice(0, eqIdx).trim() : namePair;
	let cookiePath = "/";
	for (let i = 1; i < segments.length; i++) {
		const seg = segments[i]?.trim() || "";
		if (seg.toLowerCase().startsWith("path=")) {
			cookiePath = seg.slice(5).trim() || "/";
			break;
		}
	}
	return `${name}\0${cookiePath}`;
}

/**
 * Appends one or more Set-Cookie headers to a reply without overwriting prior or upstream cookies.
 * Entries sharing the same cookie name and Path are deduplicated, keeping the newest entry.
 */
export function appendSetCookie(
	reply: {
		getHeader(name: string): unknown;
		header(name: string, value: string | string[]): unknown;
	},
	cookies: string | string[],
): void {
	const incoming = Array.isArray(cookies) ? cookies : [cookies];
	if (incoming.length === 0) {
		return;
	}
	const existingRaw = reply.getHeader("set-cookie");
	const existing: string[] = Array.isArray(existingRaw)
		? existingRaw.map(String)
		: typeof existingRaw === "string" && existingRaw.length > 0
			? [existingRaw]
			: [];

	const deduped = new Map<string, string>();
	for (const entry of [...existing, ...incoming]) {
		if (!entry) continue;
		const key = getCookieIdentityKey(entry);
		if (deduped.has(key)) {
			deduped.delete(key);
		}
		deduped.set(key, entry);
	}

	const merged = Array.from(deduped.values());
	reply.header("Set-Cookie", merged.length === 1 ? merged[0]! : merged);
}
