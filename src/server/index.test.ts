import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetSessionKeyForTesting, type K8sContext } from "~/k8s/index.js";
import { createFastifyApp, handleWebRequest, resetMcpServer } from "./index.js";
import { createMockK8sContext } from "./test-helpers.js";

describe("HTTP/SSE Server - MCP Lifecycle, Docs Traversal, CORS, & TrustProxy", () => {
	let k8sContext: K8sContext;

	beforeEach(async () => {
		delete process.env.AUTH_ENABLED;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.BASE_URL;
		delete process.env.CORS_ALLOWED_ORIGIN;
		delete process.env.CORS_ALLOW_CREDENTIALS;
		delete process.env.TRUST_PROXY;
		_resetSessionKeyForTesting();

		k8sContext = createMockK8sContext();
		await resetMcpServer(undefined, false, k8sContext);
	});

	afterEach(async () => {
		delete process.env.AUTH_ENABLED;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.BASE_URL;
		delete process.env.CORS_ALLOWED_ORIGIN;
		delete process.env.CORS_ALLOW_CREDENTIALS;
		delete process.env.TRUST_PROXY;
		await resetMcpServer();
		_resetSessionKeyForTesting();
	});

	test("OPTIONS request returns 204 with CORS headers", async () => {
		const req = new Request("http://localhost/mcp", { method: "OPTIONS" });
		const resp = await handleWebRequest(req);
		expect(resp.status).toBe(204);
		expect(resp.headers.get("access-control-allow-origin")).toBe("*");
	});

	test("Health checks (/healthz and /mcp/healthz) return ok with version and 503 when session key unset", async () => {
		const respInit = await handleWebRequest(
			new Request("http://localhost/healthz", { method: "GET" }),
		);
		expect(respInit.status).toBe(200);
		const bodyInit = (await respInit.json()) as any;
		expect(bodyInit.status).toBe("ok");
		expect(bodyInit.version).toMatch(/^\d+\.\d+\.\d+/);

		_resetSessionKeyForTesting();
		const resp503 = await handleWebRequest(
			new Request("http://localhost/mcp/healthz", { method: "GET" }),
		);
		expect(resp503.status).toBe(503);
		expect(((await resp503.json()) as any).message).toBe(
			"Session key not resolved yet",
		);
	});

	test("Serves UI HTML at root and /ui paths and rejects case-variant /docs/ traversal", async () => {
		for (const url of [
			"http://localhost/",
			"http://localhost/ui",
			"http://localhost/ui/",
		]) {
			const resp = await handleWebRequest(new Request(url, { method: "GET" }));
			expect(resp.status).toBe(200);
			expect(resp.headers.get("Content-Type")).toContain("text/html");
			expect(await resp.text()).toContain("nogoo9 Pod Manager");
		}

		for (const badDocPath of [
			"/docs/%252e%252e/secret",
			"/DOCS/%252e%252e/secret",
			"/docs/..%2Fsecret",
			"/DOCS/..%2Fsecret",
			"/docs/%5csecret",
			"/DOCS/%5csecret",
		]) {
			const resp = await handleWebRequest(
				new Request(`http://localhost${badDocPath}`, { method: "GET" }),
			);
			expect(resp.status).toBe(403);
		}
	});

	test("Permissions endpoint returns permissions report when auth disabled", async () => {
		const resp = await handleWebRequest(
			new Request("http://localhost/permissions", { method: "GET" }),
		);
		expect(resp.status).toBe(200);
		const body = (await resp.json()) as any;
		expect(body.configuredFlags).toBeDefined();
		expect(body.enabledTools).toContain("list_pods");
	});

	test("MCP endpoint (/mcp) - Stateful initialization and tool calling lifecycle", async () => {
		const initResp = await handleWebRequest(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "initialize",
					params: {
						protocolVersion: "2024-11-05",
						capabilities: {},
						clientInfo: { name: "test-client", version: "1.0" },
					},
					id: 1,
				}),
			}),
		);
		expect(initResp.status).toBe(200);
		const sessionId = initResp.headers.get("mcp-session-id");
		expect(sessionId).toBeTruthy();

		const getResp = await handleWebRequest(
			new Request("http://localhost/mcp", {
				method: "GET",
				headers: {
					Accept: "text/event-stream",
					"mcp-session-id": sessionId!,
					"mcp-protocol-version": "2024-11-05",
				},
			}),
		);
		expect(getResp.status).toBe(200);
		expect(getResp.headers.get("Content-Type")).toContain("text/event-stream");

		const postResp = await handleWebRequest(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"mcp-session-id": sessionId!,
					"mcp-protocol-version": "2024-11-05",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "tools/list",
					params: {},
					id: 2,
				}),
			}),
		);
		expect(postResp.status).toBe(200);
		const postBody = (await postResp.json()) as any;
		expect(postBody.result?.tools).toBeDefined();
	});

	test("MCP endpoint (/mcp) - Stateless initialization and tool calling lifecycle", async () => {
		await resetMcpServer(undefined, true, k8sContext);

		const initResp = await handleWebRequest(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "initialize",
					params: {
						protocolVersion: "2024-11-05",
						capabilities: {},
						clientInfo: { name: "test-client", version: "1.0" },
					},
					id: 1,
				}),
			}),
		);
		expect(initResp.status).toBe(200);
		expect(initResp.headers.get("mcp-session-id")).toBeNull();

		const listResp = await handleWebRequest(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					method: "tools/list",
					params: {},
					id: 2,
				}),
			}),
		);
		expect(listResp.status).toBe(200);
		const body = (await listResp.json()) as any;
		expect(body.result?.tools).toBeDefined();
	});

	test("createFastifyApp defaults TRUST_PROXY=false and ignores spoofed X-Forwarded-* headers", async () => {
		const app = await createFastifyApp({ skipSessionKeyResolution: true });
		try {
			const res = await app.inject({
				method: "GET",
				url: "/.well-known/oauth-protected-resource",
				headers: {
					host: "internal.service:3000",
					"x-forwarded-host": "evil.attacker.com",
					"x-forwarded-proto": "https",
				},
			});
			expect(res.statusCode).toBe(200);
			expect(res.json().resource).toBe("http://internal.service:3000");
		} finally {
			await app.close();
		}
	});

	test("handleWebRequest ignores spoofed forwarding headers when TRUST_PROXY=false and honors them when enabled", async () => {
		for (const trustProxyVal of [undefined, "false", "0"]) {
			if (trustProxyVal === undefined) {
				delete process.env.TRUST_PROXY;
			} else {
				process.env.TRUST_PROXY = trustProxyVal;
			}
			const resp = await handleWebRequest(
				new Request(
					"http://internal.service:3000/.well-known/oauth-protected-resource",
					{
						method: "GET",
						headers: {
							"x-forwarded-host": "evil.attacker.com",
							"x-forwarded-proto": "https",
							"x-forwarded-for": "1.2.3.4",
							"x-forwarded-port": "443",
							"x-real-ip": "1.2.3.4",
							forwarded: "for=1.2.3.4;host=evil.attacker.com;proto=https",
						},
					},
				),
			);
			expect(resp.status).toBe(200);
			expect(((await resp.json()) as any).resource).toBe(
				"http://internal.service:3000",
			);
		}

		process.env.TRUST_PROXY = "true";
		const trustedResp = await handleWebRequest(
			new Request(
				"http://internal.service:3000/.well-known/oauth-protected-resource",
				{
					method: "GET",
					headers: {
						"x-forwarded-host": "gateway.example.com",
						"x-forwarded-proto": "https",
					},
				},
			),
		);
		expect(trustedResp.status).toBe(200);
		expect(((await trustedResp.json()) as any).resource).toBe(
			"https://gateway.example.com",
		);
	});
});
