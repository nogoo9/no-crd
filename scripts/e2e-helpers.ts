import { execFileSync } from "node:child_process";

export const BASE_URL = process.env.BASE_URL || "http://localhost:8080/nocr";
export const TOKEN_URL =
	process.env.TOKEN_URL ||
	"http://localhost:8080/auth/realms/nogoo9/protocol/openid-connect/token";
export const NS = process.env.NAMESPACE || "nogoo9";
export const DEPLOYMENT_NAME = process.env.MCP_DEPLOYMENT || "nogoo-mcp";

export function runKubectl(args: string[]): string {
	try {
		return execFileSync("kubectl", args, {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	} catch (err: any) {
		throw new Error(
			`kubectl command failed: kubectl ${args.join(" ")}\nError: ${err.stderr || err.message}`,
		);
	}
}

export function runKubectlJson(args: string[]): any {
	const output = runKubectl([...args, "-o", "json"]);
	return JSON.parse(output);
}

export function defaultScopesForUser(username: string): string {
	if (username === "admin") {
		return "openid mcp:read mcp:write nogoo9:admin";
	}
	if (username === "readuser" || username === "badsubuser") {
		return "openid mcp:read offline_access";
	}
	return "openid mcp:read mcp:write offline_access";
}

export interface TokenGrantResponse {
	access_token: string;
	id_token?: string;
	refresh_token?: string;
	expires_in?: number;
	refresh_expires_in?: number;
	scope?: string;
}

export async function fetchTokenResponse(
	username: string,
	password = "password",
	scopes: string = defaultScopesForUser(username),
): Promise<TokenGrantResponse> {
	const body = new URLSearchParams({
		client_id: "nogoo9-mcp",
		username,
		password,
		grant_type: "password",
		scope: scopes,
	});

	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: body.toString(),
	});

	if (!response.ok) {
		const text = await response.text();
		throw new Error(
			`Failed to fetch token for ${username} (scopes="${scopes}"): ${response.status} ${text}`,
		);
	}

	return (await response.json()) as TokenGrantResponse;
}

export async function fetchToken(
	username: string,
	password = "password",
	scopes: string = defaultScopesForUser(username),
): Promise<string> {
	const data = await fetchTokenResponse(username, password, scopes);
	return data.access_token;
}

export async function makeMcpCall(
	token: string | null,
	method: string,
	params: any,
	options?: {
		cookie?: string;
		baseUrl?: string;
	},
) {
	const targetBase = options?.baseUrl || BASE_URL;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	if (options?.cookie) {
		headers.Cookie = options.cookie;
	}

	// 1. Initialize
	const initResponse = await fetch(`${targetBase}/mcp`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			method: "initialize",
			params: {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "e2e-test", version: "1.0" },
			},
			id: 1,
		}),
	});

	if (!initResponse.ok) {
		return {
			status: initResponse.status,
			headers: initResponse.headers,
			error: await initResponse.text(),
		};
	}

	const sessionId = initResponse.headers.get("mcp-session-id");
	const callHeaders = { ...headers };
	if (sessionId) {
		callHeaders["mcp-session-id"] = sessionId;
	}

	// 2. Call target JSON-RPC method
	const callResponse = await fetch(`${targetBase}/mcp`, {
		method: "POST",
		headers: callHeaders,
		body: JSON.stringify({
			jsonrpc: "2.0",
			method,
			params,
			id: 2,
		}),
	});

	const text = await callResponse.text();
	let json: any = null;
	try {
		json = JSON.parse(text);
	} catch {}

	return {
		status: callResponse.status,
		headers: callResponse.headers,
		data: json || text,
	};
}

export function decodeJwt(token: string): any {
	try {
		const parts = token.split(".");
		if (parts.length !== 3) return null;
		const base64 = parts[1]!.replace(/-/g, "+").replace(/_/g, "/");
		return JSON.parse(Buffer.from(base64, "base64").toString("utf-8"));
	} catch {
		return null;
	}
}

export function parseSetCookies(headers: Headers): string[] {
	if (typeof (headers as any).getSetCookie === "function") {
		return (headers as any).getSetCookie();
	}
	const single = headers.get("set-cookie");
	return single ? [single] : [];
}

