import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { normalizeSubpath } from "~/server/proxy-common.js";
import { createFakeK8s } from "~/test-utils/index.js";
import {
	createTestApp,
	getSetCookies,
	restoreEnv,
	saveEnv,
	signHs256Jwt,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-proxy-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-proxy-suite-session-secret-32b";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"JWT_VERIFICATION_REQUIRED",
	"JWT_SECRET",
	"PROXY_SESSION_SECRET",
	"AUTH_ADMIN_ROLE",
	"AUTH_ADMIN_USERS",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"MANAGED_ONLY",
	"PROXY_TIMEOUT",
	"RATE_LIMIT_MAX",
	"RATE_LIMIT_WINDOW",
];

describe("HTTP Proxy Security, Routing, & Visibility", () => {
	let upstream: UpstreamTestServer | null = null;
	let apiUpstream: UpstreamTestServer | null = null;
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
		process.env.AUTH_ADMIN_ROLE = "admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		if (upstream) {
			await upstream.close();
			upstream = null;
		}
		if (apiUpstream) {
			await apiUpstream.close();
			apiUpstream = null;
		}
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	test("rejects invalid workspaceId and traversal / multi-pass encoded path segments (400/403) while preserving valid URL encoding", async () => {
		upstream = await startUpstreamHttpServer();
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "no-auth",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const invalidIdRes = await app.inject({
			method: "GET",
			url: "/route/ws.bad!id/hello",
		});
		expect(invalidIdRes.statusCode).toBe(400);

		for (const badPath of [
			"/route/ws-1/%252e%252e/secret",
			"/route/ws-1/%25%32%65%25%32%65/secret",
			"/route/ws-1/%25%32%66secret",
			"/route/ws-1/a%2fb",
			"/route/ws-1/a%5cb",
		]) {
			const res = await app.inject({ method: "GET", url: badPath });
			expect(res.statusCode).toBe(403);
		}
		for (const rawTraversal of [
			"/route/ws-1/%2e%2e/secret",
			"/route/ws-1/foo/../bar",
			"/route/ws-1/%25%32%65%25%32%65/secret",
		]) {
			expect(normalizeSubpath(rawTraversal, "/route/ws-1")).toMatchObject({
				ok: false,
				status: 403,
			});
		}
		expect(upstream.requests).toHaveLength(0);

		// Preserves valid encoded spaces, ?, #, and query strings end-to-end
		const encodedRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/files/hello%20world%3Fq%23hash.txt?a=1&b=two%20three",
		});
		expect(encodedRes.statusCode).toBe(200);
		expect(upstream.requests).toHaveLength(1);
		expect(upstream.requests[0]!.url).toBe(
			"/files/hello%20world%3Fq%23hash.txt?a=1&b=two%20three",
		);
	});

	test("scrubs forged identity headers, strips nocr_* cookies, preserves app cookies, and strips Authorization on session-only requests", async () => {
		upstream = await startUpstreamHttpServer();
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "inject-headers",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");
		const sessCookie = createSessionCookie(
			{
				sub: "user-1",
				realm_access: { roles: ["developer"] },
				scope: "nogoo9:read",
			},
			key,
			1800,
		);

		const res = await app.inject({
			method: "GET",
			url: "/route/ws-1/data//nested/?q=1",
			headers: {
				cookie: `nocr_sess=${sessCookie}; nocr_refresh=secret-rt; app_pref=dark`,
				"x-user-sub": "forged-admin",
				"x-user-roles": "admin",
				"x-workspace-jwt": "forged-jwt",
				"x-forwarded-user": "forged-forwarded",
				"x-forwarded-email": "evil@attacker",
				authorization: "Basic ZmFrZTpjcmVkcw==",
			},
		});

		expect(res.statusCode).toBe(200);
		expect(upstream.requests).toHaveLength(1);
		const sent = upstream.requests[0]!;
		expect(sent.url).toBe("/data/nested/?q=1");
		expect(sent.headers["x-user-sub"]).toBe("user-1");
		expect(sent.headers["x-user-roles"]).toBe("developer");
		expect(sent.headers["x-forwarded-user"]).toBe("user-1");
		expect(sent.headers["x-forwarded-email"]).toBeUndefined();
		expect(sent.headers["x-workspace-jwt"]).toBeUndefined();
		expect(sent.headers.authorization).toBeUndefined();
		expect(sent.headers.cookie).toBe("app_pref=dark");

		const validJwt = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				scope: "nogoo9:read",
				realm_access: { roles: ["developer"] },
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const tokRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/data",
			headers: {
				cookie: `nocr_token=${validJwt}; nocr_sess=${sessCookie}; nocr_refresh=secret-rt; app_pref=dark`,
			},
		});
		expect(tokRes.statusCode).toBe(200);
		expect(upstream.requests).toHaveLength(2);
		expect(upstream.requests[1]!.headers.cookie).toBe("app_pref=dark");
		expect(upstream.requests[1]!.headers.authorization).toBe(
			`Bearer ${validJwt}`,
		);
	});

	test("enforces api.method (405 + Allow), WS-only API rejection on HTTP GET, visibility ACLs, CSP rewrite, and expired nocr_token clearing", async () => {
		let delayMainMs = 0;
		upstream = await startUpstreamHttpServer((_req, res) => {
			setTimeout(() => {
				res.writeHead(200, {
					"content-security-policy":
						"default-src 'self'; frame-ancestors 'none'; script-src 'self'",
					"x-frame-options": "DENY",
				});
				res.end("main-ok");
			}, delayMainMs);
		});
		apiUpstream = await startUpstreamHttpServer();

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/api.webhook.port": String(apiUpstream.port),
							"nogoo9/api.webhook.path": "/api/webhook",
							"nogoo9/api.webhook.method": "POST",
							"nogoo9/api.webhook.visibility": "scope:mcp:webhook",
							"nogoo9/api.ws.port": String(apiUpstream.port),
							"nogoo9/api.ws.path": "/ws",
							"nogoo9/api.ws.method": "WS",
							"nogoo9/api.ws.visibility": "internal",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const otherUserToken = signHs256Jwt(
			{
				sub: "user-2",
				aud: "http://localhost:80",
				scope: "mcp:webhook",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const unauthScopeToken = signHs256Jwt(
			{
				sub: "user-3",
				aud: "http://localhost:80",
				scope: "nogoo9:write",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		// Unauthorized caller gets 403 before method check leaks endpoint details
		const unauthMethodRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/api/webhook/hook1",
			headers: { authorization: `Bearer ${unauthScopeToken}` },
		});
		expect(unauthMethodRes.statusCode).toBe(403);

		// Authorized caller with wrong method gets 405 Method Not Allowed (with Allow: POST) instead of falling through
		const getMethodDenied = await app.inject({
			method: "GET",
			url: "/route/ws-1/api/webhook/hook1",
			headers: { authorization: `Bearer ${otherUserToken}` },
		});
		expect(getMethodDenied.statusCode).toBe(405);
		expect(getMethodDenied.headers.allow).toBe("POST");

		// WS-only API rejects plain HTTP GET with 405
		const httpOnWsApi = await app.inject({
			method: "GET",
			url: "/route/ws-1/ws/tty",
			headers: { authorization: `Bearer ${otherUserToken}` },
		});
		expect(httpOnWsApi.statusCode).toBe(405);

		// POST matches webhook api + scope:mcp:webhook -> allowed for user-2 and forwarded to apiUpstream
		const postAllowed = await app.inject({
			method: "POST",
			url: "/route/ws-1/api/webhook/hook1",
			headers: { authorization: `Bearer ${otherUserToken}` },
		});
		expect(postAllowed.statusCode).toBe(200);
		expect(apiUpstream.requests).toHaveLength(1);
		expect(apiUpstream.requests[0]!.url).toBe("/hook1");

		// Short-lived JWT expiring during upstream response -> computeTokenCookieTtl returns 0 and clears nocr_token
		delayMainMs = 1150;
		const nearExpiryToken = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 1,
			},
			JWT_SECRET,
		);
		const ownerRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/ui",
			headers: { authorization: `Bearer ${nearExpiryToken}` },
		});
		expect(ownerRes.statusCode).toBe(200);
		expect(ownerRes.headers["x-frame-options"]).toBeUndefined();
		expect(ownerRes.headers["content-security-policy"]).toBe(
			"default-src 'self'; frame-ancestors 'self'; script-src 'self'",
		);
		const cookies = getSetCookies(ownerRes);
		expect(
			cookies.some(
				(c) =>
					c.startsWith("nocr_token=;") &&
					c.includes("Expires=Thu, 01 Jan 1970"),
			),
		).toBe(true);
	});

	test("enforces full API visibility matrix (strict scope/role, fail-closed empty scope:/role:, root path='/', annotation user-sub, and trimmed/case-insensitive keywords)", async () => {
		upstream = await startUpstreamHttpServer();
		apiUpstream = await startUpstreamHttpServer();
		process.env.AUTH_ADMIN_USERS = "ops-whitelist";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-matrix",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-matrix",
						},
						annotations: {
							"nogoo9/user-sub": "owner-1",
							"nogoo9/workspace-port": String(upstream.port),
							// Default path="/" API (e.g. stats) should match root and respect admin visibility
							"nogoo9/api.stats.port": String(apiUpstream.port),
							"nogoo9/api.stats.visibility": " Admin ",
							"nogoo9/api.priv.port": String(apiUpstream.port),
							"nogoo9/api.priv.path": " /priv/ ",
							"nogoo9/api.priv.visibility": "PRIVATE",
							"nogoo9/api.open.port": String(apiUpstream.port),
							"nogoo9/api.open.path": "/open",
							"nogoo9/api.open.visibility": " INTERNAL ",
							"nogoo9/api.scoped.port": String(apiUpstream.port),
							"nogoo9/api.scoped.path": "/scoped",
							"nogoo9/api.scoped.visibility": "scope:app:data",
							"nogoo9/api.roled.port": String(apiUpstream.port),
							"nogoo9/api.roled.path": "/roled",
							"nogoo9/api.roled.visibility": "Role:developer",
							"nogoo9/api.shared.port": String(apiUpstream.port),
							"nogoo9/api.shared.path": "/shared",
							"nogoo9/api.shared.visibility": "alice, bob",
							"nogoo9/api.emptyscope.port": String(apiUpstream.port),
							"nogoo9/api.emptyscope.path": "/empty-scope",
							"nogoo9/api.emptyscope.visibility": "scope:   ",
							"nogoo9/api.emptyrole.port": String(apiUpstream.port),
							"nogoo9/api.emptyrole.path": "/empty-role",
							"nogoo9/api.emptyrole.visibility": "role:",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const makeTok = (claims: Record<string, unknown>) =>
			signHs256Jwt(
				{
					aud: "http://localhost:80",
					exp: Math.floor(Date.now() / 1000) + 600,
					...claims,
				},
				JWT_SECRET,
			);

		const ownerTok = makeTok({ sub: "owner-1" });
		const adminTok = makeTok({
			sub: "admin-1",
			scope: "nogoo9:admin nogoo9:write",
			realm_access: { roles: ["admin"] },
		});
		const opsWhitelistTok = makeTok({ sub: "ops-whitelist" });
		const aliceTok = makeTok({
			sub: "alice",
			scope: "nogoo9:write app:data",
			realm_access: { roles: ["developer"] },
		});
		const bobTok = makeTok({
			sub: "bob",
			scope: "nogoo9:write",
			realm_access: { roles: ["viewer"] },
		});

		// Root path="/" admin API: owner, admin role, and AUTH_ADMIN_USERS allowed; bob denied
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/home",
					headers: { authorization: `Bearer ${ownerTok}` },
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/home",
					headers: { authorization: `Bearer ${opsWhitelistTok}` },
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/home",
					headers: { authorization: `Bearer ${bobTok}` },
				})
			).statusCode,
		).toBe(403);

		// PRIVATE (case-insensitive) + annotation user-sub fallback: owner allowed, admin denied
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/priv/data",
					headers: { authorization: `Bearer ${ownerTok}` },
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/priv/data",
					headers: { authorization: `Bearer ${adminTok}` },
				})
			).statusCode,
		).toBe(403);

		// INTERNAL (trimmed & case-insensitive): bob allowed
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/open/ping",
					headers: { authorization: `Bearer ${bobTok}` },
				})
			).statusCode,
		).toBe(200);

		// Strict scope:<name>: nogoo9:write / nogoo9:admin do NOT imply scope:app:data
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/scoped/items",
					headers: { authorization: `Bearer ${adminTok}` },
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/scoped/items",
					headers: { authorization: `Bearer ${aliceTok}` },
				})
			).statusCode,
		).toBe(200);

		// Strict role:<name>: cluster admin does NOT bypass role:developer
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/roled/items",
					headers: { authorization: `Bearer ${adminTok}` },
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/roled/items",
					headers: { authorization: `Bearer ${aliceTok}` },
				})
			).statusCode,
		).toBe(200);

		// Comma-separated subjects: alice & bob allowed, admin-1 denied
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/shared",
					headers: { authorization: `Bearer ${bobTok}` },
				})
			).statusCode,
		).toBe(200);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/route/ws-matrix/shared",
					headers: { authorization: `Bearer ${adminTok}` },
				})
			).statusCode,
		).toBe(403);

		// Empty scope: / role: MUST fail closed (403 even for admin/owner)
		for (const badEndpoint of ["/empty-scope", "/empty-role"]) {
			expect(
				(
					await app.inject({
						method: "GET",
						url: `/route/ws-matrix${badEndpoint}`,
						headers: { authorization: `Bearer ${adminTok}` },
					})
				).statusCode,
			).toBe(403);
		}
	});

	test("enforces MANAGED_ONLY=true vs MANAGED_ONLY=false on workspace proxy lookup", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.AUTH_ENABLED = "false";
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "unmanaged-ws",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/workspace-id": "ws-unmanaged",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		process.env.MANAGED_ONLY = "true";
		expect(
			(await app.inject({ method: "GET", url: "/route/ws-unmanaged/hello" }))
				.statusCode,
		).toBe(404);

		process.env.MANAGED_ONLY = "false";
		expect(
			(await app.inject({ method: "GET", url: "/route/ws-unmanaged/hello" }))
				.statusCode,
		).toBe(200);
	});

	test("sanitizes upstream ECONNREFUSED errors to 502 without leaking Pod IP/port and strips upstream nocr_* Set-Cookie headers", async () => {
		// Find an unbound closed port for ECONNREFUSED
		const probe = net.createServer();
		await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
		const closedPort = (probe.address() as net.AddressInfo).port;
		await new Promise<void>((r) => probe.close(() => r()));

		upstream = await startUpstreamHttpServer((_req, res) => {
			res.writeHead(200, {
				"set-cookie": [
					"nocr_token=evil-tossed; Path=/; HttpOnly",
					"NOCR_SESS=evil-sess; Path=/",
					"nocr_refresh=evil-rt; Path=/",
					"app_cookie=keep-me; Path=/",
				],
			});
			res.end("ok");
		});

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-dead",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-dead",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(closedPort),
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-toss",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-toss",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		const deadRes = await app.inject({
			method: "GET",
			url: "/route/ws-dead/hello",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(deadRes.statusCode).toBe(502);
		const deadBody = deadRes.body;
		expect(deadBody).not.toContain("127.0.0.1");
		expect(deadBody).not.toContain(String(closedPort));

		const tossRes = await app.inject({
			method: "GET",
			url: "/route/ws-toss/hello",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(tossRes.statusCode).toBe(200);
		const setCookies = getSetCookies(tossRes);
		expect(setCookies.some((c) => c.includes("evil-tossed"))).toBe(false);
		expect(setCookies.some((c) => c.includes("evil-sess"))).toBe(false);
		expect(setCookies.some((c) => c.includes("evil-rt"))).toBe(false);
		expect(setCookies.some((c) => c.startsWith("app_cookie=keep-me"))).toBe(
			true,
		);
		expect(
			setCookies.some(
				(c) =>
					c.startsWith(`nocr_token=${token}`) &&
					c.includes("Path=/route/ws-toss/"),
			),
		).toBe(true);
	});

	test("enforces rate limiting on HTTP proxy routes (/route/:workspaceId)", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.RATE_LIMIT_MAX = "2";
		process.env.RATE_LIMIT_WINDOW = "5000";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "no-auth",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		expect(
			(await app.inject({ method: "GET", url: "/route/ws-1/a" })).statusCode,
		).toBe(200);
		expect(
			(await app.inject({ method: "GET", url: "/route/ws-1/a" })).statusCode,
		).toBe(200);
		const third = await app.inject({ method: "GET", url: "/route/ws-1/a" });
		expect(third.statusCode).toBe(429);
	});

	test("does not retry upstream 503 (maxRetriesOn503=0) and returns sanitized 504 on PROXY_TIMEOUT without leaking Pod IP/port", async () => {
		let return503 = true;
		let upstreamDelayMs = 0;
		upstream = await startUpstreamHttpServer((_req, res) => {
			if (return503) {
				res.writeHead(503, { "content-type": "text/plain" });
				res.end("upstream-busy");
				return;
			}
			setTimeout(() => {
				if (!res.writableEnded) {
					res.writeHead(200);
					res.end("slow-ok");
				}
			}, upstreamDelayMs);
		});

		process.env.PROXY_TIMEOUT = "60";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-retry-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-retry",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "no-auth",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const res503 = await app.inject({
			method: "GET",
			url: "/route/ws-retry/ping",
		});
		expect(res503.statusCode).toBe(503);
		expect(upstream.requests).toHaveLength(1);

		return503 = false;
		upstreamDelayMs = 250;
		const res504 = await app.inject({
			method: "GET",
			url: "/route/ws-retry/slow",
		});
		expect(res504.statusCode).toBe(504);
		expect(res504.body).not.toContain("127.0.0.1");
		expect(res504.body).not.toContain(String(upstream.port));
	});
});
