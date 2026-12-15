import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	encryptRefreshToken,
	resolveSessionSecret,
} from "~/k8s/index.js";
import {
	createMockK8sContext,
	createTestApp,
	getSetCookies,
	signHs256Jwt,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-auth-suite-hs256-secret-32chars!";
const SESS_SECRET = "test-auth-suite-session-secret-32b";

describe("Server Auth Middleware & Hooks", () => {
	let upstream: UpstreamTestServer | null = null;
	let app: any = null;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.AUTH_COOKIE_SECURE;
		delete process.env.OAUTH_SERVER_TOKEN_URL;
		delete process.env.OAUTH_TOKEN_URL;
		delete process.env.OAUTH_SERVER_DISCOVERY_URL;
		delete process.env.AUTH_SUB_JSONPATH;
		delete process.env.AUTH_ROLES_JSONPATH;
		delete process.env.AUTH_SCOPE_JSONPATH;
		delete process.env.TRUST_PROXY;
	});

	afterEach(async () => {
		globalThis.fetch = originalFetch;
		if (app) {
			await app.close();
			app = null;
		}
		if (upstream) {
			await upstream.close();
			upstream = null;
		}
		_resetSessionKeyForTesting();
		delete process.env.AUTH_ENABLED;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.JWT_SECRET;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.AUTH_COOKIE_SECURE;
		delete process.env.OAUTH_SERVER_TOKEN_URL;
		delete process.env.OAUTH_TOKEN_URL;
		delete process.env.OAUTH_SERVER_DISCOVERY_URL;
		delete process.env.AUTH_SUB_JSONPATH;
		delete process.env.AUTH_ROLES_JSONPATH;
		delete process.env.AUTH_SCOPE_JSONPATH;
		delete process.env.TRUST_PROXY;
	});

	test("AUTH_COOKIE_SECURE controls Secure attribute on nocr_sess cookie", async () => {
		const k8sCtx = createMockK8sContext();
		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: ["http://localhost:80", "https://localhost:80"],
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		process.env.AUTH_COOKIE_SECURE = "true";
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });
		const resTrue = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(resTrue.statusCode).toBe(200);
		expect(getSetCookies(resTrue).join("; ")).toContain("; Secure");
		await app.close();

		process.env.AUTH_COOKIE_SECURE = "auto";
		process.env.TRUST_PROXY = "true";
		app = await createTestApp(k8sCtx, {
			sessionSecret: SESS_SECRET,
			trustProxy: true,
		});
		const resAutoHttps = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				authorization: `Bearer ${token}`,
				"x-forwarded-proto": "https",
			},
		});
		expect(getSetCookies(resAutoHttps).join("; ")).toContain("; Secure");

		const resAutoHttp = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				authorization: `Bearer ${token}`,
				"x-forwarded-proto": "http",
			},
		});
		expect(getSetCookies(resAutoHttp).join("; ")).not.toContain("; Secure");
	});

	test("OAUTH_SERVER_TOKEN_URL takes precedence over OAUTH_TOKEN_URL during refresh and preserves cookies", async () => {
		process.env.OAUTH_TOKEN_URL = "http://browser-idp.invalid/token";
		process.env.OAUTH_SERVER_TOKEN_URL = "http://internal-idp.local/token";

		const refreshedJwt = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				scope: "nogoo9:read",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		let calledUrl = "";
		globalThis.fetch = mock(async (url: string | URL) => {
			calledUrl = String(url);
			return new Response(
				JSON.stringify({
					access_token: refreshedJwt,
					refresh_token: "rotated-refresh",
					refresh_expires_in: 3600,
				}),
				{ status: 200 },
			);
		}) as any;

		const k8sCtx = createMockK8sContext();
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");
		const encRefresh = encryptRefreshToken("initial-refresh", key);

		const res = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				cookie: `nocr_refresh=${encRefresh}`,
			},
		});

		expect(res.statusCode).toBe(200);
		expect(calledUrl).toBe("http://internal-idp.local/token");
		expect(res.headers["x-refreshed-token"]).toBe(refreshedJwt);

		const cookies = getSetCookies(res);
		expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("nocr_refresh="))).toBe(true);
	});

	test("auth-require-token triggers server-side nocr_refresh, resets sessionAuthenticated, and sets x-refreshed-token", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.OAUTH_SERVER_TOKEN_URL = "http://internal-idp.local/token";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";

		const refreshedJwt = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				scope: "nogoo9:read",
				realm_access: { roles: ["viewer"] },
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const origFetch = originalFetch;
		globalThis.fetch = mock(async (url: string | URL, init?: any) => {
			if (String(url).startsWith("http://internal-idp.local")) {
				return new Response(
					JSON.stringify({
						access_token: refreshedJwt,
						refresh_token: "rotated-refresh-2",
					}),
					{ status: 200 },
				);
			}
			return origFetch(url, init);
		}) as any;

		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-user1-pod",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": "user-1",
							},
							annotations: {
								"nogoo9/workspace-port": String(upstream!.port),
								"nogoo9/auth-require-token": "true",
								"nogoo9/workspace-auth-mode": "token-api",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});

		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");
		const sessCookie = createSessionCookie(
			{ sub: "user-1", scope: "nogoo9:read" },
			key,
			1800,
		);
		const encRefresh = encryptRefreshToken("refresh-for-req-token", key);

		const res = await app.inject({
			method: "GET",
			url: "/route/ws-1/_auth/token",
			headers: {
				cookie: `nocr_sess=${sessCookie}; nocr_refresh=${encRefresh}`,
			},
		});

		expect(res.statusCode).toBe(200);
		expect(res.headers["x-refreshed-token"]).toBe(refreshedJwt);
		const body = res.json();
		expect(body.token).toBe(refreshedJwt);

		const cookies = getSetCookies(res);
		expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("nocr_refresh="))).toBe(true);
	});

	test("InvalidUserIdentityError returns 403 across /mcp, /permissions, /auth/set-refresh, and /route/* without clearing nocr_refresh", async () => {
		upstream = await startUpstreamHttpServer();
		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-bad-sub",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": "safe-owner",
							},
							annotations: {
								"nogoo9/workspace-port": String(upstream!.port),
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const badToken = signHs256Jwt(
			{
				sub: "alice@corp.com",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		for (const reqSpec of [
			{ method: "GET" as const, url: "/permissions" },
			{
				method: "POST" as const,
				url: "/mcp",
				payload: { jsonrpc: "2.0", method: "initialize", id: 1 },
			},
			{
				method: "POST" as const,
				url: "/auth/set-refresh",
				payload: { refresh_token: "rt" },
			},
			{ method: "GET" as const, url: "/route/ws-1/hello" },
		]) {
			const res = await app.inject({
				method: reqSpec.method,
				url: reqSpec.url,
				headers: {
					authorization: `Bearer ${badToken}`,
					cookie: "nocr_refresh=keep-this-cookie",
				},
				payload: reqSpec.payload,
			});
			expect(res.statusCode).toBe(403);
			const cookies = getSetCookies(res);
			expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(false);
			expect(cookies.some((c) => c.startsWith("nocr_refresh=;"))).toBe(false);
		}
	});

	test("AUTH_ADMIN_USERS grants admin access in requireMcpAuth and requireRouteAuth", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "nogoo9-admin";
		process.env.AUTH_ADMIN_USERS = "whitelisted-ops";

		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-other",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": "other-owner",
							},
							annotations: {
								"nogoo9/workspace-port": String(upstream!.port),
								"nogoo9/api.stats.port": String(upstream!.port),
								"nogoo9/api.stats.path": "/stats",
								"nogoo9/api.stats.visibility": "admin",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const opsToken = signHs256Jwt(
			{
				sub: "whitelisted-ops",
				aud: "http://localhost:80",
				scope: "openid",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		const permRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { authorization: `Bearer ${opsToken}` },
		});
		expect(permRes.statusCode).toBe(200);

		const privateRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/status",
			headers: { authorization: `Bearer ${opsToken}` },
		});
		expect(privateRes.statusCode).toBe(403);

		const routeRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/stats",
			headers: { authorization: `Bearer ${opsToken}` },
		});
		expect(routeRes.statusCode).toBe(200);
	});

	test("legacy nocr_sess without scopes is rejected and falls back cleanly to 401 when no nocr_refresh exists", async () => {
		const k8sCtx = createMockK8sContext();
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const legacyPayload = Buffer.from(
			JSON.stringify({
				sub: "user-1",
				roles: ["viewer"],
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 600,
			}),
		).toString("base64url");
		const { createHmac } = await import("node:crypto");
		const sig = createHmac("sha256", SESS_SECRET)
			.update(legacyPayload)
			.digest("base64url");
		const legacyCookie = `${legacyPayload}.${sig}`;

		const res = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { cookie: `nocr_sess=${legacyCookie}` },
		});
		expect(res.statusCode).toBe(401);
	});
});
