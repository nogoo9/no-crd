import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import http from "node:http";
import type net from "node:net";
import { ApiException } from "@kubernetes/client-node";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	InvalidUserIdentityError,
	SESSION_CLAIMS_SYMBOL,
} from "~/auth/index.js";
import { createFakeK8s } from "~/test-utils/index.js";
import { getK8sError, isForbidden, isNotFound } from "./errors.js";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	decryptRefreshToken,
	encryptRefreshToken,
	extractSessionCookieUserSub,
	formatPeerUrl,
	getActiveSiblingPodIps,
	getSessionKey,
	getSessionKeySource,
	normalizeIp,
	reconstructSessionPayload,
	resolveSessionSecret,
	resolveSessionSecretFromEnvOrStore,
	resolveSessionSecretWithPeers,
	type SessionPayload,
	setJsonPathValue,
	verifySessionCookie,
} from "./session.js";

async function startPeerKeyServer(
	handler: (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		attempt: number,
	) => void,
): Promise<{
	port: number;
	requests: http.IncomingMessage[];
	close: () => Promise<void>;
}> {
	let attempt = 0;
	const requests: http.IncomingMessage[] = [];
	const sockets = new Set<net.Socket>();
	const server = http.createServer((req, res) => {
		attempt++;
		requests.push(req);
		handler(req, res, attempt);
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.once("close", () => sockets.delete(s));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
	const port = (server.address() as net.AddressInfo).port;
	return {
		port,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
				for (const s of sockets) s.destroy();
				sockets.clear();
			}),
	};
}

const TEST_SECRET = "test-secret-key-for-hmac-signing";

describe("createSessionCookie", () => {
	test("creates a base64url payload + signature", () => {
		const jwt = { sub: "user-1", realm_access: { roles: ["admin"] } };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);

		expect(cookie).toContain(".");
		const [payloadStr, sig] = cookie.split(".");
		expect(payloadStr).toBeTruthy();
		expect(sig).toBeTruthy();

		// Decode and verify payload structure
		const payload = JSON.parse(
			Buffer.from(payloadStr, "base64url").toString("utf-8"),
		) as SessionPayload;
		expect(payload.sub).toBe("user-1");
		expect(payload.roles).toEqual(["admin"]);
		expect(payload.exp).toBeGreaterThan(payload.iat);
		expect(payload.exp - payload.iat).toBe(1800);
	});

	test("uses custom subJsonPath", () => {
		const jwt = { user_id: "custom-user" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800, "$.user_id");

		const payload = verifySessionCookie(cookie, TEST_SECRET);
		expect(payload?.sub).toBe("custom-user");
	});

	test("uses custom rolesJsonPath", () => {
		const jwt = { sub: "u1", app_roles: ["reader", "writer"] };
		const cookie = createSessionCookie(
			jwt,
			TEST_SECRET,
			1800,
			"$.sub",
			"$.app_roles",
		);

		const payload = verifySessionCookie(cookie, TEST_SECRET);
		expect(payload?.roles).toEqual(["reader", "writer"]);
	});

	test("throws when sub is missing and throws InvalidUserIdentityError when sub is unsafe", () => {
		expect(() => createSessionCookie({}, TEST_SECRET, 1800)).toThrow(
			/Identity claim not found in token/,
		);
		expect(() =>
			createSessionCookie({ sub: "alice@corp.com" }, TEST_SECRET, 1800),
		).toThrow(InvalidUserIdentityError);
		expect(() =>
			createSessionCookie({ sub: "auth0|123" }, TEST_SECRET, 1800),
		).toThrow(InvalidUserIdentityError);
		expect(() =>
			createSessionCookie({ sub: "a".repeat(64) }, TEST_SECRET, 1800),
		).toThrow(InvalidUserIdentityError);
	});

	test("handles missing roles gracefully", () => {
		const jwt = { sub: "user" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);
		const payload = verifySessionCookie(cookie, TEST_SECRET);
		expect(payload?.roles).toEqual([]);
		expect(payload?.scopes).toEqual([]);
	});

	test("extracts scopes via custom scopeJsonPath and round-trips", () => {
		const jwt = {
			sub: "user-scopes",
			permissions: ["mcp:read", "mcp:write"],
		};
		const cookie = createSessionCookie(
			jwt,
			TEST_SECRET,
			1800,
			"$.sub",
			"$.roles",
			"$.permissions",
		);
		const payload = verifySessionCookie(cookie, TEST_SECRET);
		expect(payload?.scopes).toEqual(["mcp:read", "mcp:write"]);
	});
});

