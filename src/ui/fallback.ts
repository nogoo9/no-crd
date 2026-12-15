function resolveBasePath(override?: string): string {
	if (override !== undefined) return override;
	if (typeof window === "undefined") return "";
	if ((window as any).__NOCR_BASE_URL__ !== undefined) {
		return (window as any).__NOCR_BASE_URL__ || "";
	}
	const path = window.location.pathname.replace(/\/$/, "");
	if (path.endsWith("/ui")) {
		return path.substring(0, path.length - 3);
	}
	return path;
}

export let _fallbackMode = false;
export let httpSessionId: string | null = null;
export let mcpEndpointUrl = "";
export const mcpVersion = "2024-11-05";
export let lastHttpFallbackError = "";
export let lastHttpFallbackStatus = 0;

export function resetHttpSession(): void {
	_fallbackMode = false;
	httpSessionId = null;
	mcpEndpointUrl = "";
	lastHttpFallbackError = "";
	lastHttpFallbackStatus = 0;
}

function clearStoredToken(): void {
	if (typeof localStorage !== "undefined") {
		localStorage.removeItem("nocr_token");
	}
}

function saveStoredToken(token: string): void {
	if (typeof localStorage !== "undefined") {
		localStorage.setItem("nocr_token", token);
	}
}

export interface HttpFallbackInitResult {
	ok: boolean;
	unauthorized: boolean;
	status: number;
}

export async function initHttpFallback(
	activeToken: string,
	onClearToken: () => void,
	onUpdateToken?: (token: string) => void,
	basePathOverride?: string,
): Promise<HttpFallbackInitResult> {
	const endpoint = `${resolveBasePath(basePathOverride)}/mcp`;
	lastHttpFallbackStatus = 0;
	try {
		const initPayload = {
			jsonrpc: "2.0",
			method: "initialize",
			params: {
				protocolVersion: mcpVersion,
				capabilities: {},
				clientInfo: { name: "nogoo9-ui-fallback", version: "0.8.1" },
			},
			id: 1,
		};
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		};
		if (activeToken) {
			headers.Authorization = `Bearer ${activeToken}`;
		}
		const resp = await fetch(endpoint, {
			method: "POST",
			credentials: "same-origin",
			headers,
			body: JSON.stringify(initPayload),
		});
		lastHttpFallbackStatus = resp.status;
		if (resp.status === 401) {
			console.warn(
				"Unauthorized initialization call. Clearing expired token...",
			);
			clearStoredToken();
			resetHttpSession();
			lastHttpFallbackStatus = 401;
			lastHttpFallbackError = "401: Unauthorized";
			onClearToken();
			return { ok: false, unauthorized: true, status: 401 };
		}
		if (resp.status === 403) {
			const text = await resp.text().catch(() => "");
			lastHttpFallbackError = `${resp.status}${text ? `: ${text}` : ""}`;
			console.warn(`Access forbidden (403): ${text}`);
			return { ok: false, unauthorized: false, status: 403 };
		}
		if (resp.ok) {
			const refreshedToken = resp.headers.get("x-refreshed-token");
			if (refreshedToken) {
				saveStoredToken(refreshedToken);
				onUpdateToken?.(refreshedToken);
			}
			const sessId = resp.headers.get("mcp-session-id");
			if (sessId) {
				httpSessionId = sessId;
			}
			mcpEndpointUrl = endpoint;
			_fallbackMode = true;
			lastHttpFallbackError = "";
			return { ok: true, unauthorized: false, status: resp.status };
		}
		const text = await resp.text().catch(() => "");
		lastHttpFallbackError = `${resp.status}${text ? `: ${text}` : ""}`;
		console.warn(
			`HTTP fallback failed for ${endpoint} with status ${resp.status}`,
		);
		return { ok: false, unauthorized: false, status: resp.status };
	} catch (err) {
		lastHttpFallbackError = String(err);
		console.warn(`HTTP fallback initialization failed for ${endpoint}:`, err);
		return { ok: false, unauthorized: false, status: 0 };
	}
}

export async function callServerToolFallback(
	name: string,
	args: any,
	activeToken: string,
	onUpdateToken: (t: string) => void,
	onUnauthorized?: () => void,
	basePathOverride?: string,
): Promise<any> {
	const endpoint = mcpEndpointUrl || `${resolveBasePath(basePathOverride)}/mcp`;
	const payload = {
		jsonrpc: "2.0",
		method: "tools/call",
		params: {
			name,
			arguments: args,
		},
		id: Math.floor(Math.random() * 1000000),
	};

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"mcp-protocol-version": mcpVersion,
	};
	if (httpSessionId) {
		headers["mcp-session-id"] = httpSessionId;
	}
	if (activeToken) {
		headers.Authorization = `Bearer ${activeToken}`;
	}

	const resp = await fetch(endpoint, {
		method: "POST",
		credentials: "same-origin",
		headers,
		body: JSON.stringify(payload),
	});

	if (resp.status === 401) {
		console.warn("Unauthorized server call. Clearing token...");
		clearStoredToken();
		resetHttpSession();
		onUpdateToken("");
		onUnauthorized?.();
		throw new Error("HTTP error 401 (Unauthorized — token expired or missing)");
	}

	if (resp.status === 403) {
		const text = await resp.text().catch(() => "");
		console.warn(`Access forbidden (403): ${text}`);
		throw new Error(`HTTP error 403 (${text || "Forbidden"})`);
	}

	if (!resp.ok) {
		const text = await resp.text().catch(() => "");
		const detailedMsg = text ? `${resp.status} (${text})` : `${resp.status}`;
		throw new Error(`HTTP error ${detailedMsg}`);
	}

	const refreshedToken = resp.headers.get("x-refreshed-token");
	if (refreshedToken) {
		saveStoredToken(refreshedToken);
		onUpdateToken(refreshedToken);
	}

	const returnedSessionId = resp.headers.get("mcp-session-id");
	if (returnedSessionId) {
		httpSessionId = returnedSessionId;
	}

	const resultData = await resp.json();
	if (resultData?.error) {
		return {
			isError: true,
			error: resultData.error.message || String(resultData.error),
		};
	}
	return {
		isError: false,
		...resultData.result,
	};
}