export async function waitForPodRunning(
	podName: string,
	timeoutSec = 60,
): Promise<boolean> {
	for (let i = 0; i < timeoutSec; i++) {
		try {
			const pod = runKubectlJson(["get", "pod", podName, "-n", NS]);
			if (pod.status?.phase === "Running" && pod.status?.podIP) {
				return true;
			}
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	return false;
}

export async function waitForPodDeleted(
	podName: string,
	timeoutSec = 30,
): Promise<boolean> {
	for (let i = 0; i < timeoutSec; i++) {
		try {
			runKubectlJson(["get", "pod", podName, "-n", NS]);
		} catch (err: any) {
			if (
				err.message.includes("NotFound") ||
				err.message.includes("not found")
			) {
				return true;
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	return false;
}

export async function waitForNoTerminatingPods(
	labelSelector = "app=nogoo9-mcp",
	timeoutMs = 30000,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const res = runKubectlJson(["get", "pods", "-n", NS, "-l", labelSelector]);
		const items: any[] = res.items || [];
		const terminating = items.some((p) =>
			Boolean(p.metadata?.deletionTimestamp),
		);
		if (!terminating && items.length > 0) {
			return;
		}
		await new Promise((r) => setTimeout(r, 350));
	}
}

export async function waitForHealthzReady(
	consecutivePasses = 6,
	timeoutMs = 60000,
): Promise<void> {
	await waitForNoTerminatingPods();
	await new Promise((r) => setTimeout(r, 1000));
	const start = Date.now();
	let streak = 0;
	let lastDiag = "none";
	while (Date.now() - start < timeoutMs) {
		try {
			const res = await fetch(`${BASE_URL}/healthz`, {
				headers: { Connection: "close" },
				signal: AbortSignal.timeout(3000),
			});
			if (res.status === 200) {
				await res.arrayBuffer();
				streak++;
				if (streak >= consecutivePasses) {
					return;
				}
			} else {
				lastDiag = `HTTP ${res.status}: ${await res.text()}`;
				streak = 0;
			}
		} catch (err: any) {
			lastDiag = `ERR: ${err?.message || String(err)}`;
			streak = 0;
		}
		await new Promise((r) => setTimeout(r, 350));
	}
	throw new Error(
		`Gateway ${BASE_URL}/healthz did not stabilize to 200 within ${timeoutMs}ms (last: ${lastDiag})`,
	);
}

/**
 * Temporarily patches environment variables on `deployment/nogoo-mcp`, waits for
 * rollout readiness and Ingress endpoint convergence, runs `fn()`, and restores original deployment env values cleanly.
 */
export async function withDeploymentEnv(
	patch: Record<string, string | null>,
	fn: () => Promise<void>,
): Promise<void> {
	const dep = runKubectlJson(["get", "deployment", DEPLOYMENT_NAME, "-n", NS]);
	const envList: Array<{ name: string; value?: string; valueFrom?: unknown }> =
		dep.spec?.template?.spec?.containers?.[0]?.env || [];
	const containerName: string =
		dep.spec?.template?.spec?.containers?.[0]?.name || "mcp";

	const prevMap = new Map<string, string | null>();
	const prevValueFromEntries: Array<{ name: string; valueFrom: unknown }> = [];
	for (const key of Object.keys(patch)) {
		const existing = envList.find((e) => e.name === key);
		if (existing?.valueFrom !== undefined) {
			prevValueFromEntries.push({
				name: existing.name,
				valueFrom: existing.valueFrom,
			});
			continue;
		}
		prevMap.set(key, existing?.value !== undefined ? existing.value : null);
	}

	const waitForRollout = async () => {
		runKubectl([
			"rollout",
			"status",
			`deployment/${DEPLOYMENT_NAME}`,
			"-n",
			NS,
			"--timeout=120s",
		]);
		await waitForHealthzReady();
	};

	const applyEnvPatch = async (targetMap: Record<string, string | null>) => {
		const entries = Object.entries(targetMap);
		if (entries.length === 0) return;
		const args = ["set", "env", `deployment/${DEPLOYMENT_NAME}`, "-n", NS];
		for (const [k, v] of entries) {
			args.push(v === null ? `${k}-` : `${k}=${v}`);
		}
		runKubectl(args);
	};

	await applyEnvPatch(patch);
	await waitForRollout();
	try {
		await fn();
	} finally {
		const restoreObj: Record<string, string | null> = {};
		for (const [k, v] of prevMap.entries()) {
			restoreObj[k] = v;
		}
		await applyEnvPatch(restoreObj);
		if (prevValueFromEntries.length > 0) {
			const currentDep = runKubectlJson([
				"get",
				"deployment",
				DEPLOYMENT_NAME,
				"-n",
				NS,
			]);
			const currentEnv: Array<{
				name: string;
				value?: string;
				valueFrom?: unknown;
			}> = currentDep.spec?.template?.spec?.containers?.[0]?.env || [];
			const restoredNames = new Set(prevValueFromEntries.map((e) => e.name));
			const mergedEnv = [
				...currentEnv.filter((e) => !restoredNames.has(e.name)),
				...prevValueFromEntries,
			];
			const patchPayload = JSON.stringify({
				spec: {
					template: {
						spec: {
							containers: [{ name: containerName, env: mergedEnv }],
						},
					},
				},
			});
			runKubectl([
				"patch",
				"deployment",
				DEPLOYMENT_NAME,
				"-n",
				NS,
				"--type=strategic",
				"-p",
				patchPayload,
			]);
		}
		await waitForRollout();
	}
}
