import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
	_resetJwksCacheForTesting,
	_resetSessionKeyForTesting,
} from "~/k8s/index.js";
import { _resetRefreshCachesForTesting } from "~/server/auth.js";
import { createTestApp, restoreEnv, saveEnv } from "~/server/test-helpers.js";
import {
	createFakeK8s,
	createFakeOidc,
	type FakeOidc,
} from "~/test-utils/index.js";
import {
	callServerToolFallback,
	httpSessionId,
	initHttpFallback,
	resetHttpSession,
} from "~/ui/fallback.js";
import { connectMcpWithFallback } from "~/ui/hooks/useMcpClient.js";
import {
	buildPostLoginRedirectUrl,
	cleanOAuthCallbackUrl,
	clearDiscoveryCacheForTesting,
	evaluateTokenExpiry,
	exchangeAuthorizationCode,
	type FetchLike,
	isOidcAuthConfigured,
	resolveOidcEndpoints,
	resolvePostLoginRedirect,
} from "~/ui/hooks/useOidcAuth.js";
import { loadErrorHtml, loadUiHtml, registerUiApp } from "~/ui/index.js";
import { generateChallenge, generateRandomString } from "~/ui/utils.js";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"BASE_URL",
	"JWKS_URI",
	"JWT_PUBLIC_KEY",
	"JWT_SECRET",
	"JWT_VERIFICATION_REQUIRED",
	"AUTH_ISSUER",
	"JWT_AUDIENCE",
	"OAUTH_CLIENT_ID",
	"OAUTH_DISCOVERY_URL",
	"OAUTH_AUTHORIZATION_URL",
	"OAUTH_TOKEN_URL",
	"OAUTH_END_SESSION_URL",
	"OAUTH_SERVER_DISCOVERY_URL",
	"OAUTH_SERVER_TOKEN_URL",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"PROXY_SESSION_SECRET",
	"UI_ENABLED",
	"UI_TITLE",
	"UI_SUBTITLE",
];

function createMemoryStorage(): Storage {
	const map = new Map<string, string>();
	return {
		get length() {
			return map.size;
		},
		clear: () => map.clear(),
		getItem: (k: string) => map.get(k) ?? null,
		key: (idx: number) => Array.from(map.keys())[idx] ?? null,
		removeItem: (k: string) => {
			map.delete(k);
		},
		setItem: (k: string, v: string) => {
			map.set(k, v);
		},
	};
}