describe("verifySessionCookie", () => {
	test("verifies a valid cookie", () => {
		const jwt = {
			sub: "user-1",
			realm_access: { roles: ["viewer"] },
			scope: "openid mcp:read",
		};
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);

		const payload = verifySessionCookie(cookie, TEST_SECRET);
		expect(payload).not.toBeNull();
		expect(payload!.sub).toBe("user-1");
		expect(payload!.roles).toEqual(["viewer"]);
		expect(payload!.scopes).toEqual(["openid", "mcp:read"]);
	});

	test("rejects legacy cookies without scopes array or invalid sub/exp", () => {
		const signPayload = (obj: Record<string, unknown>) => {
			const encoded = Buffer.from(JSON.stringify(obj)).toString("base64url");
			const sig = createHmac("sha256", TEST_SECRET)
				.update(encoded)
				.digest("base64url");
			return `${encoded}.${sig}`;
		};
		const future = Math.floor(Date.now() / 1000) + 600;

		expect(
			verifySessionCookie(
				signPayload({ sub: "user-1", roles: [], iat: 1, exp: future }),
				TEST_SECRET,
			),
		).toBeNull();

		expect(
			verifySessionCookie(
				signPayload({
					sub: "alice@corp.com",
					roles: [],
					scopes: [],
					iat: 1,
					exp: future,
				}),
				TEST_SECRET,
			),
		).toBeNull();

		expect(
			verifySessionCookie(
				signPayload({
					sub: "user-1",
					roles: [],
					scopes: [],
					iat: 1,
					exp: "9999999999",
				}),
				TEST_SECRET,
			),
		).toBeNull();
	});

	test("returns null for tampered payload", () => {
		const jwt = { sub: "user-1" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);

		// Tamper with the payload
		const [_, sig] = cookie.split(".");
		const tamperedPayload = Buffer.from(
			JSON.stringify({ sub: "hacker", roles: [], iat: 0, exp: 9999999999 }),
		).toString("base64url");

		expect(
			verifySessionCookie(`${tamperedPayload}.${sig}`, TEST_SECRET),
		).toBeNull();
	});

	test("returns null for tampered signature", () => {
		const jwt = { sub: "user-1" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);

		const [payloadStr] = cookie.split(".");
		expect(
			verifySessionCookie(`${payloadStr}.tampered-sig`, TEST_SECRET),
		).toBeNull();
	});

	test("returns null for wrong secret", () => {
		const jwt = { sub: "user-1" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);
		expect(verifySessionCookie(cookie, "wrong-secret")).toBeNull();
	});

	test("returns null for expired cookie", () => {
		const jwt = { sub: "user-1" };
		// Create a cookie that expired 10 seconds ago
		const cookie = createSessionCookie(jwt, TEST_SECRET, -10);
		expect(verifySessionCookie(cookie, TEST_SECRET)).toBeNull();
	});

	test("returns null for malformed cookie (no dot)", () => {
		expect(verifySessionCookie("nodothere", TEST_SECRET)).toBeNull();
	});

	test("returns null for empty string", () => {
		expect(verifySessionCookie("", TEST_SECRET)).toBeNull();
	});

	test("returns null for invalid base64 payload", () => {
		expect(verifySessionCookie("!!!.sig", TEST_SECRET)).toBeNull();
	});
});

describe("extractSessionCookieUserSub", () => {
	test("extracts sub from valid cookie", () => {
		const jwt = { sub: "user-42" };
		const cookie = createSessionCookie(jwt, TEST_SECRET, 1800);
		expect(extractSessionCookieUserSub(cookie, TEST_SECRET)).toBe("user-42");
	});

	test("returns null for invalid cookie", () => {
		expect(extractSessionCookieUserSub("bad.cookie", TEST_SECRET)).toBeNull();
	});
});

