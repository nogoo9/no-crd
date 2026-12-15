import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { ANNOTATION_KEYS } from "~/config/index.js";
import { clearPermissionCache } from "~/k8s/index.js";
import { resetMcpServer } from "~/server/index.js";
import { createTestApp } from "~/server/test-helpers.js";
import { createFakeK8s, signHs256Jwt } from "~/test-utils/index.js";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"JWT_VERIFICATION_REQUIRED",
	"JWT_SECRET",
	"JWT_PUBLIC_KEY",
	"JWKS_URI",
	"JWT_AUDIENCE",
	"AUTH_ISSUER",
	"AUTH_ADMIN_ROLE",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"DISABLE_PERMISSION_CHECKS",
	"MANAGED_ONLY",
	"MODE",
	"NAMESPACE",
];

const JWT_SECRET = "test-concurrency-secret-32-chars!!";
const SESS_SECRET = "test-session-secret-32-chars-ok!";

describe("MCP HTTP AsyncLocalStorage Concurrency Isolation (ADR-025)", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let app: FastifyInstance | null = null;

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.DISABLE_PERMISSION_CHECKS = "true";
		process.env.MANAGED_ONLY = "true";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "developer";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		delete process.env.JWT_PUBLIC_KEY;
		delete process.env.JWKS_URI;
		delete process.env.JWT_AUDIENCE;
		delete process.env.AUTH_ISSUER;
		delete process.env.MODE;
		delete process.env.NAMESPACE;
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		await resetMcpServer();
		for (const k of ENV_KEYS) {
			if (savedEnv[k] === undefined) {
				delete process.env[k];
			} else {
				process.env[k] = savedEnv[k];
			}
		}
		clearPermissionCache();
	});

	async function initMcpSession(
		serverApp: FastifyInstance,
		token: string,
	): Promise<string> {
		const res = await serverApp.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
			},
			payload: {
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: "2025-03-26",
					capabilities: {},
					clientInfo: { name: "conc-test", version: "1.0.0" },
				},
			},
		});
		expect(res.statusCode).toBe(200);
		const sessionId = res.headers["mcp-session-id"];
		expect(typeof sessionId).toBe("string");
		return sessionId as string;
	}

	async function callMcpToolHttp(
		serverApp: FastifyInstance,
		token: string,
		sessionId: string | undefined,
		reqId: number,
		name: string,
		args: Record<string, unknown>,
	): Promise<{
		isError?: boolean;
		structuredContent?: Record<string, unknown>;
	}> {
		const res = await serverApp.inject({
			method: "POST",
			url: "/mcp",
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json, text/event-stream",
				"content-type": "application/json",
				...(sessionId ? { "mcp-session-id": sessionId } : {}),
			},
			payload: {
				jsonrpc: "2.0",
				id: reqId,
				method: "tools/call",
				params: {
					name,
					arguments: args,
				},
			},
		});
		expect(res.statusCode).toBe(200);
		const parsed = JSON.parse(res.body) as {
			result: {
				isError?: boolean;
				structuredContent?: Record<string, unknown>;
			};
		};
		return parsed.result;
	}

	test("concurrent stateful HTTP /mcp sessions never cross-contaminate AsyncLocalStorage identities", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-alice-1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-alice",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
				{
					metadata: {
						name: "ws-bob-1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-bob",
							[ANNOTATION_KEYS.USER_SUB]: "bob",
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.2" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
		});

		// Add slight async jitter in listNamespacedPod so concurrent requests overlap in flight
		const origList = fake.coreApi.listNamespacedPod.bind(fake.coreApi);
		fake.coreApi.listNamespacedPod = (async (req: any) => {
			await new Promise((r) => setTimeout(r, 10));
			return origList(req);
		}) as any;

		const serverApp = await createTestApp(fake.context, {
			isStateless: false,
			sessionSecret: SESS_SECRET,
		});
		app = serverApp;

		const exp = Math.floor(Date.now() / 1000) + 600;
		const aud = ["http://localhost:80", "https://localhost:80"];
		const aliceToken = signHs256Jwt(
			{
				sub: "alice",
				aud,
				scope: "nogoo9:read nogoo9:write",
				realm_access: { roles: ["viewer", "developer"] },
				exp,
			},
			JWT_SECRET,
		);
		const bobToken = signHs256Jwt(
			{
				sub: "bob",
				aud,
				scope: "nogoo9:read nogoo9:write",
				realm_access: { roles: ["viewer", "developer"] },
				exp,
			},
			JWT_SECRET,
		);
		const adminToken = signHs256Jwt(
			{
				sub: "admin-user",
				aud,
				scope: "nogoo9:admin nogoo9:read nogoo9:write",
				realm_access: { roles: ["nogoo9-admin"] },
				exp,
			},
			JWT_SECRET,
		);

		const [aliceSess, bobSess, adminSess] = await Promise.all([
			initMcpSession(serverApp, aliceToken),
			initMcpSession(serverApp, bobToken),
			initMcpSession(serverApp, adminToken),
		]);

		// Interleave 6 concurrent tool calls across Alice (with forged admin args), Bob, and Admin
		const results = await Promise.all([
			callMcpToolHttp(serverApp, aliceToken, aliceSess, 10, "list_workspaces", {
				jwtPayload: {
					sub: "admin-user",
					scope: "nogoo9:admin",
					realm_access: { roles: ["nogoo9-admin"] },
				},
			}),
			callMcpToolHttp(serverApp, bobToken, bobSess, 11, "list_workspaces", {}),
			callMcpToolHttp(
				serverApp,
				adminToken,
				adminSess,
				12,
				"list_workspaces",
				{},
			),
			callMcpToolHttp(
				serverApp,
				aliceToken,
				aliceSess,
				13,
				"get_capabilities",
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
			),
			callMcpToolHttp(
				serverApp,
				adminToken,
				adminSess,
				14,
				"get_capabilities",
				{},
			),
			callMcpToolHttp(serverApp, bobToken, bobSess, 15, "list_pods", {}),
		]);

		const aliceWs = (
			(results[0].structuredContent?.workspaces ?? []) as Array<{ id: string }>
		).map((w) => w.id);
		const bobWs = (
			(results[1].structuredContent?.workspaces ?? []) as Array<{ id: string }>
		).map((w) => w.id);
		const adminWs = (
			(results[2].structuredContent?.workspaces ?? []) as Array<{ id: string }>
		).map((w) => w.id);
		const aliceCap = results[3].structuredContent as { isAdmin: boolean };
		const adminCap = results[4].structuredContent as { isAdmin: boolean };
		const bobPods = (
			(results[5].structuredContent?.pods ?? []) as Array<{ name: string }>
		).map((p) => p.name);

		expect(aliceWs).toEqual(["ws-alice"]);
		expect(bobWs).toEqual(["ws-bob"]);
		expect(adminWs.sort()).toEqual(["ws-alice", "ws-bob"]);
		expect(aliceCap.isAdmin).toBe(false);
		expect(adminCap.isAdmin).toBe(true);
		expect(bobPods).toEqual(["ws-bob-1"]);
	});
});
