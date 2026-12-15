import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	InvalidUserIdentityError,
	SESSION_CLAIMS_SYMBOL,
} from "~/auth/index.js";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	decryptRefreshToken,
	encryptRefreshToken,
	extractSessionCookieUserSub,
	getActiveSiblingPodIps,
	getSessionKeySource,
	reconstructSessionPayload,
	resolveSessionSecret,
	resolveSessionSecretFromEnvOrStore,
	resolveSessionSecretWithPeers,
	type SessionPayload,
	setJsonPathValue,
	verifySessionCookie,
} from "./session.js";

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

	test("resolveSessionSecretFromEnvOrStore resolves k8s Secret and sets source to secret", async () => {
		const coreApiMock = {
			readNamespacedSecret: async () => ({
				data: {
					key: Buffer.from("k8s-secret-key").toString("base64"),
				},
			}),
		} as any;

		const key = await resolveSessionSecretFromEnvOrStore(coreApiMock, "nogoo9");
		expect(key).toBe("k8s-secret-key");
		expect(getSessionKeySource()).toBe("secret");
	});

	describe("peer discovery logic", () => {
		let mockFetch: any = null;
		const originalFetch = globalThis.fetch;

		beforeEach(() => {
			_resetSessionKeyForTesting();
			mockFetch = null;
			globalThis.fetch = (async (
				input: RequestInfo | URL,
				init?: RequestInit,
			) => {
				if (mockFetch) {
					return mockFetch(input, init);
				}
				return originalFetch(input, init);
			}) as any;
		});

		afterEach(() => {
			_resetSessionKeyForTesting();
			delete process.env.PROXY_SESSION_SECRET;
			delete process.env.JWT_SECRET;
			delete process.env.HOSTNAME;
			globalThis.fetch = originalFetch;
		});

		test("peer discovery: leader generates key immediately", async () => {
			process.env.HOSTNAME = "pod-1";
			const coreApiMock = {
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "pod-1",
								creationTimestamp: "2026-06-12T12:00:00Z",
							},
							status: { phase: "Running", podIP: "10.0.0.1" },
						},
						{
							metadata: {
								name: "pod-2",
								creationTimestamp: "2026-06-12T12:00:05Z",
							},
							status: { phase: "Running", podIP: "10.0.0.2" },
						},
					],
				}),
			} as any;

			let fetchCalled = false;
			mockFetch = async () => {
				fetchCalled = true;
				return new Response(JSON.stringify({ key: "peer-key" }));
			};

			const key = await resolveSessionSecret(coreApiMock, "default");
			expect(key).toBeTruthy();
			expect(key).not.toBe("peer-key");
			expect(fetchCalled).toBe(false);
		});

		test("peer discovery: follower adopts key from leader immediately", async () => {
			process.env.HOSTNAME = "pod-2";
			const coreApiMock = {
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "pod-1",
								creationTimestamp: "2026-06-12T12:00:00Z",
							},
							status: { phase: "Running", podIP: "10.0.0.1" },
						},
						{
							metadata: {
								name: "pod-2",
								creationTimestamp: "2026-06-12T12:00:05Z",
							},
							status: { phase: "Running", podIP: "10.0.0.2" },
						},
					],
				}),
			} as any;

			mockFetch = async (url: string) => {
				if (url.includes("10.0.0.1")) {
					return new Response(JSON.stringify({ key: "leader-key" }));
				}
				return new Response(null, { status: 404 });
			};

			const key = await resolveSessionSecret(coreApiMock, "default");
			expect(key).toBe("leader-key");
		});

		test("peer discovery: follower retries and then adopts key when leader becomes ready", async () => {
			process.env.HOSTNAME = "pod-2";
			let listCount = 0;
			const coreApiMock = {
				listNamespacedPod: async () => {
					listCount++;
					if (listCount === 1) {
						// First call: leader has no IP yet
						return {
							items: [
								{
									metadata: {
										name: "pod-1",
										creationTimestamp: "2026-06-12T12:00:00Z",
									},
									status: { phase: "Pending" },
								},
								{
									metadata: {
										name: "pod-2",
										creationTimestamp: "2026-06-12T12:00:05Z",
									},
									status: { phase: "Running", podIP: "10.0.0.2" },
								},
							],
						};
					} else {
						// Second call: leader is running and has IP
						return {
							items: [
								{
									metadata: {
										name: "pod-1",
										creationTimestamp: "2026-06-12T12:00:00Z",
									},
									status: { phase: "Running", podIP: "10.0.0.1" },
								},
								{
									metadata: {
										name: "pod-2",
										creationTimestamp: "2026-06-12T12:00:05Z",
									},
									status: { phase: "Running", podIP: "10.0.0.2" },
								},
							],
						};
					}
				},
			} as any;

			mockFetch = async (url: string) => {
				if (url.includes("10.0.0.1")) {
					return new Response(JSON.stringify({ key: "leader-key" }));
				}
				throw new Error("Connection refused");
			};

			const key = await resolveSessionSecret(coreApiMock, "default");
			expect(key).toBe("leader-key");
			expect(listCount).toBeGreaterThan(1);
		});

		test("peer discovery: follower falls back to random key if leader fails to respond", async () => {
			process.env.HOSTNAME = "pod-2";
			const coreApiMock = {
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "pod-1",
								creationTimestamp: "2026-06-12T12:00:00Z",
							},
							status: { phase: "Running", podIP: "10.0.0.1" },
						},
						{
							metadata: {
								name: "pod-2",
								creationTimestamp: "2026-06-12T12:00:05Z",
							},
							status: { phase: "Running", podIP: "10.0.0.2" },
						},
					],
				}),
			} as any;

			mockFetch = async () => {
				throw new Error("Timeout / Network error");
			};

			const key = await resolveSessionSecret(coreApiMock, "nogoo9");
			expect(key).toBeTruthy();
			expect(key.length).toBe(64);
			expect(getSessionKeySource()).toBe("memory");
		});

		test("peer discovery excludes workspace pods and invokes onKeyReady on both leader and follower", async () => {
			process.env.HOSTNAME = "pod-2";
			const coreApiMock = {
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "ws-oldest",
								creationTimestamp: "2026-06-12T11:00:00Z",
								labels: { "nogoo9/type": "workspace" },
							},
							status: { phase: "Running", podIP: "10.0.0.99" },
						},
						{
							metadata: {
								name: "spawner-ws",
								creationTimestamp: "2026-06-12T11:05:00Z",
								labels: { "nogoo9/managed-by": "nogoo9-spawner" },
							},
							status: { phase: "Running", podIP: "10.0.0.98" },
						},
						{
							metadata: {
								name: "pod-1",
								creationTimestamp: "2026-06-12T12:00:00Z",
							},
							status: { phase: "Running", podIP: "10.0.0.1" },
						},
						{
							metadata: {
								name: "pod-2",
								creationTimestamp: "2026-06-12T12:00:05Z",
							},
							status: { phase: "Running", podIP: "10.0.0.2" },
						},
					],
				}),
			} as any;

			const requestedUrls: string[] = [];
			mockFetch = async (url: string) => {
				requestedUrls.push(url);
				if (url.includes("10.0.0.1")) {
					return new Response(JSON.stringify({ key: "adopted-key" }));
				}
				return new Response(null, { status: 404 });
			};

			let followerReadyCount = 0;
			const followerKey = await resolveSessionSecretWithPeers(
				coreApiMock,
				"nogoo9",
				3001,
				async () => {
					followerReadyCount++;
				},
			);
			expect(followerKey).toBe("adopted-key");
			expect(followerReadyCount).toBe(1);
			expect(requestedUrls).toEqual([
				"http://10.0.0.1:3001/internal/session-key",
			]);
			expect(getSessionKeySource()).toBe("peer");

			// Now test leader path invokes onKeyReady too
			_resetSessionKeyForTesting();
			process.env.HOSTNAME = "pod-1";
			let leaderReadyCount = 0;
			const leaderKey = await resolveSessionSecretWithPeers(
				coreApiMock,
				"nogoo9",
				3001,
				async () => {
					leaderReadyCount++;
				},
			);
			expect(leaderKey.length).toBe(64);
			expect(leaderReadyCount).toBe(1);
			expect(getSessionKeySource()).toBe("memory");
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

	test("caches IPs for 15s, excludes workspace pods, and refreshes missed candidate after 2s cooldown", async () => {
		let fakeNow = 1_000_000;
		nowSpy = spyOn(Date, "now").mockImplementation(() => fakeNow);

		let listCalls = 0;
		const coreApiMock = {
			listNamespacedPod: async () => {
				listCalls++;
				if (listCalls === 1) {
					return {
						items: [
							{
								metadata: { name: "ctrl-1", labels: { app: "nogoo9-mcp" } },
								status: {
									phase: "Running",
									podIP: "10.0.0.10",
									podIPs: [{ ip: "10.0.0.10" }, { ip: "10.0.0.11" }],
								},
							},
							{
								metadata: {
									name: "ws-1",
									labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
								},
								status: { phase: "Running", podIP: "10.0.0.99" },
							},
						],
					};
				}
				return {
					items: [
						{
							metadata: { name: "ctrl-1", labels: { app: "nogoo9-mcp" } },
							status: { phase: "Running", podIP: "10.0.0.10" },
						},
						{
							metadata: { name: "ctrl-2", labels: { app: "nogoo9-mcp" } },
							status: { phase: "Running", podIP: "10.0.0.12" },
						},
					],
				};
			},
		} as any;

		const ips1 = await getActiveSiblingPodIps(coreApiMock, "nogoo9", {
			candidateIp: "::ffff:10.0.0.10",
		});
		expect(ips1.has("10.0.0.10")).toBe(true);
		expect(ips1.has("10.0.0.11")).toBe(true);
		expect(ips1.has("10.0.0.99")).toBe(false);
		expect(listCalls).toBe(1);

		// Within 15s and candidate known -> cache hit
		fakeNow += 1_000;
		const ips2 = await getActiveSiblingPodIps(coreApiMock, "nogoo9", {
			candidateIp: "10.0.0.10",
		});
		expect(ips2.has("10.0.0.10")).toBe(true);
		expect(listCalls).toBe(1);

		// Unknown candidate after 2s cooldown -> refreshes
		fakeNow += 5_000;
		const ips3 = await getActiveSiblingPodIps(coreApiMock, "nogoo9", {
			candidateIp: "10.0.0.12",
		});
		expect(ips3.has("10.0.0.12")).toBe(true);
		expect(listCalls).toBe(2);

		// Another unknown candidate within 2s cooldown -> still cached
		fakeNow += 500;
		await getActiveSiblingPodIps(coreApiMock, "nogoo9", {
			candidateIp: "10.0.0.13",
		});
		expect(listCalls).toBe(2);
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
