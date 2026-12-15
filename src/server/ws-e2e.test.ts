import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import http from "node:http";
// @ts-expect-error
import { WebSocket, WebSocketServer } from "ws";
import { ANNOTATION_KEYS } from "~/config/index.js";
import {
	_resetSessionKeyForTesting,
	createSessionCookie,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { createFastifyApp, resetMcpServer } from "./index.js";
import { createMockK8sContext, signHs256Jwt } from "./test-helpers.js";
import { redactUpgradeRequestForLog } from "./ws-proxy.js";

const isBun = typeof process !== "undefined" && Boolean(process.versions?.bun);
const JWT_SECRET = "test-ws-e2e-hs256-secret-32chars!!";
const SESS_SECRET = "test-ws-e2e-session-secret-32byte";

class MockUpgradeSocket extends EventEmitter {
	written: string[] = [];
	destroyed = false;
	closed = false;

	write(chunk: any) {
		this.written.push(
			Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk),
		);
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
		process.env.AUTH_ENABLED = "false";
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

		const mockK8sContext = {
			coreApi: {
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "ws-pod-1",
								labels: {
									"nogoo9/type": "workspace",
									"nogoo9/workspace-id": "e2e-ws-sandbox",
									"nogoo9/user-sub": "test-user-123",
								},
								annotations: {
									[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
									[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]:
										"no-auth,inject-headers",
								},
							},
							status: {
								phase: "Running",
								podIP: "127.0.0.1",
							},
						},
					],
				}),
			},
		};

		await resetMcpServer(undefined, false, mockK8sContext as any);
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

			const mockK8sContext = {
				coreApi: {
					listNamespacedPod: async () => ({
						items: [
							{
								metadata: {
									name: "ws-pod-1",
									labels: {
										"nogoo9/type": "workspace",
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
					}),
				},
			};

			await resetMcpServer(undefined, false, mockK8sContext as any);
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
				socket: { encrypted: false },
			};
			app.server.emit("upgrade", fakeReq, sock, Buffer.alloc(0));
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

			let requireToken = "false";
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

			const k8sCtx = createMockK8sContext({
				listNamespacedPod: async () => ({
					items: [
						{
							metadata: {
								name: "ws-pod-sec",
								labels: {
									"nogoo9/type": "workspace",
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
				}),
			});

			await resetMcpServer(undefined, false, k8sCtx);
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
				requireToken = "true";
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
				requireToken = "false";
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
	});
});