describe("resolveSessionSecret", () => {
	beforeEach(() => {
		_resetSessionKeyForTesting();
	});

	afterEach(() => {
		_resetSessionKeyForTesting();
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.JWT_SECRET;
	});

	test("resolves from PROXY_SESSION_SECRET env var", async () => {
		process.env.PROXY_SESSION_SECRET = "my-session-secret";
		expect(getSessionKeySource()).toBeNull();
		const key = await resolveSessionSecret(null, "nogoo9");
		expect(key).toBe("my-session-secret");
		expect(getSessionKeySource()).toBe("env");
	});

	test("resolves from JWT_SECRET env var", async () => {
		process.env.JWT_SECRET = "my-jwt-secret";
		const key = await resolveSessionSecret(null, "nogoo9");
		expect(key).toBe("my-jwt-secret");
		expect(getSessionKeySource()).toBe("env");
	});

	test("prefers PROXY_SESSION_SECRET over JWT_SECRET", async () => {
		process.env.PROXY_SESSION_SECRET = "session-key";
		process.env.JWT_SECRET = "jwt-key";
		const key = await resolveSessionSecret(null, "nogoo9");
		expect(key).toBe("session-key");
		expect(getSessionKeySource()).toBe("env");
	});

	test("generates random key when no env vars and no k8s API", async () => {
		const key = await resolveSessionSecret(null, "nogoo9");
		expect(key.length).toBe(64); // 32 random bytes → 64 hex chars
		expect(getSessionKeySource()).toBe("memory");
	});

	test("caches key across calls", async () => {
		const key1 = await resolveSessionSecret(null, "nogoo9");
		const key2 = await resolveSessionSecret(null, "nogoo9");
		expect(key1).toBe(key2);
	});

	test("resolveSessionSecretFromEnvOrStore resolves k8s Secret, handles empty Secret data, and supports v1.4 ApiException .code", async () => {
		const fake = createFakeK8s({
			secrets: [
				{
					metadata: { name: "nogoo9-session-key", namespace: "nogoo9" },
					data: {
						key: Buffer.from("k8s-secret-key").toString("base64"),
					},
				},
			],
		});

		const key = await resolveSessionSecretFromEnvOrStore(
			fake.coreApi,
			"nogoo9",
		);
		expect(key).toBe("k8s-secret-key");
		expect(getSessionKeySource()).toBe("secret");

		// Empty data in existing Secret falls through cleanly instead of caching ""
		_resetSessionKeyForTesting();
		fake.reset({
			secrets: [
				{
					metadata: { name: "nogoo9-session-key", namespace: "nogoo9" },
					data: {},
				},
			],
		});
		const emptyKey = await resolveSessionSecretFromEnvOrStore(
			fake.coreApi,
			"nogoo9",
		);
		expect(emptyKey).toBeNull();
		expect(getSessionKey()).toBe("");

		// K8s v1.4 ApiException (.code = 404 / 409 / 403)
		const api404 = new ApiException(
			404,
			"not found",
			{ kind: "Status", code: 404 },
			{},
		);
		const api403 = new ApiException(
			403,
			"forbidden",
			{ kind: "Status", code: 403 },
			{},
		);
		expect(getK8sError(api404)).toEqual({
			statusCode: 404,
			body: { kind: "Status", code: 404 },
		});
		expect(isNotFound(api404)).toBe(true);
		expect(isForbidden(api403)).toBe(true);

		// 404 on read followed by 409 on create triggers 409 race retry using ApiException(.code)
		_resetSessionKeyForTesting();
		const raceFake = createFakeK8s();
		raceFake.injectFault("readNamespacedSecret", {
			error: () =>
				new ApiException(404, "not found", { kind: "Status", code: 404 }, {}),
			times: 1,
		});
		raceFake.injectFault("createNamespacedSecret", {
			error: () =>
				new ApiException(
					409,
					"already exists",
					{ kind: "Status", code: 409 },
					{},
				),
			times: 1,
		});
		raceFake.putSecret(
			{
				metadata: { name: "nogoo9-session-key", namespace: "nogoo9" },
				data: { key: Buffer.from("race-winner-key").toString("base64") },
			},
			"nogoo9",
		);
		const raceKey = await resolveSessionSecretFromEnvOrStore(
			raceFake.coreApi,
			"nogoo9",
		);
		expect(raceKey).toBe("race-winner-key");
		expect(getSessionKeySource()).toBe("secret");
	});

	describe("peer discovery logic", () => {
		let peerServer: Awaited<ReturnType<typeof startPeerKeyServer>> | null =
			null;

		beforeEach(() => {
			_resetSessionKeyForTesting();
		});

		afterEach(async () => {
			if (peerServer) {
				await peerServer.close();
				peerServer = null;
			}
			_resetSessionKeyForTesting();
			delete process.env.PROXY_SESSION_SECRET;
			delete process.env.JWT_SECRET;
			delete process.env.HOSTNAME;
		});

		test("peer discovery: leader generates key immediately without querying peers", async () => {
			process.env.HOSTNAME = "pod-1";
			peerServer = await startPeerKeyServer((_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ key: "peer-key" }));
			});

			const fake = createFakeK8s({
				defaultNamespace: "default",
				pods: [
					{
						metadata: {
							name: "pod-1",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			const key = await resolveSessionSecret(
				fake.coreApi,
				"default",
				peerServer.port,
			);
			expect(key).toBeTruthy();
			expect(key).not.toBe("peer-key");
			expect(peerServer.requests).toHaveLength(0);
		});

		test("peer discovery: follower adopts key from leader over real HTTP and supports app.kubernetes.io/name fallback", async () => {
			process.env.HOSTNAME = "pod-2";
			peerServer = await startPeerKeyServer((req, res) => {
				if (req.headers["x-nogoo9-internal"] === "default") {
					res.writeHead(200, { "content-type": "application/json" });
					res.end(JSON.stringify({ key: "leader-key" }));
					return;
				}
				res.writeHead(403);
				res.end();
			});

			const fake = createFakeK8s({
				defaultNamespace: "default",
				pods: [
					{
						metadata: {
							name: "pod-1",
							namespace: "default",
							labels: { "app.kubernetes.io/name": "custom-gateway" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
							conditions: [{ type: "Ready", status: "True" }],
						},
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "default",
							labels: { "app.kubernetes.io/name": "custom-gateway" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
							conditions: [{ type: "Ready", status: "True" }],
						},
					},
				],
			});

			fake.injectFault("createNamespacedSecret", {
				statusCode: 403,
				message: "Forbidden",
			});

			const key = await resolveSessionSecret(
				fake.coreApi,
				"default",
				peerServer.port,
			);
			expect(key).toBe("leader-key");
			expect(peerServer.requests).toHaveLength(1);
			const listOp = fake.operations.find((o) => o.op === "listNamespacedPod");
			expect((listOp?.args as any)?.labelSelector).toBe(
				"app.kubernetes.io/name=custom-gateway",
			);
		});

		test("peer discovery: follower retries when leader returns 503 then adopts key, and excludes Pending/CrashLoopBackOff pods", async () => {
			process.env.HOSTNAME = "pod-2";
			peerServer = await startPeerKeyServer((_req, res, attempt) => {
				if (attempt === 1) {
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "not ready" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ key: "leader-key-after-retry" }));
			});

			const fake = createFakeK8s({
				defaultNamespace: "default",
				pods: [
					{
						metadata: {
							name: "pod-0-pending",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T11:58:00Z"),
						},
						status: { phase: "Pending" },
					},
					{
						metadata: {
							name: "pod-0-crash",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T11:59:00Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.9",
							conditions: [{ type: "Ready", status: "False" }],
							containerStatuses: [
								{
									name: "mcp",
									ready: false,
									restartCount: 3,
									image: "mcp:latest",
									imageID: "sha256:abc",
									state: { waiting: { reason: "CrashLoopBackOff" } },
								},
							],
						},
					},
					{
						metadata: {
							name: "pod-1",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
							conditions: [{ type: "Ready", status: "True" }],
						},
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "default",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
							conditions: [{ type: "Ready", status: "True" }],
						},
					},
				],
			});

			fake.injectFault("createNamespacedSecret", {
				statusCode: 403,
				message: "Forbidden",
			});

			const key = await resolveSessionSecret(
				fake.coreApi,
				"default",
				peerServer.port,
			);
			expect(key).toBe("leader-key-after-retry");
			expect(peerServer.requests.length).toBe(2);
		});

		test("peer discovery: follower falls back to random key if leader is unreachable", async () => {
			process.env.HOSTNAME = "pod-2";
			// Bind and immediately close an ephemeral port so connections get ECONNREFUSED
			const closedServer = await startPeerKeyServer((_req, res) => {
				res.end();
			});
			const unusedPort = closedServer.port;
			await closedServer.close();

			const fake = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "pod-1",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			fake.injectFault("createNamespacedSecret", {
				statusCode: 403,
				message: "Forbidden",
			});

			const key = await resolveSessionSecret(
				fake.coreApi,
				"nogoo9",
				unusedPort,
			);
			expect(key).toBeTruthy();
			expect(key.length).toBe(64);
			expect(getSessionKeySource()).toBe("memory");
		});

		test("peer discovery: excludes workspace pods, invokes onKeyReady, and does NOT overwrite adopted key if onKeyReady throws", async () => {
			process.env.HOSTNAME = "pod-2";
			peerServer = await startPeerKeyServer((_req, res) => {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ key: "adopted-key" }));
			});

			const fake = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "ws-oldest",
							namespace: "nogoo9",
							creationTimestamp: new Date("2026-06-12T11:00:00Z"),
							labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
						},
						status: { phase: "Running", podIP: "10.0.0.99" },
					},
					{
						metadata: {
							name: "spawner-ws",
							namespace: "nogoo9",
							creationTimestamp: new Date("2026-06-12T11:05:00Z"),
							labels: {
								app: "nogoo9-mcp",
								"nogoo9/managed-by": "nogoo9-spawner",
							},
						},
						status: { phase: "Running", podIP: "10.0.0.98" },
					},
					{
						metadata: {
							name: "pod-1",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			let followerReadyCount = 0;
			const followerKey = await resolveSessionSecretWithPeers(
				fake.coreApi,
				"nogoo9",
				peerServer.port,
				async () => {
					followerReadyCount++;
				},
			);
			expect(followerKey).toBe("adopted-key");
			expect(followerReadyCount).toBe(1);
			expect(getSessionKeySource()).toBe("peer");

			// If onKeyReady throws, error propagates and adopted cachedSessionKey is preserved (NOT overwritten with random)
			_resetSessionKeyForTesting();
			await expect(
				resolveSessionSecretWithPeers(
					fake.coreApi,
					"nogoo9",
					peerServer.port,
					async () => {
						throw new Error("EADDRINUSE");
					},
				),
			).rejects.toThrow("EADDRINUSE");
			expect(getSessionKey()).toBe("adopted-key");
			expect(getSessionKeySource()).toBe("peer");

			// Leader path invokes onKeyReady too
			_resetSessionKeyForTesting();
			process.env.HOSTNAME = "pod-1";
			let leaderReadyCount = 0;
			const leaderKey = await resolveSessionSecretWithPeers(
				fake.coreApi,
				"nogoo9",
				peerServer.port,
				async () => {
					leaderReadyCount++;
				},
			);
			expect(leaderKey.length).toBe(64);
			expect(leaderReadyCount).toBe(1);
			expect(getSessionKeySource()).toBe("memory");
		});

		test("peer discovery: simultaneous cold-start with Ready=False elects oldest non-crashing pod and follower adopts leader key", async () => {
			let leaderKeyPublished = "";
			let attemptCounter = 0;

			const fake = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "pod-crash",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T11:59:00Z"),
						},
						status: {
							phase: "Running",
							podIP: "10.0.0.99",
							conditions: [{ type: "Ready", status: "False" }],
							containerStatuses: [
								{
									name: "mcp",
									ready: false,
									restartCount: 4,
									image: "mcp:latest",
									imageID: "sha256:crash",
									state: { waiting: { reason: "CrashLoopBackOff" } },
								},
							],
						},
					},
					{
						metadata: {
							name: "pod-run-err",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T11:59:30Z"),
						},
						status: {
							phase: "Running",
							podIP: "10.0.0.98",
							conditions: [{ type: "Ready", status: "False" }],
							containerStatuses: [
								{
									name: "mcp",
									ready: false,
									restartCount: 1,
									image: "mcp:latest",
									imageID: "sha256:runerr",
									state: {
										terminated: { exitCode: 1, reason: "RunContainerError" },
									},
								},
							],
						},
					},
					{
						metadata: {
							name: "pod-1",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:00Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
							conditions: [{ type: "Ready", status: "False" }],
						},
					},
					{
						metadata: {
							name: "pod-2",
							namespace: "nogoo9",
							labels: { app: "nogoo9-mcp" },
							creationTimestamp: new Date("2026-06-12T12:00:05Z"),
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.2",
							conditions: [{ type: "Ready", status: "False" }],
						},
					},
				],
			});

			// Verify getActiveSiblingPodIps accepts booting Ready=False pod-2 and excludes crashing pods
			const siblingIps = await getActiveSiblingPodIps(fake.coreApi, "nogoo9");
			expect(siblingIps.has("127.0.0.1")).toBe(true);
			expect(siblingIps.has("127.0.0.2")).toBe(true);
			expect(siblingIps.has("10.0.0.99")).toBe(false);
			expect(siblingIps.has("10.0.0.98")).toBe(false);

			// Start pod-1 internal endpoint: returns 503 on first poll while booting, then 200 with leaderKey
			peerServer = await startPeerKeyServer((req, res) => {
				attemptCounter++;
				if (req.headers["x-nogoo9-internal"] !== "nogoo9") {
					res.writeHead(403);
					res.end();
					return;
				}
				if (attemptCounter === 1 || !leaderKeyPublished) {
					res.writeHead(503, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "booting" }));
					return;
				}
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ key: leaderKeyPublished }));
			});

			// 1. pod-1 boots while all pods report Ready=False -> excludes pod-crash/pod-run-err, becomes leader
			process.env.HOSTNAME = "pod-1";
			const leaderKey = await resolveSessionSecretWithPeers(
				fake.coreApi,
				"nogoo9",
				peerServer.port,
				async () => {
					leaderKeyPublished = getSessionKey();
				},
			);
			expect(leaderKey.length).toBe(64);
			expect(leaderKeyPublished).toBe(leaderKey);
			expect(peerServer.requests).toHaveLength(0);

			// 2. pod-2 boots simultaneously (pod-1 still has Ready=False!) -> polls pod-1 across 503 retry and adopts key
			_resetSessionKeyForTesting();
			process.env.HOSTNAME = "pod-2";
			const followerKey = await resolveSessionSecretWithPeers(
				fake.coreApi,
				"nogoo9",
				peerServer.port,
			);
			expect(followerKey).toBe(leaderKey);
			expect(getSessionKeySource()).toBe("peer");
			expect(peerServer.requests.length).toBe(2);
		});

		test("C6: formatPeerUrl brackets IPv6 addresses and normalizeIp canonicalizes IPv6 & IPv4-mapped IPv6", () => {
			expect(formatPeerUrl("10.0.0.1", 3001)).toBe(
				"http://10.0.0.1:3001/internal/session-key",
			);
			expect(formatPeerUrl("fd00::1", 3001)).toBe(
				"http://[fd00::1]:3001/internal/session-key",
			);
			expect(
				formatPeerUrl("2001:0db8:0000:0000:0000:0000:0000:0001", 3001),
			).toBe("http://[2001:db8::1]:3001/internal/session-key");
			expect(normalizeIp("::ffff:10.0.0.1")).toBe("10.0.0.1");
			expect(normalizeIp("2001:0db8:0000::0001")).toBe("2001:db8::1");
			expect(normalizeIp("fe80::1%eth0")).toBe("fe80::1");
		});
	});
});

