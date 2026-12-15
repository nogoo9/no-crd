import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { ANNOTATION_KEYS } from "~/config/index.js";
import {
	_resetJwksCacheForTesting,
	_resetSessionKeyForTesting,
	createSessionCookie,
	decryptRefreshToken,
	encryptRefreshToken,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { _resetRefreshCachesForTesting } from "~/server/auth.js";
import { createFastifyApp, resetMcpServer } from "~/server/index.js";
import { restoreEnv, saveEnv } from "~/server/test-helpers.js";
import {
	createFakeK8s,
	createFakeOidc,
	signHs256Jwt,
} from "~/test-utils/index.js";

const JWT_SECRET = "node-e2e-ws-hs256-secret-32chars!!";
const SESS_SECRET = "node-e2e-ws-session-secret-32bytes!";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"JWT_VERIFICATION_REQUIRED",
	"JWT_SECRET",
	"JWKS_URI",
	"AUTH_ISSUER",
	"OAUTH_SERVER_TOKEN_URL",
	"PROXY_SESSION_SECRET",
	"BASE_URL",
	"TRUST_PROXY",
	"AUTH_ADMIN_USERS",
	"AUTH_ADMIN_ROLE",
	"AUTH_ROLES_JSONPATH",
	"AUTH_SCOPE_JSONPATH",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"MANAGED_ONLY",
	"PROXY_TIMEOUT",
];

function buildMaskedClientTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	assert.ok(payload.length < 126, "helper supports short frames");
	const maskKey = randomBytes(4);
	const masked = Buffer.alloc(payload.length);
	for (let i = 0; i < payload.length; i++) {
		masked[i] = payload[i]! ^ maskKey[i % 4]!;
	}
	return Buffer.concat([
		Buffer.from([0x81, 0x80 | payload.length]),
		maskKey,
		masked,
	]);
}

function connectWsExpectReject(
	url: string,
	options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders }> {
	return new Promise((resolve, reject) => {
		const client = options?.protocols
			? new WebSocket(url, options.protocols, { headers: options.headers })
			: new WebSocket(url, { headers: options?.headers });
		const timer = setTimeout(() => {
			client.terminate();
			reject(new Error(`Timed out waiting for rejection on ${url}`));
		}, 5000);
		client.on("unexpected-response", (_req, res) => {
			clearTimeout(timer);
			res.resume();
			client.terminate();
			resolve({
				statusCode: res.statusCode ?? 0,
				headers: res.headers,
			});
		});
		client.on("open", () => {
			clearTimeout(timer);
			client.close();
			reject(new Error(`Expected rejection on ${url}, but connection opened`));
		});
		client.on("error", () => {
			// unexpected-response already handles HTTP rejections; ignore follow-up socket close error
		});
	});
}

function connectWsExpectOpen(
	url: string,
	options?: { headers?: Record<string, string>; protocols?: string[] },
): Promise<{
	client: WebSocket;
	upgradeHeaders: http.IncomingHttpHeaders;
}> {
	return new Promise((resolve, reject) => {
		const client = options?.protocols
			? new WebSocket(url, options.protocols, { headers: options.headers })
			: new WebSocket(url, { headers: options?.headers });
		let upgradeHeaders: http.IncomingHttpHeaders = {};
		const timer = setTimeout(() => {
			client.terminate();
			reject(new Error(`Timed out waiting for open on ${url}`));
		}, 5000);
		client.on("upgrade", (res) => {
			upgradeHeaders = res.headers;
		});
		client.on("unexpected-response", (_req, res) => {
			clearTimeout(timer);
			res.resume();
			client.terminate();
			reject(
				new Error(
					`Unexpected HTTP ${res.statusCode} while connecting to ${url}`,
				),
			);
		});
		client.on("open", () => {
			clearTimeout(timer);
			resolve({ client, upgradeHeaders });
		});
		client.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
	});
}

