import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import net from "node:net";
import {
	_resetSessionKeyForTesting,
	getSessionKeySource,
	resolveSessionSecret,
	resolveSessionSecretFromEnvOrStore,
	resolveSessionSecretWithPeers,
} from "~/k8s/index.js";
import { createFakeK8s } from "~/test-utils/index.js";
import {
	createInternalApp,
	globalApp,
	resetMcpServer,
	startHttpServer,
	waitForSessionKeyResolution,
} from "./index.js";
import { createTestApp } from "./test-helpers.js";

async function getFreePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const srv = net.createServer();
		srv.once("error", reject);
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address() as net.AddressInfo;
			const port = addr.port;
			srv.close(() => resolve(port));
		});
	});
}

describe("Internal Session-Key Isolation, Listener, & ADR-022 Readiness", () => {
	let publicApp: any = null;
	let internalApp: any = null;

	const envKeys = [
		"PROXY_SESSION_SECRET",
		"JWT_SECRET",
		"HOSTNAME",
		"PORT",
		"INTERNAL_PORT",
		"HOST",
		"AUTH_ENABLED",
		"DISABLE_PERMISSION_CHECKS",
		"STATELESS",
	];
	let savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		savedEnv = {};
		for (const k of envKeys) {
			savedEnv[k] = process.env[k];
			delete process.env[k];
		}
		_resetSessionKeyForTesting();
	});

	afterEach(async () => {
		if (internalApp) {
			await internalApp.close();
			internalApp = null;
		}
		if (publicApp) {
			await publicApp.close();
			publicApp = null;
		}
		await resetMcpServer();
		_resetSessionKeyForTesting();
		for (const k of envKeys) {
			if (savedEnv[k] !== undefined) {
				process.env[k] = savedEnv[k];
			} else {
				delete process.env[k];
			}
		}
	});

	test("public createFastifyApp() no longer exposes /internal/session-key (returns 404)", async () => {
		const fake = createFakeK8s();
		publicApp = await createTestApp(fake.context, {
			sessionSecret: "pub-secret-123",
		});

		const res = await publicApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(res.statusCode).toBe(404);
	});

	test("createInternalApp enforces proxy-header 403, secret namespace header 403, sibling IP allowlist over real TCP, and 503 states", async () => {
		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ctrl-1",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp" },
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
				{
					metadata: {
						name: "ws-1",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
					},
					status: { phase: "Running", podIP: "10.99.0.1" },
				},
			],
		});

		let useNullCoreApi = false;
		internalApp = await createInternalApp({
			getK8sContext: () =>
				useNullCoreApi ? ({ coreApi: null } as any) : fake.context,
		});
		await internalApp.listen({ port: 0, host: "127.0.0.1" });
		const internalPort = (internalApp.server.address() as net.AddressInfo).port;
		const baseUrl = `http://127.0.0.1:${internalPort}`;

		// 1. Proxy headers -> 403
		const proxyHeaderCases: Array<Record<string, string>> = [
			{ forwarded: "for=127.0.0.1" },
			{ "x-forwarded-for": "127.0.0.1" },
			{ via: "1.1 caddy" },
			{ "x-real-ip": "127.0.0.1" },
		];
		for (const proxyHeader of proxyHeaderCases) {
			const proxyRes = await fetch(`${baseUrl}/internal/session-key`, {
				headers: {
					"x-nogoo9-internal": "nogoo9",
					...proxyHeader,
				},
			});
			expect(proxyRes.status).toBe(403);
		}

		// 2. Wrong/missing X-Nogoo9-Internal -> 403
		const wrongHeaderRes = await fetch(`${baseUrl}/internal/session-key`, {
			headers: { "x-nogoo9-internal": "wrong-ns" },
		});
		expect(wrongHeaderRes.status).toBe(403);

		// 3. Empty session key -> 503
		const emptyKeyRes = await fetch(`${baseUrl}/internal/session-key`, {
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(emptyKeyRes.status).toBe(503);

		// 4. Null coreApi -> 503
		const resolvedKey = await resolveSessionSecret(null, "nogoo9");
		useNullCoreApi = true;
		const nullCoreRes = await fetch(`${baseUrl}/internal/session-key`, {
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(nullCoreRes.status).toBe(503);
		useNullCoreApi = false;

		// 5. Active sibling pod over real loopback TCP -> 200
		const okRes = await fetch(`${baseUrl}/internal/session-key`, {
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(okRes.status).toBe(200);
		expect(((await okRes.json()) as { key: string }).key).toBe(resolvedKey);

		// 6. When only workspace/other pod IPs exist -> 403 for caller 127.0.0.1
		_resetSessionKeyForTesting();
		await resolveSessionSecret(null, "nogoo9");
		fake.reset({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ctrl-other",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp" },
					},
					status: { phase: "Running", podIP: "10.0.0.55" },
				},
				{
					metadata: {
						name: "ws-pod-local",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		const nonSiblingRes = await fetch(`${baseUrl}/internal/session-key`, {
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(nonSiblingRes.status).toBe(403);
	});

	test("resolveSessionSecretFromEnvOrStore returns null when peer mode is needed; resolveSessionSecretWithPeers invokes onKeyReady", async () => {
		const fake = createFakeK8s();
		fake.injectFault("createNamespacedSecret", {
			statusCode: 403,
			message: "Forbidden",
		});

		const fromStore = await resolveSessionSecretFromEnvOrStore(
			fake.coreApi,
			"nogoo9",
		);
		expect(fromStore).toBeNull();

		let readyCalled = 0;
		const key = await resolveSessionSecretWithPeers(
			fake.coreApi,
			"nogoo9",
			3001,
			async () => {
				readyCalled++;
			},
		);
		expect(key.length).toBe(64);
		expect(readyCalled).toBe(1);
		expect(getSessionKeySource()).toBe("memory");
	});

	test("C6: startHttpServer guards INTERNAL_PORT === PORT and binds public listen() before peer discovery so /healthz serves 503 then 200 (ADR-022)", async () => {
		// 1. INTERNAL_PORT === PORT throws explicit config error
		process.env.HOST = "127.0.0.1";
		process.env.PORT = "3456";
		process.env.INTERNAL_PORT = "3456";
		await expect(startHttpServer(createFakeK8s().context)).rejects.toThrow(
			"INTERNAL_PORT (3456) must not equal PORT (3456)",
		);

		// 2. Public listen() happens BEFORE blocking on peer discovery
		const freeInternalPort = await getFreePort();
		process.env.PORT = "0";
		process.env.INTERNAL_PORT = String(freeInternalPort);
		process.env.AUTH_ENABLED = "false";
		process.env.DISABLE_PERMISSION_CHECKS = "true";
		process.env.STATELESS = "true";
		process.env.HOSTNAME = "ctrl-leader";

		const fake = createFakeK8s({
			defaultNamespace: "nogoo9",
			pods: [
				{
					metadata: {
						name: "ctrl-leader",
						namespace: "nogoo9",
						labels: { app: "nogoo9-mcp" },
					},
					status: { phase: "Running", podIP: "127.0.0.1" },
				},
			],
		});
		// Force peer discovery path (403 on secrets)
		fake.injectFault("createNamespacedSecret", {
			statusCode: 403,
			message: "Forbidden",
		});

		let releasePeerDiscovery!: () => void;
		const peerDiscoveryGate = new Promise<void>((resolve) => {
			releasePeerDiscovery = resolve;
		});
		const origListPods = fake.coreApi.listNamespacedPod.bind(fake.coreApi);
		let listCallCount = 0;
		fake.coreApi.listNamespacedPod = async (param: any) => {
			listCallCount++;
			// Calls 1..2 are eager startup K8s check & upgrade reconciliation; gate peer discovery call
			if (param?.labelSelector === "app=nogoo9-mcp") {
				await peerDiscoveryGate;
			}
			return origListPods(param);
		};

		await startHttpServer(fake.context);
		const boundPort = ((globalApp as any).server.address() as net.AddressInfo)
			.port;
		expect(boundPort).toBeGreaterThan(0);

		// While peer discovery is still waiting, /healthz MUST already respond 503
		const res503 = await fetch(`http://127.0.0.1:${boundPort}/healthz`);
		expect(res503.status).toBe(503);
		expect(((await res503.json()) as any).message).toBe(
			"Session key not resolved yet",
		);

		// Release peer discovery and await completion -> /healthz transitions to 200
		releasePeerDiscovery();
		await waitForSessionKeyResolution();

		const res200 = await fetch(`http://127.0.0.1:${boundPort}/healthz`);
		expect(res200.status).toBe(200);
		expect(((await res200.json()) as any).status).toBe("ok");
		expect(listCallCount).toBeGreaterThanOrEqual(2);
	});
});