describe("getActiveSiblingPodIps", () => {
	let nowSpy: ReturnType<typeof spyOn> | null = null;

	beforeEach(() => {
		_resetSessionKeyForTesting();
	});

	afterEach(() => {
		nowSpy?.mockRestore();
		nowSpy = null;
		_resetSessionKeyForTesting();
		delete process.env.HOSTNAME;
	});

	test("caches IPs for 15s, excludes workspace/non-Running pods, normalizes IPv6, and refreshes missed candidate after 2s cooldown", async () => {
		let fakeNow = 1_000_000;
		nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ctrl-1",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp" },
					},
					status: {
						phase: "Running",
						podIP: "10.0.0.10",
						podIPs: [
							{ ip: "10.0.0.10" },
							{ ip: "10.0.0.11" },
							{ ip: "2001:0db8:0000:0000:0000:0000:0000:0001" },
						],
					},
				},
				{
					metadata: {
						name: "ws-1",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
					},
					status: { phase: "Running", podIP: "10.0.0.99" },
				},
			],
		});

		const ips1 = await getActiveSiblingPodIps(fake.coreApi, "nogoo9", {
			candidateIp: "::ffff:10.0.0.10",
		});
		expect(ips1.has("10.0.0.10")).toBe(true);
		expect(ips1.has("10.0.0.11")).toBe(true);
		expect(ips1.has("2001:db8::1")).toBe(true);
		expect(ips1.has("10.0.0.99")).toBe(false);
		expect(
			fake.operations.filter((o) => o.op === "listNamespacedPod"),
		).toHaveLength(1);

		// Within 15s and candidate known -> cache hit
		fakeNow += 1_000;
		const ips2 = await getActiveSiblingPodIps(fake.coreApi, "nogoo9", {
			candidateIp: "10.0.0.10",
		});
		expect(ips2.has("10.0.0.10")).toBe(true);
		expect(
			fake.operations.filter((o) => o.op === "listNamespacedPod"),
		).toHaveLength(1);

		// Add ctrl-2 and verify unknown candidate after 2s cooldown refreshes
		fake.putPod(
			{
				metadata: {
					name: "ctrl-2",
					namespace: "nogoo9",
					labels: { app: "nogoo9-mcp" },
				},
				status: { phase: "Running", podIP: "10.0.0.12" },
			},
			"nogoo9",
		);
		fakeNow += 5_000;
		const ips3 = await getActiveSiblingPodIps(fake.coreApi, "nogoo9", {
			candidateIp: "10.0.0.12",
		});
		expect(ips3.has("10.0.0.12")).toBe(true);
		expect(
			fake.operations.filter((o) => o.op === "listNamespacedPod"),
		).toHaveLength(2);

		// Another unknown candidate within 2s cooldown -> still cached
		fakeNow += 500;
		await getActiveSiblingPodIps(fake.coreApi, "nogoo9", {
			candidateIp: "10.0.0.13",
		});
		expect(
			fake.operations.filter((o) => o.op === "listNamespacedPod"),
		).toHaveLength(2);
	});
});