describe("Node.js Real WebSocket E2E (WS-1 through WS-6)", () => {
	let savedEnv: Record<string, string | undefined> = {};
	let upstreamServer: http.Server;
	let wssUpstream: WebSocketServer;
	let upstreamPort = 0;
	let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
	let lastUpstreamUrl = "";
	let receivedMessages: string[] = [];
	let bffApp: any = null;
	let bffPort = 0;

	beforeEach(async () => {
		savedEnv = saveEnv(ENV_KEYS);
		for (const k of ENV_KEYS) {
			delete process.env[k];
		}
		process.env.AUTH_ENABLED = "false";
		process.env.PROXY_SESSION_SECRET = SESS_SECRET;
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();

		lastUpstreamHeaders = {};
		lastUpstreamUrl = "";
		receivedMessages = [];

		upstreamServer = http.createServer((_req, res) => {
			res.writeHead(200);
			res.end("http-upstream");
		});
		wssUpstream = new WebSocketServer({
			server: upstreamServer,
			perMessageDeflate: false,
			handleProtocols: (protocols) => {
				if (protocols.has("tty")) return "tty";
				if (protocols.has("vnc")) return "vnc";
				return Array.from(protocols)[0] || false;
			},
		});
		wssUpstream.on("connection", (ws, req) => {
			lastUpstreamHeaders = req.headers;
			lastUpstreamUrl = req.url || "";
			ws.on("message", (msg, isBinary) => {
				if (isBinary) {
					ws.send(msg, { binary: true });
					return;
				}
				const str = msg.toString("utf8");
				receivedMessages.push(str);
				if (str === "ping-ttyd") {
					ws.send("pong-ttyd");
				} else {
					ws.send(`echo:${str}`);
				}
			});
		});

		await new Promise<void>((resolve) =>
			upstreamServer.listen(0, "127.0.0.1", () => resolve()),
		);
		upstreamPort = (upstreamServer.address() as net.AddressInfo).port;
	});

	afterEach(async () => {
		if (wssUpstream) {
			for (const c of wssUpstream.clients) {
				c.terminate();
			}
			wssUpstream.close();
		}
		if (upstreamServer) {
			upstreamServer.closeAllConnections?.();
			await new Promise<void>((resolve) =>
				upstreamServer.close(() => resolve()),
			);
		}
		if (bffApp) {
			bffApp.server?.closeAllConnections?.();
			await bffApp.close();
			bffApp = null;
		}
		await resetMcpServer();
		_resetRefreshCachesForTesting();
		_resetJwksCacheForTesting();
		_resetSessionKeyForTesting();
		restoreEnv(savedEnv);
	});

	async function startBff(fakeK8s: ReturnType<typeof createFakeK8s>) {
		await resetMcpServer(undefined, false, fakeK8s.context);
		bffApp = await createFastifyApp({ skipSessionKeyResolution: false });
		await bffApp.listen({ port: 0, host: "127.0.0.1" });
		bffPort = (bffApp.server.address() as net.AddressInfo).port;
	}

	test("WS-1: Real ws handshake with tty subprotocol + raw TCP pipelined head frame forwarded exactly once", async () => {
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-pod-1",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-e2e-1",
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
		await startBff(fake);

		// 1. Standard ws client with tty subprotocol
		const { client } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-e2e-1/tty`,
			{ protocols: ["tty"] },
		);
		assert.equal(client.protocol, "tty");
		const reply = await new Promise<string>((resolve, reject) => {
			client.once("message", (d) => resolve(d.toString("utf8")));
			client.once("error", reject);
			client.send("ping-ttyd");
		});
		assert.equal(reply, "pong-ttyd");
		client.close();

		// 2. Raw TCP socket sending HTTP Upgrade + masked WS frame in the SAME TCP write (`head`)
		receivedMessages = [];
		const rawSocket = net.connect(bffPort, "127.0.0.1");
		await new Promise<void>((resolve) => rawSocket.once("connect", resolve));

		const upgradeReq =
			`GET /route/ws-e2e-1/tty HTTP/1.1\r\n` +
			`Host: 127.0.0.1:${bffPort}\r\n` +
			`Upgrade: websocket\r\n` +
			`Connection: Upgrade\r\n` +
			`Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
			`Sec-WebSocket-Version: 13\r\n\r\n`;
		const pipelinedFrame = buildMaskedClientTextFrame("PIPELINED-HEAD-ONCE");

		const receivedChunks: Buffer[] = [];
		rawSocket.on("data", (c) => receivedChunks.push(c));
		rawSocket.write(Buffer.concat([Buffer.from(upgradeReq), pipelinedFrame]));

		await new Promise((r) => setTimeout(r, 150));
		rawSocket.destroy();

		const headMatches = receivedMessages.filter(
			(m) => m === "PIPELINED-HEAD-ONCE",
		);
		assert.equal(
			headMatches.length,
			1,
			`Expected pipelined head frame exactly once, got ${headMatches.length}`,
		);
		const rawOutput = Buffer.concat(receivedChunks).toString("utf8");
		assert.ok(rawOutput.includes("101 Switching Protocols"));
		assert.ok(rawOutput.includes("echo:PIPELINED-HEAD-ONCE"));
	});

	test("WS-2: Binary non-UTF8 WebSocket frames round-trip without corruption", async () => {
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-pod-bin",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-bin",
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
		await startBff(fake);

		const { client } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-bin/ws`,
		);
		const payload = Buffer.from([
			0x81, 0x05, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0xfe, 0x00, 0x80,
		]);
		const echoed = await new Promise<Buffer>((resolve, reject) => {
			client.once("message", (d) => resolve(Buffer.from(d as Buffer)));
			client.once("error", reject);
			client.send(payload, { binary: true });
		});
		assert.equal(Buffer.compare(echoed, payload), 0);
		client.close();
	});

	test("WS-3: BASE_URL segment boundary enforcement on real WS upgrades", async () => {
		process.env.BASE_URL = "/nocr";
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-pod-base",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-base",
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
		await startBff(fake);

		// Prefixed path succeeds
		const { client } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/nocr/route/ws-base/ws`,
		);
		const msg = await new Promise<string>((resolve) => {
			client.once("message", (d) => resolve(d.toString("utf8")));
			client.send("hello-base");
		});
		assert.equal(msg, "echo:hello-base");
		client.close();

		// Unprefixed /route/..., prefix-boundary bypass /nocr-evil/route/..., bare /nocr/route, and /unknown MUST reject 404 (no hang!)
		for (const rejectedPath of [
			"/route/ws-base/ws",
			"/nocr-evil/route/ws-base/ws",
			"/nocr/route",
			"/unknown",
		]) {
			const rejected = await connectWsExpectReject(
				`ws://127.0.0.1:${bffPort}${rejectedPath}`,
			);
			assert.equal(rejected.statusCode, 404);
		}
	});

	test("WS-4: Full visibility ACL matrix, strict scope/role, WS/WEBSOCKET method matching, and 405 Method Not Allowed", async () => {
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWT_SECRET = JWT_SECRET;
		process.env.AUTH_ADMIN_ROLE = "admin";
		process.env.AUTH_ADMIN_USERS = "ops-whitelist";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-acl-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-acl",
							"nogoo9/user-sub": "owner-1",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
							"nogoo9/api.priv.port": String(upstreamPort),
							"nogoo9/api.priv.path": "/priv",
							"nogoo9/api.priv.visibility": "private",
							"nogoo9/api.open.port": String(upstreamPort),
							"nogoo9/api.open.path": "/open",
							"nogoo9/api.open.visibility": "internal",
							"nogoo9/api.adm.port": String(upstreamPort),
							"nogoo9/api.adm.path": "/adm",
							"nogoo9/api.adm.visibility": "admin",
							"nogoo9/api.scoped.port": String(upstreamPort),
							"nogoo9/api.scoped.path": "/scoped",
							"nogoo9/api.scoped.visibility": "scope:ws:connect",
							"nogoo9/api.roled.port": String(upstreamPort),
							"nogoo9/api.roled.path": "/roled",
							"nogoo9/api.roled.visibility": "role:ws-operator",
							"nogoo9/api.emptyscope.port": String(upstreamPort),
							"nogoo9/api.emptyscope.path": "/empty-scope",
							"nogoo9/api.emptyscope.visibility": "scope:",
							"nogoo9/api.wsonly.port": String(upstreamPort),
							"nogoo9/api.wsonly.path": "/wsonly",
							"nogoo9/api.wsonly.method": "WS",
							"nogoo9/api.wsonly.visibility": "internal",
							"nogoo9/api.postonly.port": String(upstreamPort),
							"nogoo9/api.postonly.path": "/postonly",
							"nogoo9/api.postonly.method": "POST",
							"nogoo9/api.postonly.visibility": "internal",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		await startBff(fake);

		const makeJwt = (claims: Record<string, unknown>) =>
			signHs256Jwt(
				{
					aud: `http://127.0.0.1:${bffPort}`,
					exp: Math.floor(Date.now() / 1000) + 600,
					...claims,
				},
				JWT_SECRET,
			);

		const ownerJwt = makeJwt({ sub: "owner-1" });
		const adminJwt = makeJwt({
			sub: "admin-1",
			scope: "nogoo9:admin nogoo9:write",
			realm_access: { roles: ["admin"] },
		});
		const opsJwt = makeJwt({ sub: "ops-whitelist" });
		const workerJwt = makeJwt({
			sub: "worker-1",
			scope: "ws:connect",
			realm_access: { roles: ["ws-operator"] },
		});
		const basicJwt = makeJwt({ sub: "basic-1", scope: "nogoo9:write" });

		// private: owner allowed, admin denied 403
		const { client: privClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/priv`,
			{ headers: { authorization: `Bearer ${ownerJwt}` } },
		);
		privClient.close();
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/priv`,
					{ headers: { authorization: `Bearer ${adminJwt}` } },
				)
			).statusCode,
			403,
		);

		// internal: basic user allowed
		const { client: openClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/open`,
			{ headers: { authorization: `Bearer ${basicJwt}` } },
		);
		openClient.close();

		// admin: ops whitelist & admin allowed, basic user denied 403
		const { client: admClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/adm`,
			{ headers: { authorization: `Bearer ${opsJwt}` } },
		);
		admClient.close();
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/adm`,
					{ headers: { authorization: `Bearer ${basicJwt}` } },
				)
			).statusCode,
			403,
		);

		// strict scope & role: admin without ws:connect / ws-operator is 403; worker is 101
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/scoped`,
					{ headers: { authorization: `Bearer ${adminJwt}` } },
				)
			).statusCode,
			403,
		);
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/roled`,
					{ headers: { authorization: `Bearer ${adminJwt}` } },
				)
			).statusCode,
			403,
		);
		const { client: scopedClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/scoped`,
			{ headers: { authorization: `Bearer ${workerJwt}` } },
		);
		scopedClient.close();
		const { client: roledClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/roled`,
			{ headers: { authorization: `Bearer ${workerJwt}` } },
		);
		roledClient.close();

		// Empty scope: fails closed (403 even for admin)
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/empty-scope`,
					{ headers: { authorization: `Bearer ${adminJwt}` } },
				)
			).statusCode,
			403,
		);

		// WS method allows WS upgrade (101) while plain HTTP GET rejects 405; POST-only rejects WS upgrade 405
		const { client: wsOnlyClient } = await connectWsExpectOpen(
			`ws://127.0.0.1:${bffPort}/route/ws-acl/wsonly/shell`,
			{ headers: { authorization: `Bearer ${basicJwt}` } },
		);
		assert.equal(lastUpstreamUrl, "/wsonly/shell");
		wsOnlyClient.close();

		const httpOnWsOnly = await fetch(
			`http://127.0.0.1:${bffPort}/route/ws-acl/wsonly/shell`,
			{ headers: { authorization: `Bearer ${basicJwt}` } },
		);
		assert.equal(httpOnWsOnly.status, 405);

		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-acl/postonly`,
					{ headers: { authorization: `Bearer ${basicJwt}` } },
				)
			).statusCode,
			405,
		);
	});

	test("WS-5: FakeOidc refresh rotation & Set-Cookie on 101, invalid_grant cookie clear, auth-before-refresh, and TRUST_PROXY spoofing", async () => {
		const oidc = await createFakeOidc({
			singleUseRefreshTokens: true,
			rotateRefreshTokens: true,
		});
		process.env.AUTH_ENABLED = "true";
		process.env.JWT_VERIFICATION_REQUIRED = "true";
		process.env.JWKS_URI = oidc.jwksUrl;
		process.env.AUTH_ISSUER = oidc.issuer;
		process.env.OAUTH_SERVER_TOKEN_URL = oidc.tokenUrl;
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.TRUST_PROXY = "loopback";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-oidc-pod",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-oidc",
							"nogoo9/user-sub": "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
							[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
							[ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN]: "true",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});

		try {
			await startBff(fake);
			const key = await resolveSessionSecret(null, "nogoo9");

			const aliceSess = createSessionCookie({ sub: "alice" }, key, 1800);
			const bobSess = createSessionCookie({ sub: "bob" }, key, 1800);

			const bobIssued = await oidc.issueSession({
				sub: "bob",
				aud: `http://127.0.0.1:${bffPort}`,
			});
			const bobEncRt = encryptRefreshToken(bobIssued.refreshToken, key);

			// 1. Unauthorized Bob (nocr_sess + nocr_refresh) is rejected 403 BEFORE FakeOidc /token is called
			const bobRej = await connectWsExpectReject(
				`ws://127.0.0.1:${bffPort}/route/ws-oidc/ws`,
				{
					headers: {
						host: `127.0.0.1:${bffPort}`,
						cookie: `nocr_sess=${bobSess}; nocr_refresh=${bobEncRt}`,
					},
				},
			);
			assert.equal(bobRej.statusCode, 403);
			assert.equal(
				oidc.requests.filter((r) => r.pathname === "/token").length,
				0,
			);

			// 2. Authorized Alice with nocr_sess + nocr_refresh refreshes, connects 101, and receives Set-Cookie on 101 response
			const aliceIssued = await oidc.issueSession({
				sub: "alice",
				aud: `http://127.0.0.1:${bffPort}`,
			});
			const aliceEncRt = encryptRefreshToken(aliceIssued.refreshToken, key);

			const { client, upgradeHeaders } = await connectWsExpectOpen(
				`ws://127.0.0.1:${bffPort}/route/ws-oidc/ws`,
				{
					headers: {
						host: `127.0.0.1:${bffPort}`,
						cookie: `nocr_sess=${aliceSess}; nocr_refresh=${aliceEncRt}`,
					},
				},
			);
			assert.equal(
				oidc.requests.filter((r) => r.pathname === "/token").length,
				1,
			);
			const setCookies = Array.isArray(upgradeHeaders["set-cookie"])
				? upgradeHeaders["set-cookie"]
				: upgradeHeaders["set-cookie"]
					? [upgradeHeaders["set-cookie"]]
					: [];
			assert.ok(
				setCookies.some((c) => c.startsWith("nocr_sess=")),
				"Expected nocr_sess Set-Cookie on 101 response",
			);
			const rotatedRefreshHeader = setCookies.find((c) =>
				c.startsWith("nocr_refresh="),
			);
			assert.ok(
				rotatedRefreshHeader,
				"Expected rotated nocr_refresh Set-Cookie on 101 response",
			);
			assert.ok(
				setCookies.some(
					(c) =>
						c.startsWith("nocr_token=") && c.includes("Path=/route/ws-oidc/"),
				),
				"Expected nocr_token Set-Cookie on 101 response",
			);
			assert.equal(lastUpstreamHeaders["x-user-sub"], "alice");
			assert.match(String(lastUpstreamHeaders.authorization), /^Bearer /);
			client.close();

			// 3. Revoked nocr_refresh emits Set-Cookie clearing nocr_refresh on 401
			_resetRefreshCachesForTesting();
			const rotatedCookieVal = rotatedRefreshHeader!
				.split(";")[0]!
				.slice("nocr_refresh=".length);
			const rotatedPlain = decryptRefreshToken(rotatedCookieVal, key)!;
			oidc.revokeToken(rotatedPlain);

			const revokedRej = await connectWsExpectReject(
				`ws://127.0.0.1:${bffPort}/route/ws-oidc/ws`,
				{
					headers: {
						host: `127.0.0.1:${bffPort}`,
						cookie: `nocr_sess=${aliceSess}; nocr_refresh=${rotatedCookieVal}`,
					},
				},
			);
			assert.equal(revokedRej.statusCode, 401);
			const rejCookies = Array.isArray(revokedRej.headers["set-cookie"])
				? revokedRej.headers["set-cookie"]
				: revokedRej.headers["set-cookie"]
					? [revokedRej.headers["set-cookie"]]
					: [];
			assert.ok(
				rejCookies.some(
					(c) => c.startsWith("nocr_refresh=;") && c.includes("Max-Age=0"),
				),
				"Expected Set-Cookie clearing nocr_refresh on 401 invalid_grant",
			);

			// 4. TRUST_PROXY=loopback honors loopback X-Forwarded-Host and rejects mismatched audience
			const evilAudJwt = await oidc.signJwt({
				sub: "alice",
				aud: "https://evil.attacker.com",
			});
			const evilHostRej = await connectWsExpectReject(
				`ws://127.0.0.1:${bffPort}/route/ws-oidc/ws`,
				{
					headers: {
						host: `127.0.0.1:${bffPort}`,
						"x-forwarded-host": "gateway.example.com",
						"x-forwarded-proto": "https",
						authorization: `Bearer ${evilAudJwt}`,
					},
				},
			);
			assert.equal(evilHostRej.statusCode, 401);
		} finally {
			await oidc.close();
		}
	});

	test("WS-6: FakeK8s pod lifecycle states (Pending/no-podIP 503, unmanaged 404, invalid NaN port 502 without process crash)", async () => {
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ws-pending",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-pending",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
						},
					},
					status: { phase: "Pending" },
				},
				{
					metadata: {
						name: "ws-no-ip",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-no-ip",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
						},
					},
					status: { phase: "Running" },
				},
				{
					metadata: {
						name: "ws-unmanaged",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/workspace-id": "ws-unmanaged",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: String(upstreamPort),
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-badport",
						namespace: "nogoo9",
						labels: {
							"nogoo9/type": "workspace",
							"nogoo9/managed-by": "nogoo9-spawner",
							"nogoo9/workspace-id": "ws-badport",
						},
						annotations: {
							[ANNOTATION_KEYS.WORKSPACE_PORT]: "not-a-port",
						},
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		await startBff(fake);

		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-pending/ws`,
				)
			).statusCode,
			503,
		);
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-no-ip/ws`,
				)
			).statusCode,
			503,
		);
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-unmanaged/ws`,
				)
			).statusCode,
			404,
		);
		assert.equal(
			(
				await connectWsExpectReject(
					`ws://127.0.0.1:${bffPort}/route/ws-badport/ws`,
				)
			).statusCode,
			502,
		);
	});
});
