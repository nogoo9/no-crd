import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetSessionKeyForTesting } from "~/k8s/index.js";
import { McpSessionManager, sessionManager } from "~/server/sse.js";
import {
	createTestApp,
	restoreEnv,
	saveEnv,
	signHs256Jwt,
} from "~/server/test-helpers.js";
import { createFakeK8s } from "~/test-utils/index.js";

const JWT_SECRET = "test-sse-suite-hs256-secret-32chars!";
const SESS_SECRET = "test-sse-suite-session-secret-32byte";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"JWT_VERIFICATION_REQUIRED",
	"JWT_SECRET",
	"PROXY_SESSION_SECRET",
	"AUTH_ADMIN_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_READ_ROLE",
	"STATELESS",
];

describe("MCP Session Ownership, DELETE /mcp, Unknown 404, & SSE Stream Cleanup", () => {
	let app: any = null;
	let savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		savedEnv = saveEnv(ENV_KEYS);
		for (const k of ENV_KEYS) {
			delete process.env[k];
		}
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		await sessionManager.closeAll();
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	function makeJwt(sub: string) {
		return signHs256Jwt(
			{
				sub,
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
	}

	async function initMcpSession(token: string, baseUrl = ""): Promise<string> {
		const res = await app.inject({
			method: "POST",
			url: `${baseUrl}/mcp`,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			payload: {
				jsonrpc: "2.0",
				method: "initialize",
				params: {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "test-client", version: "1.0" },
				},
				id: 1,
			},
		});
		expect(res.statusCode).toBe(200);
		const sessionId = res.headers["mcp-session-id"] as string;
		expect(sessionId).toBeTruthy();
		return sessionId;
	}

	test("enforces session ownership (Alice vs Bob 403 without mutating Alice's session), unknown session 404, and DELETE /mcp termination", async () => {
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const aliceJwt = makeJwt("alice");
		const bobJwt = makeJwt("bob");

		const aliceSessionId = await initMcpSession(aliceJwt);
		expect(sessionManager.has(aliceSessionId)).toBe(true);
		expect(sessionManager.size).toBe(1);

		// Unknown session ID returns 404 without leaking a new session
		for (const method of ["POST", "GET", "DELETE"] as const) {
			const unknownRes = await app.inject({
				method,
				url: "/mcp",
				headers: {
					authorization: `Bearer ${aliceJwt}`,
					accept:
						method === "GET"
							? "text/event-stream"
							: "application/json, text/event-stream",
					"mcp-session-id": "nonexistent-session-id",
					"mcp-protocol-version": "2024-11-05",
					...(method === "POST" ? { "content-type": "application/json" } : {}),
				},
				...(method === "POST"
					? {
							payload: {
								jsonrpc: "2.0",
								method: "tools/list",
								params: {},
								id: 2,
							},
						}
					: {}),
			});
			expect(unknownRes.statusCode).toBe(404);
		}
		expect(sessionManager.size).toBe(1);

		// Bob cannot access or delete Alice's session (403 Forbidden), and Alice's session stays intact
		const bobPost = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${bobJwt}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
			payload: {
				jsonrpc: "2.0",
				method: "tools/list",
				params: {},
				id: 2,
			},
		});
		expect(bobPost.statusCode).toBe(403);

		const bobGet = await app.inject({
			method: "GET",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${bobJwt}`,
				accept: "text/event-stream",
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
		});
		expect(bobGet.statusCode).toBe(403);

		const bobDelete = await app.inject({
			method: "DELETE",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${bobJwt}`,
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
		});
		expect(bobDelete.statusCode).toBe(403);
		expect(sessionManager.has(aliceSessionId)).toBe(true);

		// Alice can still use her session
		const aliceTools = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${aliceJwt}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
			payload: {
				jsonrpc: "2.0",
				method: "tools/list",
				params: {},
				id: 3,
			},
		});
		expect(aliceTools.statusCode).toBe(200);
		expect(aliceTools.json().result?.tools).toBeDefined();

		// Unauthenticated DELETE /mcp returns 401
		const unauthDelete = await app.inject({
			method: "DELETE",
			url: "/mcp",
			headers: {
				"mcp-session-id": aliceSessionId,
			},
		});
		expect(unauthDelete.statusCode).toBe(401);
		expect(sessionManager.has(aliceSessionId)).toBe(true);

		// Owner DELETE /mcp closes and removes session; subsequent access returns 404
		const aliceDelete = await app.inject({
			method: "DELETE",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${aliceJwt}`,
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
		});
		expect(aliceDelete.statusCode).toBe(200);
		expect(sessionManager.has(aliceSessionId)).toBe(false);

		const afterDelete = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${aliceJwt}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
			payload: { jsonrpc: "2.0", method: "tools/list", params: {}, id: 4 },
		});
		expect(afterDelete.statusCode).toBe(404);
	});

	test("GET /mcp SSE stream cancels cleanly on client abort and reconnects without 409 Conflict", async () => {
		process.env.AUTH_ENABLED = "false";
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		await app.listen({ port: 0, host: "127.0.0.1" });
		const port = (app.server.address() as any).port;
		const baseUrl = `http://127.0.0.1:${port}`;

		const initRes = await fetch(`${baseUrl}/mcp`, {
			method: "POST",
			headers: {
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "initialize",
				params: {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "sse-client", version: "1.0" },
				},
				id: 1,
			}),
		});
		expect(initRes.status).toBe(200);
		const sessionId = initRes.headers.get("mcp-session-id")!;
		expect(sessionId).toBeTruthy();

		// 1. Open GET /mcp SSE stream, read keep-alive, then abort client connection
		const ac1 = new AbortController();
		const sse1 = await fetch(`${baseUrl}/mcp`, {
			method: "GET",
			headers: {
				accept: "text/event-stream",
				"mcp-session-id": sessionId,
				"mcp-protocol-version": "2024-11-05",
			},
			signal: ac1.signal,
		});
		expect(sse1.status).toBe(200);
		const reader1 = sse1.body!.getReader();
		const firstChunk = await reader1.read();
		expect(Buffer.from(firstChunk.value!).toString("utf8")).toContain(
			": keep-alive",
		);
		ac1.abort();
		await reader1.cancel().catch(() => {});

		// Give server socket close event a brief moment to cancel SDK transport stream
		await new Promise((r) => setTimeout(r, 80));

		// 2. Reconnect GET /mcp with same sessionId -> must return 200 OK (not 409 Conflict)
		const ac2 = new AbortController();
		const sse2 = await fetch(`${baseUrl}/mcp`, {
			method: "GET",
			headers: {
				accept: "text/event-stream",
				"mcp-session-id": sessionId,
				"mcp-protocol-version": "2024-11-05",
			},
			signal: ac2.signal,
		});
		expect(sse2.status).toBe(200);
		ac2.abort();
		await sse2.body?.cancel().catch(() => {});
	});

	test("STATELESS=true returns 405 on GET/DELETE /mcp and closes one-off server/transport after POST", async () => {
		process.env.AUTH_ENABLED = "false";
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, {
			isStateless: true,
			sessionSecret: SESS_SECRET,
		});

		const getRes = await app.inject({
			method: "GET",
			url: "/mcp",
			headers: { accept: "text/event-stream" },
		});
		expect(getRes.statusCode).toBe(405);
		expect(getRes.headers.allow).toBe("POST");

		const delRes = await app.inject({
			method: "DELETE",
			url: "/mcp",
		});
		expect(delRes.statusCode).toBe(405);
		expect(delRes.headers.allow).toBe("POST");

		const postRes = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			payload: {
				jsonrpc: "2.0",
				method: "tools/list",
				params: {},
				id: 1,
			},
		});
		expect(postRes.statusCode).toBe(200);
		expect(sessionManager.size).toBe(0);
	});

	test("McpSessionManager enforces max capacity eviction and idle TTL pruning", async () => {
		const closedIds: string[] = [];
		const makeFakeSession = (id: string, lastActivityAt: number) => ({
			server: {
				close: async () => {
					closedIds.push(id);
				},
			} as any,
			transport: {} as any,
			ownerSub: "alice",
			lastActivityAt,
		});

		const mgr = new McpSessionManager({ maxSessions: 2, idleTtlMs: 1000 });
		const now = Date.now();
		mgr.set("s1", makeFakeSession("s1", now - 200));
		mgr.set("s2", makeFakeSession("s2", now - 100));
		expect(mgr.size).toBe(2);

		// Adding s3 evicts oldest s1
		mgr.set("s3", makeFakeSession("s3", now));
		expect(mgr.size).toBe(2);
		expect(mgr.has("s1")).toBe(false);
		expect(mgr.has("s2")).toBe(true);
		expect(mgr.has("s3")).toBe(true);
		expect(closedIds).toContain("s1");

		// Idle expiry prunes expired session
		mgr.set("s-expired", makeFakeSession("s-expired", now - 5000));
		expect(mgr.get("s-expired")).toBeUndefined();
		expect(closedIds).toContain("s-expired");

		await mgr.closeAll();
		expect(mgr.size).toBe(0);
	});

	test("signed JWT missing sub claim returns 401 on /mcp and never creates or hijacks an anonymous session", async () => {
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const aliceJwt = makeJwt("alice");
		const aliceSessionId = await initMcpSession(aliceJwt);
		expect(sessionManager.size).toBe(1);

		const claimlessJwt = signHs256Jwt(
			{
				aud: "http://localhost:80",
				scope: "nogoo9:read",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		const initClaimless = await app.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${claimlessJwt}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			payload: {
				jsonrpc: "2.0",
				method: "initialize",
				params: {
					protocolVersion: "2024-11-05",
					capabilities: {},
					clientInfo: { name: "anon-client", version: "1.0" },
				},
				id: 1,
			},
		});
		expect(initClaimless.statusCode).toBe(401);
		expect(sessionManager.size).toBe(1);

		const getClaimless = await app.inject({
			method: "GET",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${claimlessJwt}`,
				accept: "text/event-stream",
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
		});
		expect(getClaimless.statusCode).toBe(401);

		const delClaimless = await app.inject({
			method: "DELETE",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${claimlessJwt}`,
				"mcp-session-id": aliceSessionId,
				"mcp-protocol-version": "2024-11-05",
			},
		});
		expect(delClaimless.statusCode).toBe(401);
		expect(sessionManager.has(aliceSessionId)).toBe(true);
	});
});