describe("encryptRefreshToken & decryptRefreshToken", () => {
	test("successfully encrypts and decrypts a token (round-trip)", () => {
		const originalToken = "my-secret-refresh-token-12345!@#";
		const encrypted = encryptRefreshToken(originalToken, TEST_SECRET);
		expect(encrypted).not.toBe(originalToken);
		expect(encrypted).toContain(".");
		expect(encrypted.split(".").length).toBe(3); // iv.ciphertext.tag

		const decrypted = decryptRefreshToken(encrypted, TEST_SECRET);
		expect(decrypted).toBe(originalToken);
	});

	test("returns null if ciphertext is tampered", () => {
		const originalToken = "refresh-token";
		const encrypted = encryptRefreshToken(originalToken, TEST_SECRET);
		const parts = encrypted.split(".");
		// Tamper with the ciphertext (middle part)
		parts[1] = `${parts[1]}abc`;
		const tampered = parts.join(".");

		const decrypted = decryptRefreshToken(tampered, TEST_SECRET);
		expect(decrypted).toBeNull();
	});

	test("returns null if wrong secret key is used for decryption", () => {
		const originalToken = "refresh-token";
		const encrypted = encryptRefreshToken(originalToken, TEST_SECRET);

		const decrypted = decryptRefreshToken(
			encrypted,
			"wrong-decryption-key-123",
		);
		expect(decrypted).toBeNull();
	});

	test("returns null for malformed encrypted inputs", () => {
		expect(decryptRefreshToken("no-dots-here", TEST_SECRET)).toBeNull();
		expect(decryptRefreshToken("one.dot", TEST_SECRET)).toBeNull();
		expect(
			decryptRefreshToken("too.many.dots.here.abc", TEST_SECRET),
		).toBeNull();
		expect(decryptRefreshToken("", TEST_SECRET)).toBeNull();
	});
});

