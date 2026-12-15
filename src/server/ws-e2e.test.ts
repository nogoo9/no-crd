import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { ANNOTATION_KEYS } from "~/config/index.js";
import {
	_resetJwksCacheForTesting,
	_resetSessionKeyForTesting,
	createSessionCookie,
	encryptRefreshToken,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { createFakeK8s, createFakeOidc } from "~/test-utils/index.js";
import { _resetRefreshCachesForTesting } from "./auth.js";
import { createFastifyApp, resetMcpServer } from "./index.js";
import { signHs256Jwt } from "./test-helpers.js";
import { redactUpgradeRequestForLog } from "./ws-proxy.js";

const isBun = typeof process !== "undefined" && Boolean(process.versions?.bun);
const JWT_SECRET = "test-ws-e2e-hs256-secret-32chars!!";
const SESS_SECRET = "test-ws-e2e-session-secret-32byte";

class MockUpgradeSocket extends EventEmitter {
	chunks: Buffer[] = [];
	written: string[] = [];
	destroyed = false;
	closed = false;

	get rawBuffer(): Buffer {
		return Buffer.concat(this.chunks);
	}

	write(chunk: any) {
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		this.chunks.push(buf);
		this.written.push(buf.toString("utf8"));
		return true;
	}

	destroy() {
		if (!this.destroyed) {
			this.destroyed = true;
			this.closed = true;
			this.emit("close");
		}
	}

	setNoDelay() {}
	pause() {}
	resume() {}
}

describe("BFF WebSocket End-to-End Tests with Real WebSocket Client & Server", () => {
	let upstreamServer: http.Server;
	let wssUpstream: WebSocketServer;
	let upstreamPort: number;
	let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
	let bffApp: any;
	let bffPort: number;

	beforeEach(async () => {
		delete process.env.BASE_URL;
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.AUTH_ROLES_JSONPATH;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.JWT_SECRET;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.JWKS_URI;
		delete process.env.AUTH_ISSUER;
		delete process.env.OAUTH_SERVER_TOKEN_URL;
		delete process.env.TRUST_PROXY;
		process.env.AUTH_ENABLED = "false";
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();

		upstreamServer = http.createServer();
		wssUpstream = new WebSocketServer({
			server: upstreamServer,
			perMessageDeflate: false,
			handleProtocols: (protocols: Set<string> | string[]) => {
				const protoSet = Array.isArray(protocols)
					? new Set(protocols)
					: protocols;
				if (protoSet.has("tty")) return "tty";
				if (protoSet.has("vnc")) return "vnc";
				return Array.from(protoSet)[0] || false;
			},
		});

		wssUpstream.on("connection", (ws: any, req: http.IncomingMessage) => {
			lastUpstreamHeaders = req.headers;
			ws.on("message", (msg: any, isBinary: boolean) => {
				const str = msg.toString();
				if (str === "ping-ttyd") {
					ws.send("pong-ttyd");
				} else if (isBinary) {
					ws.send(msg, { binary: true });
				} else {
					ws.send(`echo:${str}`);
				}
			});
		});

		await new Promise<void>((resolve) =>
			upstreamServer.listen(0, "127.0.0.1", () => resolve()),
		);
		upstreamPort = (upstreamServer.address() as any).port;

		const fakeK8s = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-pod-1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "e2e-ws-sandbox",
							"nogoo9/user-sub": "test-user-123",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
							[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth,inject-headers",
						},
					},
					status: {
						phase: "Running",
						podIP: "127.0.0.1",
					},
				},
			],
		});

		await resetMcpServer(undefined, false, fakeK8s.context);
		bffApp = await createFastifyApp();
		await bffApp.listen({ port: 0, host: "127.0.0.1" });
		bffPort = (bffApp.server.address() as any).port;
	});

	afterEach(async () => {
		if (wssUpstream) {
			for (const client of wssUpstream.clients) {
				client.terminate();
			}
			wssUpstream.close();
		}
		if (upstreamServer) {
			(upstreamServer as any).closeAllConnections?.();
			await new Promise<void>((resolve) =>
				upstreamServer.close(() => resolve()),
			);
		}
		if (bffApp) {
			(bffApp.server as any)?.closeAllConnections?.();
			await bffApp.close();
		}
		await resetMcpServer();
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();
		delete process.env.BASE_URL;
		delete process.env.AUTH_ENABLED;
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.AUTH_ROLES_JSONPATH;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.JWT_SECRET;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.JWKS_URI;
		delete process.env.AUTH_ISSUER;
		delete process.env.OAUTH_SERVER_TOKEN_URL;
		delete process.env.TRUST_PROXY;
	});

	test.skipIf(isBun)(
		"Real WebSocket client connects through BFF proxy with tty subprotocol",
		async () => {
			const wsUrl = `ws://127.0.0.1:${bffPort}/route/e2e-ws-sandbox/ws`;
			const client = new WebSocket(wsUrl, ["tty"]);

			const receivedMessages: string[] = [];

			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(
					() => reject(new Error("WebSocket test timed out")),
					5000,
				);

				client.on("open", () => {
					client.send("ping-ttyd");
				});

				client.on("message", (data: any) => {
					receivedMessages.push(data.toString());
					if (data.toString() === "pong-ttyd") {
						clearTimeout(timeout);
						client.close();
						resolve();
					}
				});

				client.on("error", (err: any) => {
					clearTimeout(timeout);
					reject(err);
				});

				client.on("close", (code: number, reason: any) => {
					if (code !== 1000 && code !== 1005) {
						clearTimeout(timeout);
						reject(
							new Error(
								`WebSocket closed unexpectedly with code ${code}: ${reason}`,
							),
						);
					}
				});
			});

			expect(client.protocol).toBe("tty");
			expect(receivedMessages).toContain("pong-ttyd");
		},
	);

	test.skipIf(isBun)(
		"Real WebSocket client handles binary frame transmission through BFF proxy without corruption",
		async () => {
			const wsUrl = `ws://127.0.0.1:${bffPort}/route/e2e-ws-sandbox/ws`;
			const client = new WebSocket(wsUrl, ["tty"]);

			const binaryBuffer = Buffer.from([
				0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0xfe,
			]);
			let echoedBinary: Buffer | null = null;

			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(
					() => reject(new Error("Binary WebSocket test timed out")),
					5000,
				);

				client.on("open", () => {
					client.send(binaryBuffer);
				});

				client.on("message", (data: any) => {
					echoedBinary = Buffer.from(data);
					clearTimeout(timeout);
					client.close();
					resolve();
				});

				client.on("error", (err: any) => {
					clearTimeout(timeout);
					reject(err);
				});
			});

			expect(echoedBinary).not.toBeNull();
			expect(Buffer.compare(echoedBinary!, binaryBuffer)).toBe(0);
		},
	);

	test.skipIf(isBun)(
		"Real WebSocket client connects through BFF proxy when BASE_URL prefix is set",
		async () => {
			process.env.BASE_URL = "/nocr";
			if (bffApp) await bffApp.close();

			const fakeBase = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "ws-pod-1",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "e2e-ws-sandbox",
								"nogoo9/user-sub": "test-user-123",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth",
							},
						},
						status: {
							phase: "Running",
							podIP: "127.0.0.1",
						},
					},
				],
			});

			await resetMcpServer(undefined, false, fakeBase.context);
			bffApp = await createFastifyApp();
			await bffApp.listen({ port: 0, host: "127.0.0.1" });
			bffPort = (bffApp.server.address() as any).port;

			const wsUrl = `ws://127.0.0.1:${bffPort}/nocr/route/e2e-ws-sandbox/ws`;
			const client = new WebSocket(wsUrl, ["tty"]);

			let received = "";
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(
					() => reject(new Error("BASE_URL WebSocket test timed out")),
					5000,
				);

				client.on("open", () => {
					client.send("hello-nocr");
				});

				client.on("message", (data: any) => {
					received = data.toString();
					clearTimeout(timeout);
					client.close();
					resolve();
				});

				client.on("error", (err: any) => {
					clearTimeout(timeout);
					reject(err);
				});
			});

			expect(received).toBe("echo:hello-nocr");
		},
	);

	describe("WS Proxy Security Parity (Bun + Node)", () => {
		async function dispatchUpgrade(
			app: any,
			url: string,
			headers: Record<string, string>,
			remoteAddress?: string,
			head: Buffer = Buffer.alloc(0),
		): Promise<MockUpgradeSocket> {
			const sock = new MockUpgradeSocket();
			const fakeReq = {
				url,
				method: "GET",
				httpVersion: "1.1",
				headers: {
					upgrade: "websocket",
					connection: "Upgrade",
					"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
					"sec-websocket-version": "13",
					...headers,
				},
				socket: { encrypted: false, remoteAddress },
			};
			app.server.emit("upgrade", fakeReq, sock, head);
			await new Promise<void>((resolve) => {
				const start = Date.now();
				const check = () => {
					if (
						sock.closed ||
						sock.written.length > 0 ||
						Date.now() - start > 1500
					) {
						resolve();
					} else {
						setTimeout(check, 10);
					}
				};
				check();
			});
			return sock;
		}

		test("enforces nocr_sess, auth-require-token 401, AUTH_ADMIN_USERS, AUTH_ROLES_JSONPATH, api.method, path traversal, CRLF, and header/cookie scrubbing", async () => {
			if (bffApp) {
				await bffApp.close();
				bffApp = null;
			}
			_resetSessionKeyForTesting();

			process.env.AUTH_ENABLED = "true";
			process.env.JWT_VERIFICATION_REQUIRED = "true";
			process.env.JWT_SECRET = JWT_SECRET;
			process.env.PROXY_SESSION_SECRET = SESS_SECRET;
			process.env.AUTH_ADMIN_USERS = "ops-whitelist";
			process.env.AUTH_ROLES_JSONPATH = "$['https://example.com/roles']";
			process.env.AUTH_REQUIRED_READ_ROLE = "";

			const requireToken = "false";
			const apiUpstream = http.createServer((_req, res) => res.end());
			const wsApi = new WebSocketServer({
				server: apiUpstream,
				perMessageDeflate: false,
			});
			let recordedApiHeaders: http.IncomingHttpHeaders = {};
			let recordedApiUrl = "";
			wsApi.on("connection", (_ws: any, req: http.IncomingMessage) => {
				recordedApiHeaders = req.headers;
				recordedApiUrl = req.url || "";
			});
			await new Promise<void>((r) =>
				apiUpstream.listen(0, "127.0.0.1", () => r()),
			);
			const apiPort = (apiUpstream.address() as any).port;

			const fakeSec = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "ws-pod-sec",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "ws-sec",
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
								[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: requireToken,
								"nogoo9/api.term.port": String(apiPort),
								"nogoo9/api.term.path": "/term",
								"nogoo9/api.term.method": "GET",
								"nogoo9/api.term.visibility": "role:ws-operator",
								"nogoo9/api.stats.port": String(upstreamPort),
								"nogoo9/api.stats.path": "/stats",
								"nogoo9/api.stats.visibility": "admin",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			await resetMcpServer(undefined, false, fakeSec.context);
			bffApp = await createFastifyApp({ skipSessionKeyResolution: true });
			const key = await resolveSessionSecret(null, "nogoo9");

			try {
				// 1. CRLF in URL -> 400 Bad Request
				const crlfSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-sec/ws\r\nEvil: 1",
					{},
				);
				expect(crlfSock.written.join("")).toContain("HTTP/1.1 400");

				// 2. Encoded traversal -> 403 Forbidden
				const travSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-sec/%2e%2e/secret",
					{},
				);
				expect(travSock.written.join("")).toContain("HTTP/1.1 403");

				// 3. auth-require-token=true with nocr_sess (no raw token) -> 401 Unauthorized
				await fakeSec.coreApi.patchNamespacedPod({
					name: "ws-pod-sec",
					namespace: "nogoo9",
					body: {
						metadata: {
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: "true",
							},
						},
					},
				});
				const sessCookie = createSessionCookie(
					{
						sub: "owner-1",
						scope: "nogoo9:read",
						"https://example.com/roles": ["ws-operator"],
					},
					key,
					1800,
					"$.sub",
					"$['https://example.com/roles']",
				);
				const reqTokSock = await dispatchUpgrade(bffApp, "/route/ws-sec/ws", {
					cookie: `nocr_sess=${sessCookie}`,
				});
				expect(reqTokSock.written.join("")).toContain("HTTP/1.1 401");

				// 4. nocr_sess when auth-require-token=false connects, matches custom role via AUTH_ROLES_JSONPATH, and scrubs spoofed headers/cookies
				await fakeSec.coreApi.patchNamespacedPod({
					name: "ws-pod-sec",
					namespace: "nogoo9",
					body: {
						metadata: {
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: "false",
							},
						},
					},
				});
				const okSessSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-sec/term/shell",
					{
						cookie: `nocr_sess=${sessCookie}; nocr_refresh=secret; app_cookie=yes`,
						"x-user-sub": "spoofed-user",
						"x-user-roles": "admin",
						"x-workspace-jwt": "spoofed-jwt",
						authorization: "Basic ZmFrZQ==",
					},
				);
				expect(okSessSock.written.join("")).toContain(
					"101 Switching Protocols",
				);
				expect(recordedApiUrl).toBe("/shell");
				expect(recordedApiHeaders["x-user-sub"]).toBe("owner-1");
				expect(recordedApiHeaders["x-user-roles"]).toBe("ws-operator");
				expect(recordedApiHeaders["x-workspace-jwt"]).toBeUndefined();
				expect(recordedApiHeaders.authorization).toBeUndefined();
				expect(recordedApiHeaders.cookie).toBe("app_cookie=yes");
				okSessSock.destroy();

				// 5. AUTH_ADMIN_USERS whitelist bypasses ownership on admin visibility routes while private remains owner-only
				const opsJwt = signHs256Jwt(
					{
						sub: "ops-whitelist",
						aud: "http://localhost",
						scope: "nogoo9:read",
						exp: Math.floor(Date.now() / 1000) + 600,
					},
					JWT_SECRET,
				);
				const deniedPrivateSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-sec/ws",
					{
						authorization: `Bearer ${opsJwt}`,
					},
				);
				expect(deniedPrivateSock.written.join("")).toContain("HTTP/1.1 403");

				const adminSock = await dispatchUpgrade(bffApp, "/route/ws-sec/stats", {
					authorization: `Bearer ${opsJwt}`,
				});
				expect(adminSock.written.join("")).toContain("101 Switching Protocols");
				expect(lastUpstreamHeaders["x-user-sub"]).toBe("ops-whitelist");
				adminSock.destroy();
			} finally {
				for (const client of wsApi.clients) {
					client.terminate();
				}
				wsApi.close();
				(apiUpstream as any).closeAllConnections?.();
				await new Promise<void>((r) => apiUpstream.close(() => r()));
			}
		});

		test("redactUpgradeRequestForLog redacts Authorization, x-workspace-jwt, and Cookie headers", () => {
			const raw = [
				"GET /ws HTTP/1.1",
				"Host: 10.0.0.5:3000",
				"Authorization: Bearer super-secret-jwt",
				"x-workspace-jwt: super-secret-jwt",
				"Cookie: nocr_sess=abc; app=1",
				"x-user-sub: user-1",
				"",
				"",
			].join("\r\n");

			const redacted = redactUpgradeRequestForLog(raw);
			expect(redacted).not.toContain("super-secret-jwt");
			expect(redacted).not.toContain("nocr_sess=abc");
			expect(redacted).toContain("Authorization: [REDACTED]");
			expect(redacted).toContain("x-workspace-jwt: [REDACTED]");
			expect(redacted).toContain("Cookie: [REDACTED]");
			expect(redacted).toContain("x-user-sub: user-1");
		});

		test("C4 & C5: WS proxy handles expired nocr_token fallback to nocr_sess, auth-require-token refresh via FakeOidc, no-auth header exclusion, and TRUST_PROXY spoofing", async () => {
			if (bffApp) {
				await bffApp.close();
				bffApp = null;
			}
			_resetSessionKeyForTesting();
			_resetRefreshCachesForTesting();
			_resetJwksCacheForTesting();

			const oidc = await createFakeOidc({
				singleUseRefreshTokens: true,
				rotateRefreshTokens: true,
			});

			process.env.AUTH_ENABLED = "true";
			process.env.JWT_VERIFICATION_REQUIRED = "true";
			process.env.JWKS_URI = oidc.jwksUrl;
			process.env.AUTH_ISSUER = oidc.issuer;
			process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
			process.env.PROXY_SESSION_SECRET = SESS_SECRET;
			process.env.AUTH_REQUIRED_READ_ROLE = "";
			process.env.AUTH_REQUIRED_READ_SCOPE = "";
			process.env.TRUST_PROXY = "loopback";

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
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
					{
						metadata: {
							name: "ws-req-tok",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "ws-req-tok",
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
								[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: "true",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
					{
						metadata: {
							name: "ws-noauth",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "ws-noauth",
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			try {
				await resetMcpServer(undefined, false, fake.context);
				bffApp = await createFastifyApp({
					skipSessionKeyResolution: true,
					trustProxy: "loopback",
				});
				const key = await resolveSessionSecret(null, "nogoo9");

				const sessCookie = createSessionCookie(
					{ sub: "owner-1", scope: "nogoo9:read" },
					key,
					1800,
				);
				const expiredJwt = await oidc.signJwt(
					{ sub: "owner-1", aud: "http://localhost" },
					{ expiresInSeconds: -30 },
				);

				// 1. Expired nocr_token does NOT block valid nocr_sess on WS upgrade
				lastUpstreamHeaders = {};
				const fallbackSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-auth/ws",
					{
						host: "localhost",
						cookie: `nocr_token=${expiredJwt}; nocr_sess=${sessCookie}`,
					},
					"127.0.0.1",
				);
				expect(fallbackSock.written.join("")).toContain(
					"101 Switching Protocols",
				);
				expect(lastUpstreamHeaders["x-user-sub"]).toBe("owner-1");
				expect(lastUpstreamHeaders.authorization).toBeUndefined();
				fallbackSock.destroy();

				// 2. auth-require-token="true" on WS upgrade with nocr_sess + nocr_refresh refreshes via FakeOidc
				const issued = await oidc.issueSession({
					sub: "owner-1",
					aud: "http://localhost",
				});
				const encRt = encryptRefreshToken(issued.refreshToken, key);
				lastUpstreamHeaders = {};
				const reqTokSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-req-tok/ws",
					{
						host: "localhost",
						cookie: `nocr_sess=${sessCookie}; nocr_refresh=${encRt}`,
					},
					"127.0.0.1",
				);
				expect(reqTokSock.written.join("")).toContain(
					"101 Switching Protocols",
				);
				expect(lastUpstreamHeaders["x-user-sub"]).toBe("owner-1");
				expect(lastUpstreamHeaders.authorization).toMatch(/^Bearer /);
				expect(lastUpstreamHeaders["x-workspace-jwt"]).toBeTruthy();
				expect(
					oidc.requests.filter((r) => r.pathname === "/token"),
				).toHaveLength(1);
				reqTokSock.destroy();

				// 3. TRUST_PROXY="loopback" prevents untrusted remoteAddress from spoofing X-Forwarded-Host
				const validLocalJwt = await oidc.signJwt({
					sub: "owner-1",
					aud: "http://localhost",
				});
				const spoofedWsSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-auth/ws",
					{
						host: "localhost",
						"x-forwarded-host": "evil.attacker.com",
						authorization: `Bearer ${validLocalJwt}`,
					},
					"192.0.2.50",
				);
				expect(spoofedWsSock.written.join("")).toContain(
					"101 Switching Protocols",
				);
				spoofedWsSock.destroy();

				const evilAudJwt = await oidc.signJwt({
					sub: "owner-1",
					aud: "http://evil.attacker.com",
				});
				const evilAudWsSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-auth/ws",
					{
						host: "localhost",
						"x-forwarded-host": "evil.attacker.com",
						authorization: `Bearer ${evilAudJwt}`,
					},
					"192.0.2.50",
				);
				expect(evilAudWsSock.written.join("")).toContain("HTTP/1.1 401");
				evilAudWsSock.destroy();

				// 4. no-auth workspace on WS upgrade NEVER receives identity or credential headers
				lastUpstreamHeaders = {};
				const noAuthSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-noauth/ws",
					{
						host: "localhost",
						authorization: `Bearer ${validLocalJwt}`,
						"x-user-sub": "spoofed",
						"x-workspace-jwt": "spoofed",
					},
					"127.0.0.1",
				);
				expect(noAuthSock.written.join("")).toContain(
					"101 Switching Protocols",
				);
				expect(lastUpstreamHeaders["x-user-sub"]).toBeUndefined();
				expect(lastUpstreamHeaders["x-workspace-jwt"]).toBeUndefined();
				expect(lastUpstreamHeaders.authorization).toBeUndefined();
				noAuthSock.destroy();

				// 5. Unauthorized nocr_sess + nocr_refresh returns 403 BEFORE calling FakeOidc /token
				const bobSess = createSessionCookie({ sub: "bob" }, key, 1800);
				const bobIssued = await oidc.issueSession({
					sub: "bob",
					aud: "http://localhost",
				});
				const bobEncRt = encryptRefreshToken(bobIssued.refreshToken, key);
				const tokenCallsBefore = oidc.requests.filter(
					(r) => r.pathname === "/token",
				).length;
				const bobForbiddenSock = await dispatchUpgrade(
					bffApp,
					"/route/ws-req-tok/ws",
					{
						host: "localhost",
						cookie: `nocr_token=${expiredJwt}; nocr_sess=${bobSess}; nocr_refresh=${bobEncRt}`,
					},
					"127.0.0.1",
				);
				expect(bobForbiddenSock.rawBuffer.toString("utf8")).toContain(
					"HTTP/1.1 403",
				);
				expect(
					oidc.requests.filter((r) => r.pathname === "/token"),
				).toHaveLength(tokenCallsBefore);
				bobForbiddenSock.destroy();
			} finally {
				await oidc.close();
			}
		});

		test("writes pipelined head buffer exactly once, rejects NaN api.port cleanly, enforces BASE_URL and WS method", async () => {
			if (bffApp) {
				await bffApp.close();
				bffApp = null;
			}
			_resetSessionKeyForTesting();
			process.env.AUTH_ENABLED = "false";
			process.env.BASE_URL = "/nocr";

			const receivedChunks: Buffer[] = [];
			const rawTcpServer = net.createServer((sock) => {
				sock.on("data", (chunk) => {
					receivedChunks.push(chunk);
					if (Buffer.concat(receivedChunks).includes("\r\n\r\n")) {
						sock.write(
							"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
						);
					}
				});
			});
			await new Promise<void>((r) =>
				rawTcpServer.listen(0, "127.0.0.1", () => r()),
			);
			const rawTcpPort = (rawTcpServer.address() as any).port;

			const fake = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "ws-head-pod",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "ws-head",
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(rawTcpPort),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth",
								"nogoo9/api.bad.port": "not-a-port",
								"nogoo9/api.bad.path": "/bad",
								"nogoo9/api.wsapi.port": String(rawTcpPort),
								"nogoo9/api.wsapi.path": "/wsapi",
								"nogoo9/api.wsapi.method": "WS",
								"nogoo9/api.postonly.port": String(rawTcpPort),
								"nogoo9/api.postonly.path": "/postonly",
								"nogoo9/api.postonly.method": "POST",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			try {
				await resetMcpServer(undefined, false, fake.context);
				bffApp = await createFastifyApp({ skipSessionKeyResolution: true });

				// 1. Non-empty head buffer sent exactly once
				const headSock = await dispatchUpgrade(
					bffApp,
					"/nocr/route/ws-head/wsapi",
					{ host: "localhost" },
					"127.0.0.1",
					Buffer.from("PIPELINED-HEAD-DATA"),
				);
				await new Promise((r) => setTimeout(r, 50));
				const totalPayload = Buffer.concat(receivedChunks).toString("utf8");
				const occurrences =
					totalPayload.split("PIPELINED-HEAD-DATA").length - 1;
				expect(occurrences).toBe(1);
				expect(headSock.rawBuffer.toString("utf8")).toContain(
					"101 Switching Protocols",
				);
				headSock.destroy();

				// 2. BASE_URL enforced (unprefixed /route/..., /nocr-evil/route/..., /nocr/route, and /unknown rejected with 404 without hanging)
				for (const badPath of [
					"/route/ws-head/wsapi",
					"/nocr-evil/route/ws-head/wsapi",
					"/nocr/route",
					"/unknown",
				]) {
					const badPathSock = await dispatchUpgrade(bffApp, badPath, {
						host: "localhost",
					});
					expect(badPathSock.rawBuffer.toString("utf8")).toContain(
						"HTTP/1.1 404",
					);
					expect(badPathSock.destroyed).toBe(true);
				}

				// 3. Invalid NaN port rejected cleanly with 502 Bad Gateway
				const badPortSock = await dispatchUpgrade(
					bffApp,
					"/nocr/route/ws-head/bad",
					{ host: "localhost" },
				);
				expect(badPortSock.rawBuffer.toString("utf8")).toContain(
					"HTTP/1.1 502",
				);

				// 4. POST-only API rejects WS upgrade with 405 Method Not Allowed
				const postMethodSock = await dispatchUpgrade(
					bffApp,
					"/nocr/route/ws-head/postonly",
					{ host: "localhost" },
				);
				expect(postMethodSock.rawBuffer.toString("utf8")).toContain(
					"HTTP/1.1 405",
				);
			} finally {
				(rawTcpServer as any).closeAllConnections?.();
				await new Promise<void>((r) => rawTcpServer.close(() => r()));
			}
		});

		test("attaches rotated Set-Cookie headers to non-101 upstream responses and aborts before net.connect when client socket is already destroyed", async () => {
			if (bffApp) {
				await bffApp.close();
				bffApp = null;
			}
			_resetSessionKeyForTesting();
			_resetRefreshCachesForTesting();
			_resetJwksCacheForTesting();

			const oidc = await createFakeOidc({
				singleUseRefreshTokens: true,
				rotateRefreshTokens: true,
			});

			process.env.AUTH_ENABLED = "true";
			process.env.JWT_VERIFICATION_REQUIRED = "true";
			process.env.JWKS_URI = oidc.jwksUrl;
			process.env.AUTH_ISSUER = oidc.issuer;
			process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
			process.env.PROXY_SESSION_SECRET = SESS_SECRET;
			process.env.AUTH_REQUIRED_READ_ROLE = "";
			process.env.AUTH_REQUIRED_READ_SCOPE = "";

			let tcpConnections = 0;
			const non101Server = net.createServer((sock) => {
				tcpConnections += 1;
				sock.on("data", () => {
					sock.write(
						"HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\nConnection: close\r\n\r\nforbidden",
					);
					sock.end();
				});
			});
			await new Promise<void>((r) =>
				non101Server.listen(0, "127.0.0.1", () => r()),
			);
			const non101Port = (non101Server.address() as any).port;

			const fake = createFakeK8s({
				defaultNamespace: "nogoo9",
				pods: [
					{
						metadata: {
							name: "ws-non101-pod",
							namespace: "nogoo9",
							labels: {
								"nogoo9/type": "workspace",
								"nogoo9/managed-by": "nogoo9-spawner",
								"nogoo9/workspace-id": "ws-non101",
								"nogoo9/user-sub": "owner-1",
							},
							annotations: {
								[ANNOTATION_KEYS.WORKSPACE_PORT]: String(non101Port),
								[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
								[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: "true",
							},
						},
						status: { phase: "Running", podIP: "127.0.0.1" },
					},
				],
			});

			try {
				await resetMcpServer(undefined, false, fake.context);
				bffApp = await createFastifyApp({ skipSessionKeyResolution: true });
				const key = await resolveSessionSecret(null, "nogoo9");

				const sessCookie = createSessionCookie(
					{ sub: "owner-1", scope: "nogoo9:read" },
					key,
					1800,
				);
				const issued = await oidc.issueSession({
					sub: "owner-1",
					aud: "http://localhost",
				});
				const encRt = encryptRefreshToken(issued.refreshToken, key);

				const non101Sock = await dispatchUpgrade(
					bffApp,
					"/route/ws-non101/ws",
					{
						host: "localhost",
						cookie: `nocr_sess=${sessCookie}; nocr_refresh=${encRt}`,
					},
					"127.0.0.1",
				);
				const rawResp = non101Sock.rawBuffer.toString("utf8");
				expect(rawResp).toContain("HTTP/1.1 403 Forbidden");
				expect(rawResp).toContain("Set-Cookie: nocr_sess=");
				expect(rawResp).toContain("Set-Cookie: nocr_refresh=");
				expect(rawResp).toContain("Set-Cookie: nocr_token=");
				expect(tcpConnections).toBe(1);
				non101Sock.destroy();

				// Destroy socket immediately while async K8s/OIDC resolution is pending -> no stray net.connect
				const issued2 = await oidc.issueSession({
					sub: "owner-1",
					aud: "http://localhost",
				});
				const encRt2 = encryptRefreshToken(issued2.refreshToken, key);
				const destroyedSock = new MockUpgradeSocket();
				bffApp.server.emit(
					"upgrade",
					{
						url: "/route/ws-non101/ws",
						method: "GET",
						httpVersion: "1.1",
						headers: {
							host: "localhost",
							upgrade: "websocket",
							connection: "Upgrade",
							"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
							"sec-websocket-version": "13",
							cookie: `nocr_sess=${sessCookie}; nocr_refresh=${encRt2}`,
						},
						socket: { encrypted: false, remoteAddress: "127.0.0.1" },
					},
					destroyedSock,
					Buffer.alloc(0),
				);
				destroyedSock.destroy();
				await new Promise((r) => setTimeout(r, 80));
				expect(tcpConnections).toBe(1);
			} finally {
				(non101Server as any).closeAllConnections?.();
				await new Promise<void>((r) => non101Server.close(() => r()));
				await oidc.close();
			}
		});
	});
});