async function startSimpleServer(
	handler: (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		body: string,
	) => void | Promise<void>,
): Promise<{ url: string; close: () => Promise<void> }> {
	const sockets = new Set<net.Socket>();
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			void Promise.resolve(
				handler(req, res, Buffer.concat(chunks).toString("utf8")),
			);
		});
	});
	server.on("connection", (s) => {
		sockets.add(s);
		s.once("close", () => sockets.delete(s));
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	return {
		url: `http://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections?.();
				for (const s of sockets) s.destroy();
				sockets.clear();
			}),
	};
}

describe("Web UI OIDC, MCP Fallback Recovery, & HTML Injection", () => {
	let savedEnv: Record<string, string | undefined> = {};
	let prevLocalStorage: Storage | undefined;
	let fakeOidc: FakeOidc | null = null;
	let app: any = null;
	let extraServer: { url: string; close: () => Promise<void> } | null = null;
	let tempDir = "";

	beforeEach(() => {
		savedEnv = saveEnv(ENV_KEYS);
		for (const k of ENV_KEYS) {
			delete process.env[k];
		}
		prevLocalStorage = (globalThis as any).localStorage;
		(globalThis as any).localStorage = createMemoryStorage();
		clearDiscoveryCacheForTesting();
		resetHttpSession();
		_resetJwksCacheForTesting();
		_resetRefreshCachesForTesting();
	});

	afterEach(async () => {
		if (app) {
			await app.close();
			app = null;
		}
		if (fakeOidc) {
			await fakeOidc.close();
			fakeOidc = null;
		}
		if (extraServer) {
			await extraServer.close();
			extraServer = null;
		}
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = "";
		}
		if (prevLocalStorage === undefined) {
			delete (globalThis as any).localStorage;
		} else {
			(globalThis as any).localStorage = prevLocalStorage;
		}
		clearDiscoveryCacheForTesting();
		resetHttpSession();
		_resetJwksCacheForTesting();
		_resetRefreshCachesForTesting();
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	test("PKCE + non-Keycloak discovery mints nocr_sess via /permissions and attaches ?token= on /route/ only when refresh_token is absent", async () => {
		fakeOidc = await createFakeOidc({
			clientId: "ui-client",
		});

		process.env.AUTH_ENABLED = "true";
		process.env.BASE_URL = "/nocr";
		process.env.JWKS_URI = fakeOidc.jwksUrl;
		process.env.AUTH_ISSUER = fakeOidc.issuer;
		process.env.OAUTH_CLIENT_ID = "ui-client";
		process.env.OAUTH_SERVER_DISCOVERY_URL = fakeOidc.discoveryUrl;
		process.env.OAUTH_SERVER_TOKEN_URL = fakeOidc.tokenUrl;
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.PROXY_SESSION_SECRET = "test-ui-oidc-session-secret-32b";

		const fakeK8s = createFakeK8s();
		app = await createTestApp(fakeK8s.context, {
			sessionSecret: process.env.PROXY_SESSION_SECRET,
		});
		const serverAddress = await app.listen({ port: 0, host: "127.0.0.1" });

		// Capture gateway requests and Set-Cookie headers
		const gatewayCalls: Array<{ path: string; cookies: string[] }> = [];
		const browserFetch: FetchLike = async (input, init) => {
			const rawUrl = typeof input === "string" ? input : input.toString();
			const targetUrl = rawUrl.startsWith("/")
				? `${serverAddress}${rawUrl}`
				: rawUrl;
			const resp = await fetch(targetUrl, init);
			if (targetUrl.startsWith(serverAddress)) {
				const cookies =
					typeof (resp.headers as any).getSetCookie === "function"
						? (resp.headers as any).getSetCookie()
						: [];
				gatewayCalls.push({
					path: new URL(targetUrl).pathname,
					cookies,
				});
			}
			return resp;
		};

		// 1. Standard OIDC discovery with refresh_token -> sets nocr_refresh & nocr_sess, redirects WITHOUT ?token=
		const verifier1 = generateRandomString(64);
		const challenge1 = await generateChallenge(verifier1);
		const code1 = fakeOidc.issueAuthCode({
			sub: "alice",
			claims: { aud: "ui-client" },
			clientId: "ui-client",
			redirectUri: `${serverAddress}/nocr/ui`,
			codeChallenge: challenge1,
			codeChallengeMethod: "S256",
			scope: "openid offline_access",
		});

		const resWithRefresh = await exchangeAuthorizationCode({
			code: code1,
			state: "st-1",
			expectedState: "st-1",
			verifier: verifier1,
			oauthConfig: {
				discoveryUrl: fakeOidc.discoveryUrl,
				authorizationUrl: "http://keycloak.internal.svc.cluster.local/auth",
				tokenUrl: "http://keycloak.internal.svc.cluster.local/token",
				clientId: "ui-client",
			},
			basePath: "/nocr",
			redirectUri: `${serverAddress}/nocr/ui`,
			pendingRedirect: "/nocr/route/ws-1/?tab=term#top",
			origin: serverAddress,
			fetchFn: browserFetch,
		});

		expect(resWithRefresh.ok).toBe(true);
		if (resWithRefresh.ok) {
			expect(resWithRefresh.hasRefreshStored).toBe(true);
			expect(resWithRefresh.redirectTarget).toBe(
				"/nocr/route/ws-1/?tab=term#top",
			);
		}
		expect(localStorage.getItem("nocr_has_refresh")).toBe("true");
		expect(gatewayCalls.map((c) => c.path)).toEqual([
			"/nocr/auth/set-refresh",
			"/nocr/permissions",
		]);
		expect(
			gatewayCalls[0]?.cookies.some((c) => c.startsWith("nocr_refresh=")),
		).toBe(true);
		expect(
			gatewayCalls[1]?.cookies.some((c) => c.startsWith("nocr_sess=")),
		).toBe(true);

		// 2. Non-Keycloak OIDC without refresh_token -> mints nocr_sess AND appends ?token= to /route/ only
		const noRefreshJwt = await fakeOidc.signJwt({
			sub: "bob",
			aud: "ui-client",
		});
		extraServer = await startSimpleServer((req, res) => {
			if (req.url === "/.well-known/openid-configuration") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						authorization_endpoint: `${extraServer!.url}/oauth/authorize`,
						token_endpoint: `${extraServer!.url}/oauth/token`,
					}),
				);
				return;
			}
			if (req.url === "/oauth/token" && req.method === "POST") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						access_token: noRefreshJwt,
						token_type: "Bearer",
					}),
				);
				return;
			}
			res.writeHead(404).end();
		});

		gatewayCalls.length = 0;
		const resNoRefreshRoute = await exchangeAuthorizationCode({
			code: "no-rt-code",
			state: "st-2",
			expectedState: "st-2",
			verifier: "ver-2",
			oauthConfig: {
				discoveryUrl: `${extraServer.url}/.well-known/openid-configuration`,
				clientId: "ui-client",
			},
			basePath: "/nocr",
			redirectUri: `${serverAddress}/nocr/ui`,
			pendingRedirect: "/nocr/route/ws-2/?view=1#sec",
			origin: serverAddress,
			fetchFn: browserFetch,
		});

		expect(resNoRefreshRoute.ok).toBe(true);
		if (resNoRefreshRoute.ok) {
			expect(resNoRefreshRoute.hasRefreshStored).toBe(false);
			expect(resNoRefreshRoute.redirectTarget).toBe(
				`/nocr/route/ws-2/?view=1&token=${encodeURIComponent(noRefreshJwt)}#sec`,
			);
		}
		expect(localStorage.getItem("nocr_has_refresh")).toBeNull();
		expect(gatewayCalls.map((c) => c.path)).toEqual(["/nocr/permissions"]);
		expect(
			gatewayCalls[0]?.cookies.some((c) => c.startsWith("nocr_sess=")),
		).toBe(true);

		// Non-/route/ pendingRedirect must NEVER receive ?token=
		expect(
			buildPostLoginRedirectUrl(
				"/nocr/ui?panel=settings#top",
				noRefreshJwt,
				"/nocr",
				true,
				serverAddress,
			),
		).toBe("/nocr/ui?panel=settings#top");

		// Explicit URL configuration without discoveryUrl satisfies isOidcAuthConfigured
		expect(
			isOidcAuthConfigured({
				authorizationUrl: "https://idp.example/authorize",
				tokenUrl: "https://idp.example/token",
				clientId: "cid",
			}),
		).toBe(true);
		expect(isOidcAuthConfigured({ clientId: "cid" })).toBe(false);

		// Fallback to Keycloak URL pattern ONLY when discovery fetch fails
		const failingDiscovery = await resolveOidcEndpoints(
			{
				discoveryUrl:
					"http://127.0.0.1:1/realms/demo/.well-known/openid-configuration",
				clientId: "cid",
			},
			async () => {
				throw new Error("network down");
			},
		);
		expect(failingDiscovery.authorizationEndpoint).toBe(
			"http://127.0.0.1:1/realms/demo/protocol/openid-connect/auth",
		);
		expect(failingDiscovery.tokenEndpoint).toBe(
			"http://127.0.0.1:1/realms/demo/protocol/openid-connect/token",
		);
	});

	test("stale nocr_token 401 recovery clears localStorage & httpSessionId without connectionError lockup", async () => {
		fakeOidc = await createFakeOidc({ clientId: "ui-client" });

		process.env.AUTH_ENABLED = "true";
		process.env.BASE_URL = "/nocr";
		process.env.JWKS_URI = fakeOidc.jwksUrl;
		process.env.AUTH_ISSUER = fakeOidc.issuer;
		process.env.OAUTH_CLIENT_ID = "ui-client";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.PROXY_SESSION_SECRET = "test-ui-401-session-secret-32b";

		const fakeK8s = createFakeK8s();
		app = await createTestApp(fakeK8s.context, {
			sessionSecret: process.env.PROXY_SESSION_SECRET,
		});
		const serverAddress = await app.listen({ port: 0, host: "127.0.0.1" });

		const expiredJwt = await fakeOidc.signJwt(
			{ sub: "alice", aud: "ui-client" },
			{ expiresInSeconds: -120 },
		);
		localStorage.setItem("nocr_token", expiredJwt);

		let reactToken = expiredJwt;
		let unauthorizedCalls = 0;

		const connectRes = await connectMcpWithFallback({
			mcpApp: {
				connect: async () => {
					throw new Error("No MCP bridge");
				},
				callServerTool: async () => ({}),
			},
			getActiveToken: () => reactToken,
			isAuthRequired: true,
			basePath: `${serverAddress}/nocr`,
			onUpdateToken: (t) => {
				reactToken = t;
			},
			onUnauthorized: () => {
				unauthorizedCalls++;
				reactToken = "";
			},
		});

		expect(connectRes.ok).toBe(false);
		if (!connectRes.ok) {
			expect(connectRes.unauthorized).toBe(true);
		}
		expect(unauthorizedCalls).toBe(1);
		expect(reactToken).toBe("");
		expect(localStorage.getItem("nocr_token")).toBeNull();
		expect(httpSessionId).toBeNull();

		// Also verify 401 during callServerToolFallback clears localStorage & httpSessionId
		const validJwt = await fakeOidc.signJwt({
			sub: "alice",
			aud: "ui-client",
		});
		localStorage.setItem("nocr_token", validJwt);
		const initOk = await initHttpFallback(
			validJwt,
			() => {},
			() => {},
			`${serverAddress}/nocr`,
		);
		expect(initOk.ok).toBe(true);
		expect(httpSessionId).not.toBeNull();

		let postCallToken = validJwt;
		let postCallUnauthorized = false;
		await expect(
			callServerToolFallback(
				"current_namespace",
				{},
				expiredJwt,
				(t) => {
					postCallToken = t;
				},
				() => {
					postCallUnauthorized = true;
				},
				`${serverAddress}/nocr`,
			),
		).rejects.toThrow(/401/);

		expect(postCallUnauthorized).toBe(true);
		expect(postCallToken).toBe("");
		expect(localStorage.getItem("nocr_token")).toBeNull();
		expect(httpSessionId).toBeNull();
	});

	test("syncs x-refreshed-token on initHttpFallback, cleans OAuth callback error params, and never auto-relogins without OIDC", async () => {
		extraServer = await startSimpleServer((_req, res) => {
			res.writeHead(200, {
				"content-type": "application/json",
				"mcp-session-id": "sess-xyz",
				"x-refreshed-token": "refreshed-tok-999",
			});
			res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
		});

		let updatedToken = "";
		const initRes = await initHttpFallback(
			"old-tok",
			() => {},
			(t) => {
				updatedToken = t;
			},
			extraServer.url,
		);
		expect(initRes.ok).toBe(true);
		expect(updatedToken).toBe("refreshed-tok-999");
		expect(localStorage.getItem("nocr_token")).toBe("refreshed-tok-999");
		expect(httpSessionId).toBe("sess-xyz");

		resetHttpSession();
		expect(httpSessionId).toBeNull();

		// Callback URL cleanup strips error/code/state/session_state/iss while keeping non-OAuth params
		expect(
			cleanOAuthCallbackUrl(
				"https://nocr.example/nocr/ui?error=access_denied&error_description=denied&code=123&state=abc&session_state=ss&iss=https%3A%2F%2Fidp&keep=1#done",
			),
		).toBe("https://nocr.example/nocr/ui?keep=1#done");

		// Missing code_verifier or state mismatch fails cleanly
		const missingVerifier = await exchangeAuthorizationCode({
			code: "c1",
			state: "s1",
			expectedState: "s1",
			verifier: null,
			oauthConfig: { discoveryUrl: "https://idp.example", clientId: "cid" },
			basePath: "",
			redirectUri: "https://nocr.example/ui",
			pendingRedirect: null,
		});
		expect(missingVerifier.ok).toBe(false);

		// Expired manual token when !isAuthRequired clears token instead of triggering handleLogin
		const expiredHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString(
			"base64url",
		);
		const expiredBody = Buffer.from(
			JSON.stringify({ sub: "manual", exp: 1000 }),
		).toString("base64url");
		expect(
			evaluateTokenExpiry({
				token: `${expiredHeader}.${expiredBody}.sig`,
				isAutoRefresh: true,
				isAuthRequired: false,
				nowSeconds: 2000,
			}),
		).toBe("clear");
		expect(
			evaluateTokenExpiry({
				token: `${expiredHeader}.${expiredBody}.sig`,
				isAutoRefresh: true,
				isAuthRequired: true,
				nowSeconds: 2000,
			}),
		).toBe("relogin");
	});

	test("loadUiHtml and loadErrorHtml are $-safe and registerUiApp injects BASE_URL into ui://nogoo9/app", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "nocrd-ui-inject-"));
		mkdirSync(join(tempDir, "ui"), { recursive: true });
		writeFileSync(
			join(tempDir, "ui", "index.html"),
			"<!DOCTYPE html><html><head><title>Default</title></head><body>$&</body></html>",
		);
		writeFileSync(
			join(tempDir, "ui", "error.html"),
			"<!DOCTYPE html><html><head><title>Error</title></head><body>$&</body></html>",
		);

		process.env.UI_ENABLED = "true";
		process.env.BASE_URL = "/subpath-gw";
		process.env.UI_TITLE = "Team $& $' $1 $$ <Portal>";
		process.env.UI_SUBTITLE = "Budget $100 $&";

		const uiHtml = loadUiHtml(tempDir, "/subpath-gw");
		expect(uiHtml).toContain(
			"<title>Team $&amp; $&#39; $1 $$ &lt;Portal&gt;</title>",
		);
		expect(uiHtml).toContain('window.__NOCR_BASE_URL__ = "/subpath-gw"');
		expect(uiHtml).toContain('"subtitle":"Budget $100 $&"');

		const errHtml = loadErrorHtml(tempDir, "/subpath-gw");
		expect(errHtml).toContain('window.__NOCR_BASE_URL__ = "/subpath-gw"');
		expect(errHtml).toContain("<body>$&</body>");

		const server = new McpServer({ name: "ui-test", version: "1.0.0" });
		registerUiApp(server, tempDir);
		const registeredResources = (server as any)._registeredResources;
		const appResource = registeredResources?.["ui://nogoo9/app"];
		expect(appResource).toBeDefined();
		const readResult = await appResource.readCallback(
			new URL("ui://nogoo9/app"),
			{},
		);
		expect(readResult.contents[0].text).toContain(
			'window.__NOCR_BASE_URL__ = "/subpath-gw"',
		);
	});

	test("resolvePostLoginRedirect checks mintGatewaySession under auth, attaches ?token= on /route/ only when nocr_has_refresh is absent, and prevents redirect loops on failure", async () => {
		fakeOidc = await createFakeOidc({ clientId: "ui-client" });

		process.env.AUTH_ENABLED = "true";
		process.env.BASE_URL = "/nocr";
		process.env.JWKS_URI = fakeOidc.jwksUrl;
		process.env.AUTH_ISSUER = fakeOidc.issuer;
		process.env.OAUTH_CLIENT_ID = "ui-client";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.PROXY_SESSION_SECRET = "test-ui-postlogin-secret-32b";

		const fakeK8s = createFakeK8s();
		app = await createTestApp(fakeK8s.context, {
			sessionSecret: process.env.PROXY_SESSION_SECRET,
		});
		const serverAddress = await app.listen({ port: 0, host: "127.0.0.1" });

		const gatewayFetch: FetchLike = (input, init) => {
			const rawUrl = typeof input === "string" ? input : input.toString();
			const targetUrl = rawUrl.startsWith("/")
				? `${serverAddress}${rawUrl}`
				: rawUrl;
			return fetch(targetUrl, init);
		};

		const validJwt = await fakeOidc.signJwt({
			sub: "alice",
			aud: "ui-client",
		});
		const expiredJwt = await fakeOidc.signJwt(
			{ sub: "alice", aud: "ui-client" },
			{ expiresInSeconds: -120 },
		);

		// 1. hasRefreshStored=true -> /permissions succeeds, redirects to /route/ WITHOUT ?token=
		const withRefresh = await resolvePostLoginRedirect({
			pendingRedirect: "/nocr/route/ws-1/?tab=term#top",
			isAuthRequired: true,
			activeToken: validJwt,
			basePath: "/nocr",
			hasRefreshStored: true,
			origin: serverAddress,
			fetchFn: gatewayFetch,
		});
		expect(withRefresh).toEqual({
			ok: true,
			redirectTarget: "/nocr/route/ws-1/?tab=term#top",
		});

		// 2. hasRefreshStored=false (non-refresh_token IdP or manual token) -> attaches ?token= on /route/
		const withoutRefresh = await resolvePostLoginRedirect({
			pendingRedirect: "/nocr/route/ws-1/?tab=term#top",
			isAuthRequired: true,
			activeToken: validJwt,
			basePath: "/nocr",
			hasRefreshStored: false,
			origin: serverAddress,
			fetchFn: gatewayFetch,
		});
		expect(withoutRefresh).toEqual({
			ok: true,
			redirectTarget: `/nocr/route/ws-1/?tab=term&token=${encodeURIComponent(validJwt)}#top`,
		});

		// 3. Non-/route/ pendingRedirect NEVER receives ?token= even when hasRefreshStored=false
		const nonRoute = await resolvePostLoginRedirect({
			pendingRedirect: "/nocr/ui?panel=settings#top",
			isAuthRequired: true,
			activeToken: validJwt,
			basePath: "/nocr",
			hasRefreshStored: false,
			origin: serverAddress,
			fetchFn: gatewayFetch,
		});
		expect(nonRoute).toEqual({
			ok: true,
			redirectTarget: "/nocr/ui?panel=settings#top",
		});

		// 4. mintGatewaySession failure (401 on /permissions) must fail cleanly instead of looping
		const mintFailed = await resolvePostLoginRedirect({
			pendingRedirect: "/nocr/route/ws-1/",
			isAuthRequired: true,
			activeToken: expiredJwt,
			basePath: "/nocr",
			hasRefreshStored: false,
			origin: serverAddress,
			fetchFn: gatewayFetch,
		});
		expect(mintFailed.ok).toBe(false);
		if (!mintFailed.ok) {
			expect(mintFailed.reason).toBe("session-mint-failed");
			expect(mintFailed.error).toContain("gateway session");
		}

		// 5. Unsafe redirect URI is rejected
		const unsafe = await resolvePostLoginRedirect({
			pendingRedirect: "https://evil.example/phish",
			isAuthRequired: true,
			activeToken: validJwt,
			basePath: "/nocr",
			hasRefreshStored: false,
			origin: serverAddress,
			fetchFn: gatewayFetch,
		});
		expect(unsafe).toEqual({ ok: false, reason: "unsafe" });
	});
});