describe("setJsonPathValue", () => {
	test("sets a value at flat path", () => {
		const obj: any = {};
		setJsonPathValue(obj, "$.sub", "user-123");
		expect(obj.sub).toBe("user-123");
	});

	test("sets a value at nested path", () => {
		const obj: any = {};
		setJsonPathValue(obj, "$.user.profile.id", "profile-456");
		expect(obj.user?.profile?.id).toBe("profile-456");
	});

	test("sets value on existing object paths", () => {
		const obj: any = { user: { name: "Alice" } };
		setJsonPathValue(obj, "$.user.id", "user-789");
		expect(obj.user.name).toBe("Alice");
		expect(obj.user.id).toBe("user-789");
	});

	test("sets value at bracketed JSONPath", () => {
		const obj: any = {};
		setJsonPathValue(obj, "$['https://example.com/roles']", ["admin"]);
		expect(obj["https://example.com/roles"]).toEqual(["admin"]);
	});

	test("rejects __proto__, constructor, and prototype segments", () => {
		const obj: any = {};
		setJsonPathValue(obj, "$.__proto__.polluted", "yes");
		setJsonPathValue(obj, "$.constructor.prototype.polluted", "yes");
		setJsonPathValue(obj, "$['prototype'].polluted", "yes");
		expect(({} as any).polluted).toBeUndefined();
		expect(Object.keys(obj)).toEqual([]);
	});
});

