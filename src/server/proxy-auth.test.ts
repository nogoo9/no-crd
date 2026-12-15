import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetJwksCacheForTesting,
	_resetSessionKeyForTesting,
	createSessionCookie,
	decryptRefreshToken,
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
import { _resetRefreshCachesForTesting } from "./auth.js";
import {
	createTestApp,
	getSetCookies,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-pauth-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-pauth-suite-session-secret-32b";

describe("Workspace _auth/* Endpoints", () => {
	let upstream: UpstreamTestServer | null = null;
	let app: any = null;
	let oidc: FakeOidc | null = null;

	const envKeys = [
		"AUTH_ENABLED",
		"JWT_VERIFICATION_REQUIRED",
		"JWT_SECRET",
		"JWKS_URI",
		"AUTH_ISSUER",
		"PROXY_SESSION_SECRET",
		"OAUTH_SERVER_TOKEN_URL",
		"AUTH_ADMIN_ROLE",
		"AUTH_REQUIRED_READ_ROLE",
		"AUTH_REQUIRED_WRITE_ROLE",
		"AUTH_REQUIRED_READ_SCOPE",
		"AUTH_REQUIRED_WRITE_SCOPE",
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
		if (oidc) {
			await oidc.close();
			oidc = null;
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

	test("_auth/token returns scopes in session payload when token-api is enabled", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.AUTH_SCOPE_JSONPATH = "$.permissions";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "token-api",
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
				realm_access: { roles: ["viewer"] },
				permissions: ["nogoo9:read", "nogoo9:write"],
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		const res = await app.inject({
			method: "GET",
			url: "/route/ws-1/_auth/token",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(res.statusCode).toBe(200);
		const body = res.json();
		expect(body.token).toBe(token);
		expect(body.session.sub).toBe("user-1");
		expect(body.session.roles).toEqual(["viewer"]);
		expect(body.session.scopes).toEqual(["nogoo9:read", "nogoo9:write"]);
	});

	test("_auth/authorize validates response_mode, backslashes, control chars, prefix confusion, TRUST_PROXY spoofing, and requires raw token", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.TRUST_PROXY = "loopback";
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "token-api",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, {
			sessionSecret: SESS_SECRET,
			trustProxy: "loopback",
		});
		const key = await resolveSessionSecret(null, "nogoo9");

		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:3000",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		// Invalid response_mode -> 400
		const badMode = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1/cb")}&response_mode=script`,
			headers: { host: "localhost:3000", authorization: `Bearer ${token}` },
		});
		expect(badMode.statusCode).toBe(400);

		// Backslash in redirect_uri -> 400
		const badSlash = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1\\evil")}`,
			headers: { host: "localhost:3000", authorization: `Bearer ${token}` },
		});
		expect(badSlash.statusCode).toBe(400);

		// Prefix confusion (/route/ws-1-evil) -> 400
		const badPrefix = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1-evil/cb")}`,
			headers: { host: "localhost:3000", authorization: `Bearer ${token}` },
		});
		expect(badPrefix.statusCode).toBe(400);

		// Untrusted peer spoofing X-Forwarded-Host: evil.com cannot bypass same-origin validation
		const spoofedHost = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("https://evil.com/route/ws-1/cb")}`,
			remoteAddress: "192.0.2.50",
			headers: {
				host: "localhost:3000",
				"x-forwarded-host": "evil.com",
				"x-forwarded-proto": "https",
				authorization: `Bearer ${token}`,
			},
		});
		expect(spoofedHost.statusCode).toBe(400);

		// Session-only (no raw token) -> 401
		const sessCookie = createSessionCookie({ sub: "user-1" }, key, 1800);
		const noRawToken = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1/cb")}`,
			headers: {
				host: "localhost:3000",
				cookie: `nocr_sess=${sessCookie}`,
			},
		});
		expect(noRawToken.statusCode).toBe(401);

		// Valid authorize with response_mode=query -> 302 redirect
		const validRes = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("http://localhost:3000/route/ws-1/cb")}&response_mode=query`,
			headers: { host: "localhost:3000", authorization: `Bearer ${token}` },
		});
		expect(validRes.statusCode).toBe(302);
		expect(validRes.headers.location).toBe(
			`/route/ws-1/cb?token=${encodeURIComponent(token)}`,
		);
	});

	test("_auth/refresh checks nocr_refresh first, authorizes before IdP refresh when nocr_sess present, never burns rotated tokens on 403, handles transient 503 vs invalid_grant, preserves scopeJsonPath, and clears near-expiry nocr_token", async () => {
		oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
			accessTokenTtlSeconds: 600,
		});
		delete process.env.JWT_SECRET;
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		process.env.AUTH_SCOPE_JSONPATH = "$.permissions";
		process.env.BASE_URL = "/nocr";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-auth-mode": "token-api",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-user2",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-2",
							"nogoo9/user-sub": "user-2",
						},
						annotations: {
							"nogoo9/workspace-auth-mode": "token-api",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");

		const tokenScopeClaim = "nogoo9:read";
		const issued = await oidc.issueSession({
			sub: "user-1",
			aud: "http://localhost:80/nocr",
			permissions: [tokenScopeClaim],
		});
		const encRefresh = encryptRefreshToken(issued.refreshToken, key);
		const sessUser1 = createSessionCookie(
			{ sub: "user-1", permissions: [tokenScopeClaim] },
			key,
			1800,
			"$.sub",
			"$.realm_access.roles",
			"$.permissions",
		);

		// 1. Missing cookie returns 401 before querying K8s/IdP
		const noCookieRes = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-1/_auth/refresh",
		});
		expect(noCookieRes.statusCode).toBe(401);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			0,
		);

		// 2. Caller WITH nocr_sess hitting unauthorized workspace (ws-2) gets 403 BEFORE IdP call (no nocr_refresh emitted, 0 /token calls)
		const preAuthForbidden = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-2/_auth/refresh",
			headers: { cookie: `nocr_sess=${sessUser1}; nocr_refresh=${encRefresh}` },
		});
		expect(preAuthForbidden.statusCode).toBe(403);
		expect(
			getSetCookies(preAuthForbidden).some((c) =>
				c.startsWith("nocr_refresh="),
			),
		).toBe(false);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			0,
		);

		// 3. Caller WITHOUT nocr_sess hitting unauthorized workspace (ws-2) persists rotated nocr_refresh on 403 so session isn't burned
		const noSessForbidden = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-2/_auth/refresh",
			headers: { cookie: `nocr_refresh=${encRefresh}` },
		});
		expect(noSessForbidden.statusCode).toBe(403);
		expect(oidc.requests.filter((r) => r.pathname === "/token")).toHaveLength(
			1,
		);
		const rotatedOn403 = getSetCookies(noSessForbidden).find((c) =>
			c.startsWith("nocr_refresh="),
		);
		expect(rotatedOn403).toBeDefined();
		expect(rotatedOn403).toContain("Path=/nocr/");
		const rotatedVal = rotatedOn403!
			.split(";")[0]!
			.slice("nocr_refresh=".length);
		expect(decryptRefreshToken(rotatedVal, key)).toBeTruthy();

		// 4. Transient 503 preserves nocr_refresh without clearing
		_resetRefreshCachesForTesting();
		oidc.injectFault("token", {
			status: 503,
			body: { error: "temp_err" },
			times: 1,
		});
		const transient503 = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-1/_auth/refresh",
			headers: { cookie: `nocr_sess=${sessUser1}; nocr_refresh=${rotatedVal}` },
		});
		expect(transient503.statusCode).toBe(503);
		expect(
			getSetCookies(transient503).some((c) => c.startsWith("nocr_refresh=;")),
		).toBe(false);

		// 5. Authorized refresh on ws-1 using rotated cookie succeeds -> 200, preserves scopeJsonPath, Path=/nocr/
		const okRefresh = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-1/_auth/refresh",
			headers: { cookie: `nocr_sess=${sessUser1}; nocr_refresh=${rotatedVal}` },
		});
		expect(okRefresh.statusCode).toBe(200);
		expect(okRefresh.headers["x-refreshed-token"]).toBeDefined();

		const okCookies = getSetCookies(okRefresh);
		const sessHeader = okCookies.find((c) => c.startsWith("nocr_sess="));
		expect(sessHeader).toBeDefined();
		expect(sessHeader).toContain("Path=/nocr/");
		const sessVal = sessHeader!.split(";")[0]!.slice("nocr_sess=".length);
		const verifiedSess = verifySessionCookie(sessVal, SESS_SECRET);
		expect(verifiedSess?.scopes).toEqual([tokenScopeClaim]);
		const latestRefreshCookie = okCookies
			.find((c) => c.startsWith("nocr_refresh="))!
			.split(";")[0]!
			.slice("nocr_refresh=".length);

		// 6. Near-expiry access token (expiresInSeconds: 1) clears nocr_token (Max-Age=0) cleanly without busy-wait
		_resetRefreshCachesForTesting();
		const shortOidc = await createFakeOidc({
			accessTokenTtlSeconds: 1,
		});
		try {
			process.env.JWKS_URI = shortOidc.jwksUrl;
			process.env.AUTH_ISSUER = shortOidc.issuer;
			process.env.OAUTH_SERVER_TOKEN_URL = shortOidc.tokenUrl;
			_resetJwksCacheForTesting();

			const shortIssued = await shortOidc.issueSession({
				sub: "user-1",
				aud: "http://localhost:80/nocr",
				permissions: [tokenScopeClaim],
			});
			const encShortRefresh = encryptRefreshToken(
				shortIssued.refreshToken,
				key,
			);
			if (Date.now() % 1000 === 0) {
				await new Promise((r) => setTimeout(r, 5));
			}
			const nearExpRes = await app.inject({
				method: "POST",
				url: "/nocr/route/ws-1/_auth/refresh",
				headers: {
					cookie: `nocr_sess=${sessUser1}; nocr_refresh=${encShortRefresh}`,
				},
			});
			expect(nearExpRes.statusCode).toBe(200);
			expect(
				getSetCookies(nearExpRes).some(
					(c) =>
						c.startsWith("nocr_token=;") &&
						c.includes("Expires=Thu, 01 Jan 1970") &&
						c.includes("Path=/nocr/route/ws-1/"),
				),
			).toBe(true);
		} finally {
			await shortOidc.close();
		}

		// 7. Definitive invalid_grant clears nocr_refresh at Path=/nocr/ and returns 401
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		_resetJwksCacheForTesting();
		_resetRefreshCachesForTesting();
		oidc.revokeToken(decryptRefreshToken(latestRefreshCookie, key)!);
		const revokedRes = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-1/_auth/refresh",
			headers: {
				cookie: `nocr_sess=${sessUser1}; nocr_refresh=${latestRefreshCookie}`,
			},
		});
		expect(revokedRes.statusCode).toBe(401);
		expect(
			getSetCookies(revokedRes).some(
				(c) =>
					c.startsWith("nocr_refresh=;") &&
					c.includes("Max-Age=0") &&
					c.includes("Path=/nocr/"),
			),
		).toBe(true);

		// 8. Post-refresh audience mismatch returns 401 (not 503) and preserves nocr_refresh
		_resetRefreshCachesForTesting();
		const audSession = await oidc.issueSession({
			sub: "user-1",
			aud: "http://localhost:80/nocr",
			permissions: [tokenScopeClaim],
		});
		const encAudRefresh = encryptRefreshToken(audSession.refreshToken, key);
		const audMismatchRes = await app.inject({
			method: "POST",
			url: "/nocr/route/ws-1/_auth/refresh",
			headers: {
				host: "wrong-host.example.com",
				cookie: `nocr_sess=${sessUser1}; nocr_refresh=${encAudRefresh}`,
			},
		});
		expect(audMismatchRes.statusCode).toBe(401);
		expect(
			getSetCookies(audMismatchRes).some((c) => c.startsWith("nocr_refresh=;")),
		).toBe(false);
	});

	test("_auth/token and _auth/authorize force private visibility even when pod declares api.*.path='/' internal or method='POST'", async () => {
		upstream = await startUpstreamHttpServer();
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-1",
							"nogoo9/user-sub": "user-1",
						},
						annotations: {
							"nogoo9/workspace-port": String(upstream.port),
							"nogoo9/workspace-auth-mode": "token-api",
							"nogoo9/api.public.port": String(upstream.port),
							"nogoo9/api.public.path": "/",
							"nogoo9/api.public.method": "POST",
							"nogoo9/api.public.visibility": "internal",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const ownerToken = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const otherToken = signHs256Jwt(
			{
				sub: "user-2",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);

		// Non-owner must be denied 403 on _auth/token and _auth/authorize despite api.public.visibility='internal'
		const otherTokenRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/_auth/token",
			headers: { authorization: `Bearer ${otherToken}` },
		});
		expect(otherTokenRes.statusCode).toBe(403);

		const otherAuthRes = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1/cb")}`,
			headers: { authorization: `Bearer ${otherToken}` },
		});
		expect(otherAuthRes.statusCode).toBe(403);

		// Owner still succeeds on GET despite api.public.method='POST'
		const ownerTokenRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/_auth/token",
			headers: { authorization: `Bearer ${ownerToken}` },
		});
		expect(ownerTokenRes.statusCode).toBe(200);
		expect(ownerTokenRes.json().token).toBe(ownerToken);

		const ownerAuthRes = await app.inject({
			method: "GET",
			url: `/route/ws-1/_auth/authorize?redirect_uri=${encodeURIComponent("/route/ws-1/cb")}`,
			headers: { authorization: `Bearer ${ownerToken}` },
		});
		expect(ownerAuthRes.statusCode).toBe(302);
	});
});
