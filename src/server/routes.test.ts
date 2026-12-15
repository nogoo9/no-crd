import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetSessionKeyForTesting,
	clearPermissionCache,
} from "~/k8s/index.js";
import { createFakeK8s } from "~/test-utils/index.js";
import {
	createTestApp,
	getSetCookies,
	restoreEnv,
	saveEnv,
	signHs256Jwt,
} from "./test-helpers.js";

const JWT_SECRET = "test-routes-suite-hs256-secret-32ch!";
const SESS_SECRET = "test-routes-suite-session-secret-32b";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"JWT_VERIFICATION_REQUIRED",
	"JWT_SECRET",
	"PROXY_SESSION_SECRET",
	"OAUTH_SERVER_ISSUER",
	"BASE_URL",
	"AUTH_COOKIE_SECURE",
	"RATE_LIMIT_MAX",
	"RATE_LIMIT_WINDOW",
	"DISABLE_PERMISSION_CHECKS",
	"THEMES_CONFIGMAP",
];

describe("Server Routes: OAuth Metadata, Logout, Set-Refresh, & 500 Sanitization", () => {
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
		process.env.OAUTH_SERVER_ISSUER = "https://idp.example.com/realms/nocr";
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		clearPermissionCache();
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	test("RFC 9728 /.well-known/oauth-protected-resource works at root and prefixed BASE_URL", async () => {
		const fake = createFakeK8s();
		process.env.BASE_URL = "/nocr";
		app = await createTestApp(fake.context, {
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
		const fake = createFakeK8s();
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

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
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-user1-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/workspace-id": "ws-user1",
							"nogoo9/user-sub": "user-1",
						},
					},
				},
				{
					metadata: {
						name: "ws-user2-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/workspace-id": "ws-user2",
							"nogoo9/user-sub": "user-2",
						},
					},
				},
			],
		});
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		const getRes = await app.inject({ method: "GET", url: "/logout" });
		expect(getRes.statusCode).toBe(405);
		expect(getRes.headers.allow).toBe("POST");

		const getMcpRes = await app.inject({ method: "GET", url: "/mcp/logout" });
		expect(getMcpRes.statusCode).toBe(405);
		expect(getMcpRes.headers.allow).toBe("POST");

		// Unauthenticated POST /logout should not query workspace pods
		fake.clearOperations();
		const unauthPost = await app.inject({ method: "POST", url: "/logout" });
		expect(unauthPost.statusCode).toBe(200);
		expect(
			fake.operations.filter((op) => op.op === "listNamespacedPod"),
		).toHaveLength(0);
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
		const listOps = fake.operations.filter(
			(op) => op.op === "listNamespacedPod",
		);
		expect(listOps).toHaveLength(1);
		expect((listOps[0]!.args as any).labelSelector).toBe(
			"nogoo9/type=workspace,nogoo9/user-sub=user-1",
		);
		const authCookies = getSetCookies(authPost);
		expect(authCookies.some((c) => c.includes("Path=/route/ws-user1/"))).toBe(
			true,
		);
		expect(authCookies.some((c) => c.includes("Path=/route/ws-user2/"))).toBe(
			false,
		);
	});

	test("500 responses from themes ConfigMap, permissions, and proxyPreHandler sanitize internal error details", async () => {
		process.env.AUTH_ENABLED = "false";
		process.env.THEMES_CONFIGMAP = "broken-themes";
		const fake = createFakeK8s({ defaultNamespace: "nogoo9" });
		app = await createTestApp(fake.context, { sessionSecret: SESS_SECRET });

		// 1. THEMES_CONFIGMAP 500 via FakeK8s.injectFault never leaks internal error details
		fake.injectFault("readNamespacedConfigMap", {
			statusCode: 500,
			message: "Sensitive ConfigMap K8s detail 10.0.0.1:6443",
		});
		const themesRes = await app.inject({ method: "GET", url: "/api/themes" });
		expect(themesRes.statusCode).toBe(200);
		expect(themesRes.body).not.toContain("10.0.0.1:6443");

		// 2. proxyPreHandler 500 via FakeK8s.injectFault sanitizes internal K8s stack details
		fake.injectFault("listNamespacedPod", {
			statusCode: 500,
			message: "Sensitive K8s internal stack detail 10.0.0.1:6443",
		});
		const proxyErrRes = await app.inject({
			method: "GET",
			url: "/route/ws-1/test",
		});
		expect(proxyErrRes.statusCode).toBe(500);
		expect(JSON.stringify(proxyErrRes.json())).not.toContain("10.0.0.1:6443");

		// 3. permissionsHandler 500 (when kubeconfig has no active cluster) sanitizes internal error details
		clearPermissionCache();
		const emptyKcFake = createFakeK8s();
		emptyKcFake.context.kc = new (
			await import("@kubernetes/client-node")
		).KubeConfig();
		await app.close();
		app = await createTestApp(emptyKcFake.context, {
			sessionSecret: SESS_SECRET,
		});
		clearPermissionCache();

		const permRes = await app.inject({ method: "GET", url: "/permissions" });
		expect(permRes.statusCode).toBe(500);
		expect(permRes.json()).toEqual({ error: "Internal Server Error" });
	});
});
