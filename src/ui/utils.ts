import type { Workspace } from "~/ui/types.js";

const FORBIDDEN_PATH_SEGMENTS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

function getRuntimeOAuthConfig(): Record<string, any> {
	return (
		(typeof window !== "undefined" && (window as any).__NOCR_OAUTH_CONFIG__) ||
		{}
	);
}

function parseJsonPathSegments(path: string): string[] | null {
	const trimmed = path.trim();
	if (!trimmed.startsWith("$")) return null;
	const body = trimmed.slice(1);
	if (!body) return [];
	const segments: string[] = [];
	let i = 0;
	while (i < body.length) {
		const ch = body[i];
		if (ch === ".") {
			i++;
			continue;
		}
		if (ch === "[") {
			const closeIdx = body.indexOf("]", i + 1);
			if (closeIdx === -1) return null;
			let inner = body.slice(i + 1, closeIdx).trim();
			if (
				(inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) ||
				(inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
			) {
				inner = inner.slice(1, -1);
			}
			if (!inner) return null;
			segments.push(inner);
			i = closeIdx + 1;
			continue;
		}
		let end = i;
		while (end < body.length && body[end] !== "." && body[end] !== "[") {
			end++;
		}
		const seg = body.slice(i, end).trim();
		if (seg) segments.push(seg);
		i = end;
	}
	return segments;
}

export function generateRandomString(length: number): string {
	const charset =
		"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let result = "";
	const values = new Uint8Array(length);
	crypto.getRandomValues(values);
	for (let i = 0; i < length; i++) {
		result += charset[values[i] % charset.length];
	}
	return result;
}

export async function sha256(plain: string): Promise<ArrayBuffer> {
	const encoder = new TextEncoder();
	const data = encoder.encode(plain);
	return crypto.subtle.digest("SHA-256", data);
}

export function base64urlEncode(a: ArrayBuffer): string {
	const str = String.fromCharCode(...new Uint8Array(a));
	return btoa(str).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function generateChallenge(verifier: string): Promise<string> {
	const hashed = await sha256(verifier);
	return base64urlEncode(hashed);
}

export function decodeJwt(t: string): any {
	try {
		const parts = t.split(".");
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

export function getValueByJsonPath(obj: any, path: string): any {
	if (!obj || typeof obj !== "object" || !path) return undefined;
	const segments = parseJsonPathSegments(path);
	if (!segments) return undefined;
	let current = obj;
	for (const part of segments) {
		if (FORBIDDEN_PATH_SEGMENTS.has(part)) return undefined;
		if (current === null || typeof current !== "object") return undefined;
		if (!Object.hasOwn(current, part)) return undefined;
		current = current[part];
	}
	return current;
}

export function isSafeRedirectUri(uri: string | null): boolean {
	if (!uri) return false;
	// biome-ignore lint/suspicious/noControlCharactersInRegex: explicitly block ASCII control characters in redirect URIs
	if (/[\x00-\x1f\x7f\\]/.test(uri)) return false;
	if (uri.startsWith("/") && !uri.startsWith("//")) return true;
	try {
		const origin =
			typeof window !== "undefined"
				? window.location.origin
				: "http://localhost";
		if (!origin || origin === "null") return false;
		const url = new URL(uri, origin);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		if (url.origin === "null") return false;
		return url.origin === origin;
	} catch (_) {
		return false;
	}
}

function splitRoleValues(val: unknown): string[] {
	if (Array.isArray(val)) return val.map(String).filter(Boolean);
	if (typeof val === "string") {
		return val
			.trim()
			.split(/[\s,]+/)
			.filter(Boolean);
	}
	return [];
}

function splitScopeValues(val: unknown): string[] {
	if (Array.isArray(val)) return val.map(String).filter(Boolean);
	if (typeof val === "string") {
		return val.trim().split(/\s+/).filter(Boolean);
	}
	return [];
}

export interface CheckTemplateAccessOptions {
	rolesJsonPath?: string;
	scopeJsonPath?: string;
	authEnabled?: boolean;
}

export function checkTemplateAccess(
	tmpl: any,
	activeToken: string,
	isAdmin: boolean,
	configOverride?: CheckTemplateAccessOptions,
): { isAllowed: boolean; reason?: string } {
	const runtimeCfg = getRuntimeOAuthConfig();
	const authEnabled =
		configOverride?.authEnabled ?? runtimeCfg.authEnabled ?? true;
	if (authEnabled === false) return { isAllowed: true };
	if (isAdmin) return { isAllowed: true };
	const allowedRoles: string[] = tmpl.allowedRoles || [];
	const allowedScopes: string[] = tmpl.allowedScopes || [];
	if (allowedRoles.length === 0 && allowedScopes.length === 0) {
		return { isAllowed: true };
	}

	const payload = activeToken ? decodeJwt(activeToken) : null;
	const rolesConfigPath =
		configOverride?.rolesJsonPath ||
		runtimeCfg.rolesJsonPath ||
		"$.realm_access.roles";
	const scopeConfigPath =
		configOverride?.scopeJsonPath || runtimeCfg.scopeJsonPath || "$.scope";

	let userRoles: string[] = [];
	if (payload) {
		userRoles = splitRoleValues(getValueByJsonPath(payload, rolesConfigPath));
		if (rolesConfigPath === "$.realm_access.roles" && userRoles.length === 0) {
			userRoles = splitRoleValues(payload.roles);
		}
	}

	let userScopes: string[] = [];
	if (payload) {
		userScopes = splitScopeValues(getValueByJsonPath(payload, scopeConfigPath));
		if (scopeConfigPath === "$.scope" && userScopes.length === 0) {
			userScopes = splitScopeValues(payload.scp);
		}
	}

	if (
		userRoles.includes("admin") ||
		userRoles.includes("nogoo9-admin") ||
		userScopes.includes("nogoo9:admin")
	) {
		return { isAllowed: true };
	}

	if (allowedRoles.length > 0) {
		const hasRole = allowedRoles.some((r) => userRoles.includes(r));
		if (!hasRole) {
			return {
				isAllowed: false,
				reason: `Requires role: ${allowedRoles.join(" or ")}`,
			};
		}
	}

	if (allowedScopes.length > 0) {
		const hasScope = allowedScopes.some((s) => {
			if (userScopes.includes(s)) return true;
			if (
				s === "nogoo9:read" &&
				(userScopes.includes("nogoo9:write") ||
					userScopes.includes("nogoo9:admin"))
			) {
				return true;
			}
			if (
				s === "mcp:read" &&
				(userScopes.includes("mcp:write") ||
					userScopes.includes("nogoo9:admin"))
			) {
				return true;
			}
			return false;
		});
		if (!hasScope) {
			return {
				isAllowed: false,
				reason: `Requires scope: ${allowedScopes.join(" or ")}`,
			};
		}
	}

	return { isAllowed: true };
}

export function formatRelativeTime(epoch: number): string {
	const now = Math.floor(Date.now() / 1000);
	const t = epoch > 9999999999 ? Math.floor(epoch / 1000) : epoch;
	const diff = now - t;
	if (diff < 5) return "Just now";
	if (diff < 60) return `${diff}s ago`;
	const mins = Math.floor(diff / 60);
	if (mins < 60) return `${mins}m ago`;
	const hours = Math.floor(mins / 60);
	if (hours < 24) return `${hours}h ago`;
	return new Date(t * 1000).toLocaleDateString();
}

export function jsonToYaml(val: any, indent = 0): string {
	const spaces = " ".repeat(indent);
	if (val === null || val === undefined) return "null\n";
	if (typeof val !== "object") {
		if (typeof val === "string") {
			if (val.includes("\n")) {
				const lines = val.split("\n");
				if (lines.length > 1 && lines[lines.length - 1] === "") {
					lines.pop();
				}
				const linesStr = lines
					.map((l) => " ".repeat(indent + 2) + l)
					.join("\n");
				return `|\n${linesStr}\n`;
			}
			if (
				val === "" ||
				/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(val) ||
				/^(?:true|false|null|yes|no|on|off|y|n|~)$/i.test(val) ||
				/^\s|\s$/.test(val) ||
				/^[-?:,[\]{}#&*!|>'"%@`]/.test(val) ||
				/[:#{}[\]&*?|<>=!%@`"\\]/.test(val)
			) {
				return `"${val.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"\n`;
			}
			return `${val}\n`;
		}
		return `${val}\n`;
	}
	if (Array.isArray(val)) {
		if (val.length === 0) return "[]\n";
		let res = "\n";
		for (const item of val) {
			const itemStr = jsonToYaml(item, indent + 2).trimStart();
			res += `${spaces}- ${itemStr}`;
		}
		return res;
	}
	const keys = Object.keys(val);
	if (keys.length === 0) return "{}\n";
	let res = "";
	for (const key of keys) {
		const v = val[key];
		if (v === undefined) continue;
		const valStr = jsonToYaml(v, indent + 2);
		if (
			typeof v === "object" &&
			v !== null &&
			!Array.isArray(v) &&
			Object.keys(v).length > 0
		) {
			res += `${spaces}${key}:\n${valStr}`;
		} else if (Array.isArray(v) && v.length > 0) {
			res += `${spaces}${key}:${valStr}`;
		} else {
			res += `${spaces}${key}: ${valStr.trimStart()}`;
		}
	}
	return res;
}

export function applyThemeStyles(
	theme: string,
	density: string,
	accent: string,
) {
	const root = document.documentElement;
	root.setAttribute("data-theme", theme);
	root.setAttribute("data-density", density);
	root.style.setProperty("--accent", accent);

	const isDark =
		theme === "dark" ||
		(theme === "system" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches);
	if (isDark) {
		root.classList.add("dark");
	} else {
		root.classList.remove("dark");
	}

	if (accent === "#c96442") {
		root.style.setProperty("--accent-press", "#b1543a");
		root.style.setProperty("--accent-soft", "#f3e7e0");
	} else if (accent === "#2a6fdb") {
		root.style.setProperty("--accent-press", "#1a51aa");
		root.style.setProperty("--accent-soft", "#e0eaf8");
	} else if (accent === "#1f8a5b") {
		root.style.setProperty("--accent-press", "#13623f");
		root.style.setProperty("--accent-soft", "#e0f2e9");
	} else if (accent === "#7a5ae0") {
		root.style.setProperty("--accent-press", "#5d3db8");
		root.style.setProperty("--accent-soft", "#eae6fa");
	} else {
		root.style.setProperty("--accent-press", accent);
		root.style.setProperty("--accent-soft", "rgba(0, 0, 0, 0.05)");
	}
}

export function normalizeRoutePath(subPath: string): string {
	if (!subPath) return "/";
	return subPath.startsWith("/") ? subPath : `/${subPath}`;
}

export function buildWorkspaceRouteUrl(
	basePath: string,
	workspaceId: string,
	subPath = "/",
): string {
	return `${basePath}/route/${workspaceId}${normalizeRoutePath(subPath)}`;
}

export function appendQueryParam(
	rawUrl: string,
	key: string,
	value: string,
): string {
	const isAbsolute = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(rawUrl);
	try {
		const parsed = new URL(rawUrl, "http://placeholder.local");
		parsed.searchParams.set(key, value);
		if (isAbsolute) {
			return parsed.toString();
		}
		return `${parsed.pathname}${parsed.search}${parsed.hash}`;
	} catch {
		const hashIdx = rawUrl.indexOf("#");
		const base = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
		const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
		const sep = base.includes("?") ? "&" : "?";
		return `${base}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}${hash}`;
	}
}

export function isNoAuthWorkspace(
	ws?: Pick<Workspace, "annotations"> | null,
): boolean {
	const mode = ws?.annotations?.["nogoo9/workspace-auth-mode"] || "";
	return mode
		.split(",")
		.map((m) => m.trim().toLowerCase())
		.includes("no-auth");
}

export function getWorkspaceIframeSandbox(
	ws: Pick<Workspace, "annotations"> | null | undefined,
	options?: { isPreviewModal?: boolean; previewType?: string },
): string {
	if (options?.isPreviewModal) {
		if (options.previewType?.trim().toLowerCase() === "markdown") {
			return "";
		}
		return "allow-scripts";
	}
	if (isNoAuthWorkspace(ws)) {
		return "allow-scripts allow-forms allow-popups";
	}
	return "allow-scripts allow-same-origin allow-forms allow-popups";
}

export function parseRefreshIntervalMs(
	raw: string | undefined,
	defaultMs = 30000,
): number | null {
	if (!raw) return defaultMs;
	const s = raw.trim().toLowerCase();
	if (!s) return defaultMs;
	if (s === "init" || s === "none" || s === "0") return null;

	let ms: number;
	if (s.endsWith("ms")) {
		ms = Number.parseFloat(s.slice(0, -2));
	} else if (s.endsWith("s")) {
		ms = Number.parseFloat(s.slice(0, -1)) * 1000;
	} else if (s.endsWith("m")) {
		ms = Number.parseFloat(s.slice(0, -1)) * 60 * 1000;
	} else if (s.endsWith("h")) {
		ms = Number.parseFloat(s.slice(0, -1)) * 3600 * 1000;
	} else {
		ms = Number.parseFloat(s) * 1000;
	}

	if (!Number.isFinite(ms) || ms <= 0) {
		return defaultMs;
	}
	return Math.round(ms);
}

export function extractToolError(res: any, fallbackMsg: string): string {
	return (
		res?.error ||
		res?.message ||
		(Array.isArray(res?.content) ? res.content[0]?.text : undefined) ||
		fallbackMsg
	);
}
