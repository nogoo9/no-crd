import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { computeRefreshCookieTtl, resolveCookieSecure } from "~/auth/index.js";
import {
	_resetJwksCacheForTesting,
	_resetSessionKeyForTesting,
	createSessionCookie,
	encryptRefreshToken,
	resolveSessionSecret,
	verifySessionCookie,
} from "~/k8s/index.js";
import {
	createFakeK8s,
	createFakeOidc,
	type FakeOidc,
	signHs256Jwt,
} from "~/test-utils/index.js";
import {
	_resetRefreshCachesForTesting,
	_testInflightRefreshes,
} from "./auth.js";
import { getRequestHostAndProto } from "./helpers.js";
import { buildSanitizedUpstreamHeaders } from "./proxy-common.js";
import {
	createTestApp,
	getSetCookies,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-auth-suite-hs256-secret-32chars!";
const SESS_SECRET = "test-auth-suite-session-secret-32b";

describe("Server Auth Middleware, Singleflight, Cookies, & Headers", () => {
	let upstream: UpstreamTestServer | null = null;
	let app: any = null;
	let oidc: FakeOidc | null = null;
	let unusedOidc: FakeOidc | null = null;

	const envKeys = [
		"AUTH_ENABLED",
		"JWT_VERIFICATION_REQUIRED",
		"JWT_SECRET",
		"JWKS_URI",
		"JWT_AUDIENCE",
		"AUTH_ISSUER",
		"PROXY_SESSION_SECRET",
		"PROXY_SESSION_TTL",
		"AUTH_ADMIN_ROLE",
		"AUTH_REQUIRED_READ_ROLE",
		"AUTH_REQUIRED_WRITE_ROLE",
		"AUTH_REQUIRED_READ_SCOPE",
		"AUTH_REQUIRED_WRITE_SCOPE",
		"AUTH_REQUIRED_ADMIN_SCOPE",
		"AUTH_ADMIN_USERS",
		"AUTH_COOKIE_SECURE",
		"AUTH_INJECT_WORKSPACE_JWT",
		"OAUTH_SERVER_TOKEN_URL",
		"OAUTH_TOKEN_URL",
		"OAUTH_SERVER_DISCOVERY_URL",
		"AUTH_SUB_JSONPATH",
		"AUTH_ROLES_JSONPATH",
		"AUTH_SCOPE_JSONPATH",
		"TRUST_PROXY",
		"BASE_URL",
	];
	let savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		savedEnv = {};
		for (const k of envKeys) {
			savedEnv[k] = process.env[k];
			delete process.env[k];
		}
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();

		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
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
		if (oidc) {
			await oidc.close();
			oidc = null;
		}
		if (unusedOidc) {
			await unusedOidc.close();
			unusedOidc = null;
		}
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();
		for (const k of envKeys) {
			if (savedEnv[k] !== undefined) {
				process.env[k] = savedEnv[k];
			} else {
				delete process.env[k];
			}
		}
	});

	test("AUTH_COOKIE_SECURE controls Secure attribute on nocr_sess cookie", async () => {
		const fake = createFakeK8s();
		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: ["http://localhost:80", "https://localhost:80"],
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		process.env.AUTH_COOKIE_SECURE = "true";
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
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
		app = await createTestApp(fake.context, {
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

	test("OAUTH_SERVER_TOKEN_URL takes precedence over OAUTH_TOKEN_URL during refresh via FakeOidc and preserves cookies", async () => {
		oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
		});
		unusedOidc = await createFakeOidc();

		delete process.env.JWT_SECRET;
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_TOKEN_URL = unusedOidc.tokenUrl;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;

		const issued = await oidc.issueSession(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				scope: "nogoo9:read",
			},
			{ refreshExpiresIn: 3600 },
		);

		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");
		const encRefresh = encryptRefreshToken(issued.refreshToken, key);

		const res = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				cookie: `nocr_refresh=${encRefresh}`,
			},
		});

		expect(res.statusCode).toBe(200);
		expect(
			unusedOidc.requests.filter((r) => r.pathname === "/token"),
		).toHaveLength(0);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			1,
		);
		expect(res.headers["x-refreshed-token"]).toBeTruthy();

		const cookies = getSetCookies(res);
		expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("nocr_refresh="))).toBe(true);
	});

	test("auth-require-token triggers server-side nocr_refresh, resets sessionAuthenticated, sets x-refreshed-token, and updates nocr_token", async () => {
		upstream = await startUpstreamHttpServer();
		oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
		});
		delete process.env.JWT_SECRET;
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";

		const issued = await oidc.issueSession({
			sub: "user-1",
			aud: "http://localhost:80",
			scope: "nogoo9:read",
			realm_access: { roles: ["viewer"] },
		});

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
							"nogoo9/auth-require-token": "true",
							"nogoo9/workspace-auth-mode": "token-api",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});

		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");
		const sessCookie = createSessionCookie(
			{ sub: "user-1", scope: "nogoo9:read" },
			key,
			1800,
		);
		const encRefresh = encryptRefreshToken(issued.refreshToken, key);

		const res = await app.inject({
			method: "GET",
			url: "/route/ws-1/_auth/token",
			headers: {
				cookie: `nocr_sess=${sessCookie}; nocr_refresh=${encRefresh}`,
			},
		});

		expect(res.statusCode).toBe(200);
		const refreshedToken = res.headers["x-refreshed-token"] as string;
		expect(refreshedToken).toBeTruthy();
		expect(res.json().token).toBe(refreshedToken);

		const cookies = getSetCookies(res);
		expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(true);
		expect(cookies.some((c) => c.startsWith("nocr_refresh="))).toBe(true);
		expect(
			cookies.some(
				(c) =>
					c.startsWith(`nocr_token=${refreshedToken}`) &&
					c.includes("Path=/route/ws-1/"),
			),
		).toBe(true);
	});

	test("InvalidUserIdentityError returns 403 across /mcp, /permissions, /auth/set-refresh, and /route/* without clearing nocr_refresh", async () => {
		upstream = await startUpstreamHttpServer();
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-bad-sub",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "safe-owner",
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

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-other",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "other-owner",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/api.stats.port": String(upstream.port),
							"nogoo9/api.stats.path": "/stats",
							"nogoo9/api.stats.visibility": "admin",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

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
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const legacyPayload = Buffer.from(
			JSON.stringify({
				sub: "user-1",
				roles: ["viewer"],
				iat: Math.floor(Date.now() / 1000),
				exp: Math.floor(Date.now() / 1000) + 600,
			}),
		).toString("base64url");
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

	test("C1: enforces default header injection, AUTH_INJECT_WORKSPACE_JWT gate, no-auth exemption (even with failed rawToken), Authorization scrubbing, and cookie array flattening", async () => {
		upstream = await startUpstreamHttpServer();
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-auth",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-auth",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-public",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-public",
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

		const validJwt = signHs256Jwt(
			{
				sub: "user-1",
				email: "u1@example.com",
				realm_access: { roles: ["viewer"] },
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		// 1. Default AUTH_ENABLED=true injects identity headers + x-workspace-jwt + authorization
		const authRes = await app.inject({
			method: "GET",
			url: "/route/ws-auth/hello",
			headers: {
				authorization: `Bearer ${validJwt}`,
				cookie: "app_pref=1; nocr_refresh=secret",
			},
		});
		expect(authRes.statusCode).toBe(200);
		expect(upstream.requests[0]!.headers["x-user-sub"]).toBe("user-1");
		expect(upstream.requests[0]!.headers["x-forwarded-user"]).toBe("user-1");
		expect(upstream.requests[0]!.headers["x-user-roles"]).toBe("viewer");
		expect(upstream.requests[0]!.headers["x-forwarded-email"]).toBe(
			"u1@example.com",
		);
		expect(upstream.requests[0]!.headers["x-workspace-jwt"]).toBe(validJwt);
		expect(upstream.requests[0]!.headers.authorization).toBe(
			`Bearer ${validJwt}`,
		);
		expect(upstream.requests[0]!.headers.cookie).toBe("app_pref=1");

		// 2. AUTH_INJECT_WORKSPACE_JWT=false omits x-workspace-jwt while keeping identity headers
		process.env.AUTH_INJECT_WORKSPACE_JWT = "false";
		await app.inject({
			method: "GET",
			url: "/route/ws-auth/hello",
			headers: { authorization: `Bearer ${validJwt}` },
		});
		expect(upstream.requests[1]!.headers["x-workspace-jwt"]).toBeUndefined();
		expect(upstream.requests[1]!.headers["x-user-sub"]).toBe("user-1");
		delete process.env.AUTH_INJECT_WORKSPACE_JWT;

		// 3. no-auth workspace NEVER receives identity/credential headers (even with valid or InvalidUserIdentityError token)
		const badIdJwt = signHs256Jwt(
			{
				sub: "bad@email.com",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		for (const tok of [validJwt, badIdJwt]) {
			const noAuthRes = await app.inject({
				method: "GET",
				url: "/route/ws-public/open",
				headers: {
					authorization: `Bearer ${tok}`,
					"x-user-sub": "spoofed",
					"x-workspace-jwt": "spoofed",
					cookie: "app_pref=2; nocr_sess=secret",
				},
			});
			expect(noAuthRes.statusCode).toBe(200);
			const sent = upstream.requests[upstream.requests.length - 1]!.headers;
			expect(sent["x-user-sub"]).toBeUndefined();
			expect(sent["x-forwarded-user"]).toBeUndefined();
			expect(sent["x-user-roles"]).toBeUndefined();
			expect(sent["x-forwarded-email"]).toBeUndefined();
			expect(sent["x-workspace-jwt"]).toBeUndefined();
			expect(sent.authorization).toBeUndefined();
			expect(sent.cookie).toBe("app_pref=2");
		}

		// 4. Direct unit checks on buildSanitizedUpstreamHeaders: mixed-case Authorization & string[] Cookie flattening
		const scrubbed = buildSanitizedUpstreamHeaders({
			incomingHeaders: {
				Authorization: "Basic ZmFrZTpwYXNz",
				Cookie: ["app_pref=1", "nocr_sess=s1; nocr_refresh=r1; other=2"],
			},
			annotations: { "nogoo9/workspace-auth-mode": "inject-headers" },
			jwtPayload: { sub: "user-1" },
			rawToken: "jwt-123",
		});
		expect(scrubbed.Authorization).toBeUndefined();
		expect(scrubbed.authorization).toBe("Bearer jwt-123");
		expect(scrubbed.cookie).toBe("app_pref=1; other=2");
	});

	test("C2: singleflight coalesces concurrent refreshes, 5s grace cache avoids invalid_grant, per-caller audience is validated, and transient 503 vs definitive invalid_grant handled cleanly", async () => {
		oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
		});
		delete process.env.JWT_SECRET;
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;

		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");

		// 1. Concurrent singleflight + 5s grace cache
		const s1 = await oidc.issueSession({
			sub: "user-1",
			aud: "http://app-a.local",
		});
		const encR1 = encryptRefreshToken(s1.refreshToken, key);

		const [c1, c2, c3] = await Promise.all([
			app.inject({
				method: "GET",
				url: "/permissions",
				headers: { host: "app-a.local", cookie: `nocr_refresh=${encR1}` },
			}),
			app.inject({
				method: "GET",
				url: "/permissions",
				headers: { host: "app-a.local", cookie: `nocr_refresh=${encR1}` },
			}),
			// Caller with wrong Host fails per-caller audience check without poisoning s1 or clearing nocr_refresh
			app.inject({
				method: "GET",
				url: "/permissions",
				headers: { host: "app-b.local", cookie: `nocr_refresh=${encR1}` },
			}),
		]);

		expect(c1.statusCode).toBe(200);
		expect(c2.statusCode).toBe(200);
		expect(c3.statusCode).toBe(401);
		expect(getSetCookies(c3).some((c) => c.startsWith("nocr_refresh=;"))).toBe(
			false,
		);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			1,
		);
		expect(_testInflightRefreshes.size).toBe(0);

		// Delayed sequential request still carrying old encR1 hits 5s grace cache instead of hitting IdP invalid_grant
		const graceRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { host: "app-a.local", cookie: `nocr_refresh=${encR1}` },
		});
		expect(graceRes.statusCode).toBe(200);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			1,
		);

		// 2. Transient 503 preserves nocr_refresh; definitive invalid_grant clears nocr_refresh
		_resetRefreshCachesForTesting();
		const s2 = await oidc.issueSession({
			sub: "user-2",
			aud: "http://app-a.local",
		});
		const encR2 = encryptRefreshToken(s2.refreshToken, key);
		const sess2 = createSessionCookie({ sub: "user-2" }, key, 1800);
		const expiredTok = await oidc.signJwt(
			{ sub: "user-2", aud: "http://app-a.local" },
			{ expiresInSeconds: -30 },
		);

		oidc.injectFault("token", {
			status: 503,
			body: { error: "temp_down" },
			times: 1,
		});
		const transientRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				host: "app-a.local",
				cookie: `nocr_token=${expiredTok}; nocr_sess=${sess2}; nocr_refresh=${encR2}`,
			},
		});
		expect(transientRes.statusCode).toBe(200);
		expect(
			getSetCookies(transientRes).some((c) => c.startsWith("nocr_refresh=;")),
		).toBe(false);
		expect(
			getSetCookies(transientRes).some((c) => c.startsWith("nocr_token=;")),
		).toBe(true);

		// Network error also preserves nocr_refresh
		oidc.injectFault("token", { networkError: true });
		const netErrRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				host: "app-a.local",
				cookie: `nocr_refresh=${encR2}`,
			},
		});
		oidc.clearFaults();
		expect(netErrRes.statusCode).toBe(401);
		expect(
			getSetCookies(netErrRes).some((c) => c.startsWith("nocr_refresh=;")),
		).toBe(false);

		// Definitive invalid_grant clears nocr_refresh (Max-Age=0)
		oidc.revokeToken(s2.refreshToken);
		const revokedRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				host: "app-a.local",
				cookie: `nocr_refresh=${encR2}`,
			},
		});
		expect(revokedRes.statusCode).toBe(401);
		expect(
			getSetCookies(revokedRes).some(
				(c) => c.startsWith("nocr_refresh=;") && c.includes("Max-Age=0"),
			),
		).toBe(true);
	});

	test("C3: expired nocr_token clears & falls back to sliding nocr_sess, scopes nocr_sess/nocr_refresh to BASE_URL, secures /auth/set-refresh & /logout, and handles fractional refreshExpiresIn", async () => {
		expect(computeRefreshCookieTtl(0.5)).toBe(1);

		process.env.BASE_URL = "/nocr";
		process.env.PROXY_SESSION_TTL = "120";
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-admin-own",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-admin",
							"nogoo9/user-sub": "admin-user",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-other-user",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-other",
							"nogoo9/user-sub": "other-user",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");

		const expiredJwt = signHs256Jwt(
			{
				sub: "admin-user",
				aud: "http://localhost:80/nocr",
				realm_access: { roles: ["nogoo9-admin"] },
				exp: Math.floor(Date.now() / 1000) - 60,
			},
			JWT_SECRET,
		);
		const validSess = createSessionCookie(
			{
				sub: "admin-user",
				realm_access: { roles: ["nogoo9-admin"] },
				scope: "nogoo9:admin",
			},
			key,
			120,
		);

		// 1. Expired nocr_token + valid nocr_sess -> clears stale nocr_token, authenticates via nocr_sess, re-mints sliding nocr_sess with Path=/nocr/
		const sessFallbackRes = await app.inject({
			method: "GET",
			url: "/nocr/permissions",
			headers: {
				cookie: `nocr_token=${expiredJwt}; nocr_sess=${validSess}`,
			},
		});
		expect(sessFallbackRes.statusCode).toBe(200);
		const fallbackCookies = getSetCookies(sessFallbackRes);
		expect(
			fallbackCookies.some(
				(c) => c.startsWith("nocr_token=;") && c.includes("Max-Age=0"),
			),
		).toBe(true);
		const renewedSessHeader = fallbackCookies.find((c) =>
			c.startsWith("nocr_sess="),
		);
		expect(renewedSessHeader).toBeDefined();
		expect(renewedSessHeader).toContain("Path=/nocr/");
		const renewedVal = renewedSessHeader!
			.split(";")[0]!
			.slice("nocr_sess=".length);
		expect(verifySessionCookie(renewedVal, SESS_SECRET)?.sub).toBe(
			"admin-user",
		);

		// 2. POST /nocr/auth/set-refresh validates body cleanly (400) and sets Path=/nocr/ on valid body
		for (const badBody of [
			undefined,
			"str",
			[],
			{},
			{ refresh_token: 123 },
			{ refresh_token: "  " },
		]) {
			const badSetRes = await app.inject({
				method: "POST",
				url: "/nocr/auth/set-refresh",
				headers: {
					cookie: `nocr_sess=${validSess}`,
					...(badBody !== undefined
						? { "content-type": "application/json" }
						: {}),
				},
				payload: badBody as any,
			});
			expect(badSetRes.statusCode).toBe(400);
		}
		const goodSetRes = await app.inject({
			method: "POST",
			url: "/nocr/auth/set-refresh",
			headers: { cookie: `nocr_sess=${validSess}` },
			payload: { refresh_token: "valid-rt", refresh_expires_in: 600 },
		});
		expect(goodSetRes.statusCode).toBe(200);
		const setRefreshCookie = getSetCookies(goodSetRes).find((c) =>
			c.startsWith("nocr_refresh="),
		);
		expect(setRefreshCookie).toContain("Path=/nocr/");

		// 3. POST /nocr/logout skips transparent refresh (even with expired sess + nocr_refresh),
		// clears nocr_sess & nocr_refresh at Path=/nocr/, and clears ONLY caller-owned workspaces (even for admin)
		oidc = await createFakeOidc();
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		const encRt = encryptRefreshToken("rt-should-not-refresh", key);
		const adminLogoutRes = await app.inject({
			method: "POST",
			url: "/nocr/logout",
			headers: {
				cookie: `nocr_sess=${validSess}; nocr_refresh=${encRt}`,
			},
		});
		expect(adminLogoutRes.statusCode).toBe(200);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			0,
		);
		const logoutCookies = getSetCookies(adminLogoutRes);
		expect(
			logoutCookies.some(
				(c) => c.startsWith("nocr_sess=;") && c.includes("Path=/nocr/"),
			),
		).toBe(true);
		expect(
			logoutCookies.some(
				(c) => c.startsWith("nocr_refresh=;") && c.includes("Path=/nocr/"),
			),
		).toBe(true);
		expect(
			logoutCookies.some((c) => c.includes("Path=/nocr/route/ws-admin/")),
		).toBe(true);
		expect(
			logoutCookies.some((c) => c.includes("Path=/nocr/route/ws-other/")),
		).toBe(false);
	});

	test("C5 & C7: TRUST_PROXY='loopback' / CIDR blocks untrusted X-Forwarded-* spoofing, and HTML redirect strips stale ?token=", async () => {
		process.env.TRUST_PROXY = "loopback";
		process.env.AUTH_COOKIE_SECURE = "auto";
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, {
			sessionSecret: SESS_SECRET,
			trustProxy: "loopback",
		});

		const validJwt = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://internal.local:3000",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		// Untrusted peer (192.0.2.50) cannot spoof X-Forwarded-Host or X-Forwarded-Proto
		const untrustedRes = await app.inject({
			method: "GET",
			url: "/permissions",
			remoteAddress: "192.0.2.50",
			headers: {
				host: "internal.local:3000",
				"x-forwarded-host": "evil.attacker.com",
				"x-forwarded-proto": "https",
				authorization: `Bearer ${validJwt}`,
			},
		});
		expect(untrustedRes.statusCode).toBe(200);
		expect(getSetCookies(untrustedRes).join("; ")).not.toContain("; Secure");

		// Trusted loopback peer (127.0.0.1) IS honored
		const trustedJwt = signHs256Jwt(
			{
				sub: "user-1",
				aud: "https://gateway.example.com",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const trustedRes = await app.inject({
			method: "GET",
			url: "/permissions",
			remoteAddress: "127.0.0.1",
			headers: {
				host: "internal.local:3000",
				"x-forwarded-host": "gateway.example.com",
				"x-forwarded-proto": "https",
				authorization: `Bearer ${trustedJwt}`,
			},
		});
		expect(trustedRes.statusCode).toBe(200);
		expect(getSetCookies(trustedRes).join("; ")).toContain("; Secure");

		// Direct helper check for CIDR allowlists
		const cidrReqUntrusted = {
			headers: {
				host: "internal.local:3000",
				"x-forwarded-host": "evil.com",
				"x-forwarded-proto": "https",
			},
			protocol: "http",
			socket: { remoteAddress: "192.0.2.50" },
			server: { initialConfig: { trustProxy: ["10.0.0.0/8"] } },
		};
		expect(getRequestHostAndProto(cidrReqUntrusted)).toEqual({
			host: "internal.local:3000",
			proto: "http",
		});
		expect(resolveCookieSecure(cidrReqUntrusted)).toBe(false);

		const cidrReqTrusted = {
			...cidrReqUntrusted,
			socket: { remoteAddress: "::ffff:10.42.0.5" },
		};
		expect(getRequestHostAndProto(cidrReqTrusted)).toEqual({
			host: "evil.com",
			proto: "https",
		});
		expect(resolveCookieSecure(cidrReqTrusted)).toBe(true);

		// C7: HTML redirect strips expired ?token= from redirect_uri
		const htmlRedirectRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/app?token=expired-jwt&tab=2",
			headers: { accept: "text/html" },
		});
		expect(htmlRedirectRes.statusCode).toBe(302);
		expect(htmlRedirectRes.headers.location).toBe(
			"/?redirect_uri=%2Froute%2Fws-1%2Fapp%3Ftab%3D2",
		);
	});

	test("OIDC discovery token_endpoint cache is keyed by discoveryUrl and cleared by _resetRefreshCachesForTesting()", async () => {
		const fake = createFakeK8s();
		const key = await resolveSessionSecret(fake.coreApi, "nogoo9");
		oidc = await createFakeOidc();
		unusedOidc = await createFakeOidc();

		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_DISCOVERY_URL = oidc.discoveryUrl;
		_resetJwksCacheForTesting();

		app = await createTestApp(fake.context);

		// 1. First discovery fetch hits oidc.discoveryUrl
		const s1 = await oidc.issueSession({
			sub: "user-disc-1",
			aud: "http://app-a.local",
		});
		const encR1 = encryptRefreshToken(s1.refreshToken, key);
		const res1 = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { host: "app-a.local", cookie: `nocr_refresh=${encR1}` },
		});
		expect(res1.statusCode).toBe(200);
		expect(
			oidc.requests.filter(
				(r) => r.pathname === "/.well-known/openid-configuration",
			),
		).toHaveLength(1);

		// 2. Switching OAUTH_SERVER_DISCOVERY_URL to a second IdP does NOT reuse oidc's cached token_endpoint
		process.env.JWKS_URI = unusedOidc.jwksUrl;
		process.env.AUTH_ISSUER = unusedOidc.issuer;
		process.env.OAUTH_SERVER_DISCOVERY_URL = unusedOidc.discoveryUrl;
		_resetJwksCacheForTesting();

		const s2 = await unusedOidc.issueSession({
			sub: "user-disc-2",
			aud: "http://app-a.local",
		});
		const encR2 = encryptRefreshToken(s2.refreshToken, key);
		const res2 = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { host: "app-a.local", cookie: `nocr_refresh=${encR2}` },
		});
		expect(res2.statusCode).toBe(200);
		expect(
			unusedOidc.requests.filter(
				(r) => r.pathname === "/.well-known/openid-configuration",
			),
		).toHaveLength(1);
		expect(
			unusedOidc.requests.filter((r) => r.pathname === "/token"),
		).toHaveLength(1);

		// 3. _resetRefreshCachesForTesting() clears the discovery cache so re-fetching hits discovery again
		_resetRefreshCachesForTesting();
		const s3 = await unusedOidc.issueSession({
			sub: "user-disc-2",
			aud: "http://app-a.local",
		});
		const encR3 = encryptRefreshToken(s3.refreshToken, key);
		const res3 = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { host: "app-a.local", cookie: `nocr_refresh=${encR3}` },
		});
		expect(res3.statusCode).toBe(200);
		expect(
			unusedOidc.requests.filter(
				(r) => r.pathname === "/.well-known/openid-configuration",
			),
		).toHaveLength(2);
	});

	test("signed JWT missing configured sub claim returns 401 on /permissions and /auth/set-refresh and falls back cleanly from cookie to nocr_sess or nocr_refresh", async () => {
		const fake = createFakeK8s();
		const key = await resolveSessionSecret(fake.coreApi, "nogoo9");
		oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
		});
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		_resetJwksCacheForTesting();

		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const claimlessJwt = await oidc.signJwt({
			aud: "http://localhost:80",
			scope: "nogoo9:read",
		});

		const permRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: { authorization: `Bearer ${claimlessJwt}` },
		});
		expect(permRes.statusCode).toBe(401);

		const setRefreshRes = await app.inject({
			method: "POST",
			url: "/auth/set-refresh",
			headers: {
				authorization: `Bearer ${claimlessJwt}`,
				"content-type": "application/json",
			},
			payload: { refresh_token: "rt-1" },
		});
		expect(setRefreshRes.statusCode).toBe(401);

		// Claimless nocr_token cookie is cleared and falls back cleanly to valid nocr_sess
		const sessCookie = createSessionCookie(
			{ sub: "user-1", scope: "nogoo9:read" },
			key,
			1800,
		);
		const sessFallbackRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				cookie: `nocr_token=${claimlessJwt}; nocr_sess=${sessCookie}`,
			},
		});
		expect(sessFallbackRes.statusCode).toBe(200);
		expect(
			getSetCookies(sessFallbackRes).some((c) => c.startsWith("nocr_token=;")),
		).toBe(true);

		// Claimless nocr_token cookie without nocr_sess falls back cleanly to transparent nocr_refresh
		const session = await oidc.issueSession({
			sub: "user-refreshed",
			aud: "http://localhost:80",
		});
		const encRefresh = encryptRefreshToken(session.refreshToken, key);
		const refreshFallbackRes = await app.inject({
			method: "GET",
			url: "/permissions",
			headers: {
				cookie: `nocr_token=${claimlessJwt}; nocr_refresh=${encRefresh}`,
			},
		});
		expect(refreshFallbackRes.statusCode).toBe(200);
		expect(refreshFallbackRes.headers["x-refreshed-token"]).toBeTruthy();
	});
});
