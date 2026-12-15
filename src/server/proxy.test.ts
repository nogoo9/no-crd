import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { normalizeSubpath } from "~/server/proxy-common.js";
import {
	createMockK8sContext,
	createTestApp,
	getSetCookies,
	signHs256Jwt,
	startUpstreamHttpServer,
	type UpstreamTestServer,
} from "./test-helpers.js";

const JWT_SECRET = "test-proxy-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-proxy-suite-session-secret-32b";

describe("HTTP Proxy Security, Routing, & Visibility", () => {
	let upstream: UpstreamTestServer | null = null;
	let apiUpstream: UpstreamTestServer | null = null;
	let app: any = null;

	beforeEach(() => {
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.AUTH_ADMIN_ROLE = "admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		delete process.env.RATE_LIMIT_MAX;
		delete process.env.RATE_LIMIT_WINDOW;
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
		delete process.env.AUTH_ENABLED;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.JWT_SECRET;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.RATE_LIMIT_MAX;
		delete process.env.RATE_LIMIT_WINDOW;
	});

	test("rejects invalid workspaceId and traversal / encoded path segments (400/403)", async () => {
		upstream = await startUpstreamHttpServer();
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
								"nogoo9/workspace-auth-mode": "no-auth",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const invalidIdRes = await app.inject({
			method: "GET",
			url: "/route/ws.bad!id/hello",
		});
		expect(invalidIdRes.statusCode).toBe(400);

		for (const badPath of [
			"/route/ws-1/%252e%252e/secret",
			"/route/ws-1/a%2fb",
			"/route/ws-1/a%5cb",
		]) {
			const res = await app.inject({ method: "GET", url: badPath });
			expect(res.statusCode).toBe(403);
		}
		for (const rawTraversal of [
			"/route/ws-1/%2e%2e/secret",
			"/route/ws-1/foo/../bar",
		]) {
			expect(normalizeSubpath(rawTraversal, "/route/ws-1")).toMatchObject({
				ok: false,
				status: 403,
			});
		}
		expect(upstream.requests).toHaveLength(0);
	});

	test("scrubs forged identity headers, strips nocr_* cookies, preserves app cookies, and strips Authorization on session-only requests", async () => {
		upstream = await startUpstreamHttpServer();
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
								"nogoo9/workspace-auth-mode": "inject-headers",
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

	test("enforces api.method, visibility ACLs, linear-time CSP frame-ancestors rewrite, and clears nocr_token when exp <= now", async () => {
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
								"nogoo9/api.webhook.port": String(apiUpstream!.port),
								"nogoo9/api.webhook.path": "/api/webhook",
								"nogoo9/api.webhook.method": "POST",
								"nogoo9/api.webhook.visibility": "scope:mcp:webhook",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const otherUserToken = signHs256Jwt(
			{
				sub: "user-2",
				aud: "http://localhost:80",
				scope: "mcp:webhook",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		// GET hits main workspace (method !== POST), private owner check -> 403 for user-2
		const getDenied = await app.inject({
			method: "GET",
			url: "/route/ws-1/api/webhook/hook1",
			headers: { authorization: `Bearer ${otherUserToken}` },
		});
		expect(getDenied.statusCode).toBe(403);

		// POST matches webhook api + scope:mcp:webhook -> allowed for user-2 and forwarded to apiUpstream
		const postAllowed = await app.inject({
			method: "POST",
			url: "/route/ws-1/api/webhook/hook1",
			headers: { authorization: `Bearer ${otherUserToken}` },
		});
		expect(postAllowed.statusCode).toBe(200);
		expect(apiUpstream.requests).toHaveLength(1);
		expect(apiUpstream.requests[0]!.url).toBe("/hook1");

		// Short-lived JWT valid at request start (exp = now + 1) that expires during upstream response -> computeTokenCookieTtl returns 0 and clears nocr_token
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

	test("enforces rate limiting on HTTP proxy routes (/route/:workspaceId)", async () => {
		upstream = await startUpstreamHttpServer();
		process.env.RATE_LIMIT_MAX = "2";
		process.env.RATE_LIMIT_WINDOW = "5000";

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
								"nogoo9/workspace-auth-mode": "no-auth",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			}),
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		expect(
			(await app.inject({ method: "GET", url: "/route/ws-1/a" })).statusCode,
		).toBe(200);
		expect(
			(await app.inject({ method: "GET", url: "/route/ws-1/a" })).statusCode,
		).toBe(200);
		const third = await app.inject({ method: "GET", url: "/route/ws-1/a" });
		expect(third.statusCode).toBe(429);
	});
});
