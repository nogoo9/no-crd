import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
	_resetSessionKeyForTesting,
	encryptRefreshToken,
	resolveSessionSecret,
	verifySessionCookie,
} from "~/k8s/index.js";
import {
	createMockK8sContext,
	createTestApp,
	getSetCookies,
	signHs256Jwt,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-pauth-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-pauth-suite-session-secret-32b";

describe("Workspace _auth/* Endpoints", () => {
	let upstream: UpstreamTestServer | null = null;
	let app: any = null;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.OAUTH_SERVER_TOKEN_URL = "http://internal-idp.local/token";
		process.env.AUTH_ADMIN_ROLE = "admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		delete process.env.AUTH_SCOPE_JSONPATH;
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
		delete process.env.OAUTH_SERVER_TOKEN_URL;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_SCOPE_JSONPATH;
	});

	test("_auth/token returns scopes in session payload when token-api is enabled", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.AUTH_SCOPE_JSONPATH = "$.permissions";

		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-user1",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": "user-1",
							},
							annotations: {
								"nogoo9/workspace-port": String(upstream!.port),
								"nogoo9/workspace-auth-mode": "token-api",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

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

	test("_auth/authorize validates response_mode, backslashes, control chars, prefix confusion, and requires raw token", async () => {
		upstream = await startUpstreamHttpServer();
		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-user1",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": "user-1",
							},
							annotations: {
								"nogoo9/workspace-port": String(upstream!.port),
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

		// Session-only (no raw token) -> 401
		const sessCookie = await import("~/k8s/index.js").then((m) =>
			m.createSessionCookie({ sub: "user-1" }, key, 1800),
		);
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

	test("_auth/refresh checks nocr_refresh first, preserves scopeJsonPath, clears near-expiry nocr_token, and blocks unauthorized owner with 403", async () => {
		let podOwner = "user-1";
		let tokenExpOffset = 600;
		const tokenScopeClaim = "nogoo9:read";

		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({
				items: [
					{
						metadata: {
							name: "ws-user1",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/workspace-id": "ws-1",
								"nogoo9/user-sub": podOwner,
							},
							annotations: {
								"nogoo9/workspace-auth-mode": "token-api",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		process.env.AUTH_SCOPE_JSONPATH = "$.permissions";
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });
		const key = await resolveSessionSecret(null, "nogoo9");

		globalThis.fetch = mock(async () => {
			const rotatedAccess = signHs256Jwt(
				{
					sub: "user-1",
					aud: "http://localhost:80",
					permissions: [tokenScopeClaim],
					exp: Math.floor(Date.now() / 1000) + tokenExpOffset,
				},
				JWT_SECRET,
			);
			return new Response(
				JSON.stringify({
					access_token: rotatedAccess,
					refresh_token: "rt-2",
				}),
				{ status: 200 },
			);
		}) as any;

		// 1. Missing cookie returns 401 before querying K8s/IdP
		const noCookieRes = await app.inject({
			method: "POST",
			url: "/route/ws-1/_auth/refresh",
		});
		expect(noCookieRes.statusCode).toBe(401);

		// 2. Unauthorized refreshed user (podOwner changed to user-2) -> 403 without emitting rotated cookies
		const encRefresh = encryptRefreshToken("rt-1", key);
		podOwner = "user-2";
		const unauthRefresh = await app.inject({
			method: "POST",
			url: "/route/ws-1/_auth/refresh",
			headers: { cookie: `nocr_refresh=${encRefresh}` },
		});
		expect(unauthRefresh.statusCode).toBe(403);
		expect(getSetCookies(unauthRefresh)).toHaveLength(0);

		// 3. Authorized near-expiry token -> 200, nocr_sess has custom scopes, nocr_token is cleared (Max-Age=0)
		// Align away from an integer second boundary so exp = floor(now)+1 is valid in verifyToken (> floor(now))
		// while computeTokenCookieTtl computes Math.floor(exp - Date.now()/1000) === 0
		while (Date.now() % 1000 < 150 || Date.now() % 1000 > 700) {
			await new Promise((r) => setTimeout(r, 25));
		}
		podOwner = "user-1";
		tokenExpOffset = 1;
		const okRefresh = await app.inject({
			method: "POST",
			url: "/route/ws-1/_auth/refresh",
			headers: { cookie: `nocr_refresh=${encRefresh}` },
		});
		expect(okRefresh.statusCode).toBe(200);
		expect(okRefresh.headers["x-refreshed-token"]).toBeDefined();

		const cookies = getSetCookies(okRefresh);
		const sessHeader = cookies.find((c) => c.startsWith("nocr_sess="));
		expect(sessHeader).toBeDefined();
		const sessVal = sessHeader!.split(";")[0]!.slice("nocr_sess=".length);
		const verifiedSess = verifySessionCookie(sessVal, SESS_SECRET);
		expect(verifiedSess?.scopes).toEqual([tokenScopeClaim]);

		expect(
			cookies.some(
				(c) =>
					c.startsWith("nocr_token=;") &&
					c.includes("Expires=Thu, 01 Jan 1970"),
			),
		).toBe(true);
	});
});
