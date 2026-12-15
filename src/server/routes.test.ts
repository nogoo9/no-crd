import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { _resetSessionKeyForTesting } from "~/k8s/index.js";
import {
	createMockK8sContext,
	createTestApp,
	getSetCookies,
	signHs256Jwt,
} from "./test-helpers.js";

const JWT_SECRET = "test-routes-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-routes-suite-session-secret-32b";

describe("Server Routes: OAuth Metadata, Logout, Set-Refresh, & 500 Sanitization", () => {
	let app: any = null;

	beforeEach(() => {
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		process.env.OAUTH_SERVER_ISSUER = "https://idp.example.com/realms/nocr";
		delete process.env.BASE_URL;
		delete process.env.AUTH_COOKIE_SECURE;
		delete process.env.RATE_LIMIT_MAX;
		delete process.env.RATE_LIMIT_WINDOW;
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		_resetSessionKeyForTesting();
		delete process.env.AUTH_ENABLED;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.JWT_SECRET;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.OAUTH_SERVER_ISSUER;
		delete process.env.BASE_URL;
		delete process.env.AUTH_COOKIE_SECURE;
		delete process.env.RATE_LIMIT_MAX;
		delete process.env.RATE_LIMIT_WINDOW;
	});

	test("RFC 9728 /.well-known/oauth-protected-resource works at root and prefixed BASE_URL", async () => {
		const k8sCtx = createMockK8sContext();
		process.env.BASE_URL = "/nocr";
		app = await createTestApp(k8sCtx, {
			sessionSecret: SESS_SECRET,
			trustProxy: true,
		});

		const rootRes = await app.inject({
			method: "GET",
			url: "/.well-known/oauth-protected-resource",
			headers: {
				host: "internal.local",
				"x-forwarded-host": "app.example.com",
				"x-forwarded-proto": "https",
			},
		});
		expect(rootRes.statusCode).toBe(200);
		expect(rootRes.json().resource).toBe("https://app.example.com/nocr");

		const prefixedRes = await app.inject({
			method: "GET",
			url: "/nocr/.well-known/oauth-protected-resource",
			headers: {
				host: "internal.local",
				"x-forwarded-host": "app.example.com",
				"x-forwarded-proto": "https",
			},
		});
		expect(prefixedRes.statusCode).toBe(200);
		expect(prefixedRes.json().resource).toBe("https://app.example.com/nocr");
	});

	test("POST /auth/set-refresh preserves nocr_sess cookie and applies AUTH_COOKIE_SECURE", async () => {
		process.env.AUTH_COOKIE_SECURE = "true";
		const k8sCtx = createMockK8sContext();
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const res = await app.inject({
			method: "POST",
			url: "/auth/set-refresh",
			headers: { authorization: `Bearer ${token}` },
			payload: { refresh_token: "my-refresh-token", refresh_expires_in: 3600 },
		});

		expect(res.statusCode).toBe(200);
		const cookies = getSetCookies(res);
		expect(cookies.some((c) => c.startsWith("nocr_sess="))).toBe(true);
		const refreshCookie = cookies.find((c) => c.startsWith("nocr_refresh="));
		expect(refreshCookie).toBeDefined();
		expect(refreshCookie).toContain("; Secure");
	});

	test("GET /logout returns 405 with Allow: POST; POST /logout scopes workspace cookie clearing by user-sub", async () => {
		const recordedSelectors: string[] = [];
		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async (args: any) => {
				recordedSelectors.push(args.labelSelector);
				return {
					items: [
						{ metadata: { labels: { "nogoo9/workspace-id": "ws-user1" } } },
					],
				};
			},
		});
		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });

		const getRes = await app.inject({ method: "GET", url: "/logout" });
		expect(getRes.statusCode).toBe(405);
		expect(getRes.headers.allow).toBe("POST");

		const getMcpRes = await app.inject({ method: "GET", url: "/mcp/logout" });
		expect(getMcpRes.statusCode).toBe(405);
		expect(getMcpRes.headers.allow).toBe("POST");

		// Unauthenticated POST /logout should not query workspace pods
		const unauthPost = await app.inject({ method: "POST", url: "/logout" });
		expect(unauthPost.statusCode).toBe(200);
		expect(recordedSelectors).toHaveLength(0);
		expect(
			getSetCookies(unauthPost).some((c) => c.startsWith("nocr_sess=;")),
		).toBe(true);

		// Authenticated non-admin POST /logout filters by nogoo9/user-sub
		const token = signHs256Jwt(
			{
				sub: "user-1",
				aud: "http://localhost:80",
				scope: "nogoo9:read",
				exp: Math.floor(Date.now() / 1000) + 600,
			},
			JWT_SECRET,
		);
		const authPost = await app.inject({
			method: "POST",
			url: "/logout",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(authPost.statusCode).toBe(200);
		expect(recordedSelectors).toEqual([
			"nogoo9/type=workspace,nogoo9/user-sub=user-1",
		]);
		expect(
			getSetCookies(authPost).some((c) => c.includes("Path=/route/ws-user1/")),
		).toBe(true);
	});

	test("500 responses from themes, permissions, and proxyPreHandler sanitize internal error details", async () => {
		process.env.AUTH_ENABLED = "false";
		delete process.env.DISABLE_PERMISSION_CHECKS;
		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => {
				throw new Error("Sensitive K8s internal stack detail 10.0.0.1:6443");
			},
		});
		const { clearPermissionCache } = await import("~/k8s/index.js");
		clearPermissionCache();

		app = await createTestApp(k8sCtx, { sessionSecret: SESS_SECRET });
		clearPermissionCache();
		(k8sCtx.kc as any).makeApiClient = () => {
			throw new Error("Sensitive RBAC internal detail");
		};

		const permRes = await app.inject({ method: "GET", url: "/permissions" });
		expect(permRes.statusCode).toBe(500);
		expect(permRes.json()).toEqual({ error: "Internal Server Error" });

		const proxyErrRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/test",
		});
		expect(proxyErrRes.statusCode).toBe(500);
		expect(JSON.stringify(proxyErrRes.json())).not.toContain("10.0.0.1:6443");
	});
});