describe("reconstructSessionPayload", () => {
	test("reconstructs standard paths and attaches SESSION_CLAIMS_SYMBOL", () => {
		const payload = reconstructSessionPayload(
			"user-1",
			["admin"],
			["mcp:read", "mcp:write"],
		);
		expect(payload.sub).toBe("user-1");
		expect((payload.realm_access as any)?.roles).toEqual(["admin"]);
		expect(payload.scope).toBe("mcp:read mcp:write");
		expect((payload as any)[SESSION_CLAIMS_SYMBOL]).toEqual({
			sub: "user-1",
			roles: ["admin"],
			scopes: ["mcp:read", "mcp:write"],
		});
	});

	test("reconstructs custom bracketed paths based on config", () => {
		const origSub = process.env.AUTH_SUB_JSONPATH;
		const origRoles = process.env.AUTH_ROLES_JSONPATH;
		const origScope = process.env.AUTH_SCOPE_JSONPATH;

		try {
			process.env.AUTH_SUB_JSONPATH = "$['https://example.com/sub']";
			process.env.AUTH_ROLES_JSONPATH = "$['https://example.com/roles']";
			process.env.AUTH_SCOPE_JSONPATH = "$['https://example.com/scope']";

			const payload = reconstructSessionPayload(
				"user-custom",
				["custom-role"],
				["mcp:read"],
			);
			expect(payload["https://example.com/sub"]).toBe("user-custom");
			expect(payload["https://example.com/roles"]).toEqual(["custom-role"]);
			expect(payload["https://example.com/scope"]).toBe("mcp:read");
			expect(extractUserIdentity(payload, "$['https://example.com/sub']")).toBe(
				"user-custom",
			);
			expect(
				extractUserRoles(payload, "$['https://example.com/roles']"),
			).toEqual(["custom-role"]);
			expect(
				extractUserScopes(payload, "$['https://example.com/scope']"),
			).toEqual(["mcp:read"]);
		} finally {
			if (origSub !== undefined) {
				process.env.AUTH_SUB_JSONPATH = origSub;
			} else {
				delete process.env.AUTH_SUB_JSONPATH;
			}
			if (origRoles !== undefined) {
				process.env.AUTH_ROLES_JSONPATH = origRoles;
			} else {
				delete process.env.AUTH_ROLES_JSONPATH;
			}
			if (origScope !== undefined) {
				process.env.AUTH_SCOPE_JSONPATH = origScope;
			} else {
				delete process.env.AUTH_SCOPE_JSONPATH;
			}
		}
	});
});
