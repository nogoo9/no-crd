import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	_resetSessionKeyForTesting,
	getSessionKeySource,
	resolveSessionSecret,
	resolveSessionSecretFromEnvOrStore,
	resolveSessionSecretWithPeers,
} from "~/k8s/index.js";
import { createInternalApp, resetMcpServer } from "./index.js";
import { createMockK8sContext, createTestApp } from "./test-helpers.js";

describe("Internal Session-Key Isolation & Listener", () => {
	let publicApp: any = null;
	let internalApp: any = null;
	const originalFetch = globalThis.fetch;

	beforeEach(() => {
		_resetSessionKeyForTesting();
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.JWT_SECRET;
		delete process.env.HOSTNAME;
	});

	afterEach(async () => {
		globalThis.fetch = originalFetch;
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
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.JWT_SECRET;
		delete process.env.HOSTNAME;
	});

	test("public createFastifyApp() no longer exposes /internal/session-key (returns 404)", async () => {
		const k8sCtx = createMockK8sContext();
		publicApp = await createTestApp(k8sCtx, {
			sessionSecret: "pub-secret-123",
		});

		const res = await publicApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(res.statusCode).toBe(404);
	});

	test("createInternalApp enforces proxy-header 403, secret namespace header 403, sibling IP allowlist, and 503 states", async () => {
		let siblingItems: any[] = [
			{
				metadata: { name: "ctrl-1", labels: { app: "nogoo9-mcp" } },
				status: { phase: "Running", podIP: "127.0.0.1" },
			},
			{
				metadata: {
					name: "ws-1",
					labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
				},
				status: { phase: "Running", podIP: "10.99.0.1" },
			},
		];
		let k8sCtx: any = createMockK8sContext({
			listNamespacedPod: async () => ({ items: siblingItems }),
		});

		internalApp = await createInternalApp({
			getK8sContext: () => k8sCtx,
		});

		// 1. Proxy headers -> 403
		for (const proxyHeader of [
			{ forwarded: "for=127.0.0.1" },
			{ "x-forwarded-for": "127.0.0.1" },
			{ via: "1.1 caddy" },
			{ "x-real-ip": "127.0.0.1" },
		]) {
			const proxyRes = await internalApp.inject({
				method: "GET",
				url: "/internal/session-key",
				headers: {
					"x-nogoo9-internal": "nogoo9",
					...proxyHeader,
				},
			});
			expect(proxyRes.statusCode).toBe(403);
		}

		// 2. Wrong/missing X-Nogoo9-Internal -> 403
		const wrongHeaderRes = await internalApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "wrong-ns" },
		});
		expect(wrongHeaderRes.statusCode).toBe(403);

		// 3. Empty session key -> 503
		const emptyKeyRes = await internalApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(emptyKeyRes.statusCode).toBe(503);

		// 4. Null coreApi -> 503
		const resolvedKey = await resolveSessionSecret(null, "nogoo9");
		const origCtx = k8sCtx;
		k8sCtx = { coreApi: null };
		const nullCoreRes = await internalApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(nullCoreRes.statusCode).toBe(503);
		k8sCtx = origCtx;

		// 5. Active sibling pod (inject default remoteAddress is 127.0.0.1) -> 200
		const okRes = await internalApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(okRes.statusCode).toBe(200);
		expect(okRes.json().key).toBe(resolvedKey);

		// 6. Real socket test when only workspace/other pod IPs exist -> 403 for caller 127.0.0.1
		_resetSessionKeyForTesting();
		await resolveSessionSecret(null, "nogoo9");
		siblingItems = [
			{
				metadata: { name: "ctrl-other", labels: { app: "nogoo9-mcp" } },
				status: { phase: "Running", podIP: "10.0.0.55" },
			},
			{
				metadata: {
					name: "ws-pod-local",
					labels: { app: "nogoo9-mcp", "nogoo9/type": "workspace" },
				},
				status: { phase: "Running", podIP: "127.0.0.1" },
			},
		];
		const nonSiblingRes = await internalApp.inject({
			method: "GET",
			url: "/internal/session-key",
			headers: { "x-nogoo9-internal": "nogoo9" },
		});
		expect(nonSiblingRes.statusCode).toBe(403);
	});

	test("resolveSessionSecretFromEnvOrStore returns null when peer mode is needed; resolveSessionSecretWithPeers invokes onKeyReady", async () => {
		const k8sCtx = createMockK8sContext({
			listNamespacedPod: async () => ({ items: [] }),
			createNamespacedSecret: async () => {
				throw { response: { statusCode: 403 } };
			},
		});

		const fromStore = await resolveSessionSecretFromEnvOrStore(
			k8sCtx.coreApi,
			"nogoo9",
		);
		expect(fromStore).toBeNull();

		let readyCalled = 0;
		const key = await resolveSessionSecretWithPeers(
			k8sCtx.coreApi,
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
});
