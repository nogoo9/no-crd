import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

// Capture registered tools in a Map to avoid bracket notation lint issues
const registeredTools = new Map<string, (...args: any[]) => any>();

import * as extApps from "@modelcontextprotocol/ext-apps/server";
import { requestContextStore } from "~/k8s/index.js";

// Mock K8s dependencies
const coreApi = {
	listNamespacedPod: async () => ({ items: [] }),
	readNamespacedPod: async () => ({ metadata: {} }),
	deleteNamespacedPod: async () => ({}),
	patchNamespacedPod: async () => ({ metadata: {} }),
	readNamespacedPodLog: async () => "mock-logs",
};
const kc = {
	getCurrentCluster: () => null,
};
const k8sContext = {
	coreApi,
	kc,
} as any;

// Import target under test (needs mock to be registered first)
import { registerPodTools } from "./pods/index.js";

describe("Pods MCP Tools", () => {
	let registerSpy: any;

	beforeEach(() => {
		registeredTools.clear();
		registerSpy = spyOn(extApps, "registerAppTool").mockImplementation(
			(_server: any, name: string, _schema: any, handler: any) => {
				registeredTools.set(name, handler);
				return {} as any;
			},
		);
		// Register pod tools
		registerPodTools({} as any, k8sContext, [
			"list_pods",
			"get_pod",
			"create_pod",
			"delete_pod",
			"patch_pod",
			"get_pod_logs",
		]);
		process.env.AUTH_ENABLED = "false";
		process.env.MANAGED_ONLY = "false";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		delete process.env.AUTH_SUB_JSONPATH;
		delete process.env.AUTH_ADMIN_JSONPATH;
		delete process.env.AUTH_SCOPE_JSONPATH;
	});

	afterEach(() => {
		registerSpy.mockRestore();
		spyOn(coreApi, "listNamespacedPod").mockRestore();
		spyOn(coreApi, "readNamespacedPod").mockRestore();
		spyOn(coreApi, "deleteNamespacedPod").mockRestore();
		spyOn(coreApi, "patchNamespacedPod").mockRestore();
		spyOn(coreApi, "readNamespacedPodLog").mockRestore();
		delete process.env.MANAGED_ONLY;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
	});

	test("registers all pod tools", () => {
		expect(registeredTools.has("list_pods")).toBe(true);
		expect(registeredTools.has("get_pod")).toBe(true);
		expect(registeredTools.has("create_pod")).toBe(true);
		expect(registeredTools.has("delete_pod")).toBe(true);
		expect(registeredTools.has("patch_pod")).toBe(true);
		expect(registeredTools.has("get_pod_logs")).toBe(true);
	});

	describe("list_pods", () => {
		test("lists all pods normally when auth is disabled", async () => {
			const listSpy = spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			await handler({ namespace: "default" });

			expect(listSpy).toHaveBeenCalledTimes(1);
			const firstCall = listSpy.mock.calls[0] as any;
			expect(firstCall[0].labelSelector).toBeUndefined();
		});

		test("appends user sub filter when auth is enabled and user is not admin", async () => {
			process.env.AUTH_ENABLED = "true";
			const listSpy = spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			await requestContextStore.run({ jwtPayload: { sub: "user-abc" } }, () =>
				handler({ namespace: "nogoo9" }),
			);

			expect(listSpy).toHaveBeenCalledTimes(1);
			const firstCall = listSpy.mock.calls[0] as any;
			expect(firstCall[0].labelSelector).toBe("nogoo9/user-sub=user-abc");
		});

		test("does not append user sub filter when user is admin", async () => {
			process.env.AUTH_ENABLED = "true";
			const listSpy = spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ namespace: "nogoo9" }),
			);

			expect(listSpy).toHaveBeenCalledTimes(1);
			const firstCall = listSpy.mock.calls[0] as any;
			expect(firstCall[0].labelSelector).toBeUndefined();
		});

		test("appends user sub filter when admin but admin scope is missing", async () => {
			process.env.AUTH_ENABLED = "true";
			const listSpy = spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:read",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ namespace: "nogoo9" }),
			);

			expect(listSpy).toHaveBeenCalledTimes(1);
			const firstCall = listSpy.mock.calls[0] as any;
			expect(firstCall[0].labelSelector).toBe("nogoo9/user-sub=admin-user");
		});
	});

	describe("get_pod", () => {
		test("allows reading any pod when auth is disabled", async () => {
			const readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: { name: "pod-1", labels: { "nogoo9/user-sub": "someone" } },
			} as any);

			const handler = registeredTools.get("get_pod")!;
			const result = await handler({ name: "pod-1" });

			expect(readSpy).toHaveBeenCalledTimes(1);
			expect(result.isError).toBeUndefined();
		});

		test("blocks reading other user's pod when auth is enabled", async () => {
			process.env.AUTH_ENABLED = "true";
			spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: {
					name: "pod-1",
					labels: { "nogoo9/user-sub": "someone-else" },
				},
			} as any);

			const handler = registeredTools.get("get_pod")!;
			const result = await requestContextStore.run(
				{ jwtPayload: { sub: "user-abc" } },
				() => handler({ name: "pod-1" }),
			);

			expect(result.isError).toBe(true);
			expect(result.message).toContain("Pod pod-1 not found or access denied");
		});

		test("allows reading other user's pod when admin", async () => {
			process.env.AUTH_ENABLED = "true";
			const readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: {
					name: "pod-1",
					labels: { "nogoo9/user-sub": "someone-else" },
				},
			} as any);

			const handler = registeredTools.get("get_pod")!;
			const result = await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ name: "pod-1" }),
			);

			expect(readSpy).toHaveBeenCalledTimes(1);
			expect(result.isError).toBeUndefined();
		});

		test("blocks reading other user's pod when admin but admin scope is missing", async () => {
			process.env.AUTH_ENABLED = "true";
			const _readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: {
					name: "pod-1",
					labels: { "nogoo9/user-sub": "someone-else" },
				},
			} as any);

			const handler = registeredTools.get("get_pod")!;
			const result = await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:read",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ name: "pod-1" }),
			);

			expect(result.isError).toBe(true);
			expect(result.message).toContain("Pod pod-1 not found or access denied");
		});
	});

	describe("delete_pod", () => {
		test("allows deleting other user's pod when admin", async () => {
			process.env.AUTH_ENABLED = "true";
			const readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: { name: "pod-1", labels: { "nogoo9/user-sub": "user-abc" } },
			} as any);
			const deleteSpy = spyOn(coreApi, "deleteNamespacedPod").mockResolvedValue(
				{} as any,
			);

			const handler = registeredTools.get("delete_pod")!;
			const result = await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ name: "pod-1" }),
			);

			expect(readSpy).toHaveBeenCalledTimes(0);
			expect(deleteSpy).toHaveBeenCalledTimes(1);
			expect(result.isError).toBeUndefined();
		});

		test("blocks deleting other user's pod when admin but admin scope is missing", async () => {
			process.env.AUTH_ENABLED = "true";
			const _readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: { name: "pod-1", labels: { "nogoo9/user-sub": "user-abc" } },
			} as any);
			const deleteSpy = spyOn(coreApi, "deleteNamespacedPod");

			const handler = registeredTools.get("delete_pod")!;
			const result = await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:write",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ name: "pod-1" }),
			);

			expect(deleteSpy).toHaveBeenCalledTimes(0);
			expect(result.isError).toBe(true);
			expect(result.message).toContain("Pod pod-1 not found or access denied");
		});

		test("admin always reads pod first when managed-only is enabled", async () => {
			process.env.AUTH_ENABLED = "true";
			process.env.MANAGED_ONLY = "true";
			const readSpy = spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: {
					name: "pod-1",
					labels: {
						"nogoo9/user-sub": "user-abc",
						"nogoo9/managed-by": "nogoo9-spawner",
					},
				},
			} as any);
			const deleteSpy = spyOn(coreApi, "deleteNamespacedPod").mockResolvedValue(
				{} as any,
			);

			const handler = registeredTools.get("delete_pod")!;
			const result = await requestContextStore.run(
				{
					jwtPayload: {
						sub: "admin-user",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				},
				() => handler({ name: "pod-1" }),
			);

			// Pod is fetched for managed-by check even though user is admin
			expect(readSpy).toHaveBeenCalledTimes(1);
			expect(deleteSpy).toHaveBeenCalledTimes(1);
			expect(result.isError).toBeUndefined();
		});

		test("blocks deleting other user's pod when not admin", async () => {
			process.env.AUTH_ENABLED = "true";
			spyOn(coreApi, "readNamespacedPod").mockResolvedValue({
				metadata: {
					name: "pod-1",
					labels: { "nogoo9/user-sub": "someone-else" },
				},
			} as any);
			const deleteSpy = spyOn(coreApi, "deleteNamespacedPod");

			const handler = registeredTools.get("delete_pod")!;
			const result = await requestContextStore.run(
				{ jwtPayload: { sub: "user-abc" } },
				() => handler({ name: "pod-1" }),
			);

			expect(deleteSpy).toHaveBeenCalledTimes(0);
			expect(result.isError).toBe(true);
			expect(result.message).toContain("Pod pod-1 not found or access denied");
		});
	});

	describe("scope checks", () => {
		beforeEach(() => {
			process.env.AUTH_ENABLED = "true";
			process.env.AUTH_REQUIRED_READ_SCOPE = "mcp:read";
			process.env.AUTH_REQUIRED_WRITE_SCOPE = "mcp:write";
		});

		afterEach(() => {
			delete process.env.AUTH_REQUIRED_READ_SCOPE;
			delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		});

		test("list_pods blocks if read scope is missing", async () => {
			const handler = registeredTools.get("list_pods")!;
			const result = await requestContextStore.run(
				{ jwtPayload: { sub: "user-abc", scope: "openid profile" } },
				() => handler({ namespace: "nogoo9" }),
			);
			expect(result.isError).toBe(true);
			expect(result.message).toContain(
				"Forbidden: Missing required scope: mcp:read",
			);
		});

		test("list_pods allows if read scope is present", async () => {
			spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			const result = await requestContextStore.run(
				{ jwtPayload: { sub: "user-abc", scope: "openid mcp:read" } },
				() => handler({ namespace: "nogoo9" }),
			);
			expect(result.isError).toBeUndefined();
		});

		test("create_pod blocks if write scope is missing", async () => {
			const handler = registeredTools.get("create_pod")!;
			const result = await requestContextStore.run(
				{ jwtPayload: { sub: "user-abc", scope: "openid mcp:read" } },
				() =>
					handler({
						name: "my-pod",
						namespace: "nogoo9",
						containers: [],
					}),
			);
			expect(result.isError).toBe(true);
			expect(result.message).toContain(
				"Forbidden: Missing required scope: mcp:write",
			);
		});
	});

	describe("security hardening: context isolation & reserved labels", () => {
		test("ignores forged args.jwtPayload when AUTH_ENABLED=true", async () => {
			process.env.AUTH_ENABLED = "true";
			const listSpy = spyOn(coreApi, "listNamespacedPod").mockResolvedValue({
				items: [],
			} as any);

			const handler = registeredTools.get("list_pods")!;
			// Empty requestContextStore -> fails even with forged admin args.jwtPayload
			const unauthResult = await handler({
				namespace: "nogoo9",
				jwtPayload: {
					sub: "admin-user",
					scope: "nogoo9:admin",
					realm_access: { roles: ["nogoo9-admin"] },
				},
			});
			expect(unauthResult.isError).toBe(true);
			expect(unauthResult.message).toContain(
				"Unauthorized: jwtPayload required",
			);
			expect(listSpy).not.toHaveBeenCalled();

			// Non-admin in store -> forged admin args.jwtPayload cannot elevate privilege
			await requestContextStore.run(
				{ jwtPayload: { sub: "regular-user", scope: "nogoo9:read" } },
				() =>
					handler({
						namespace: "nogoo9",
						jwtPayload: {
							sub: "admin-user",
							scope: "nogoo9:admin",
							realm_access: { roles: ["nogoo9-admin"] },
						},
					}),
			);
			expect(listSpy).toHaveBeenCalledTimes(1);
			expect((listSpy.mock.calls[0] as any)[0].labelSelector).toBe(
				"nogoo9/user-sub=regular-user",
			);
		});

		test("create_pod rejects reserved app and nogoo9/* labels", async () => {
			process.env.AUTH_ENABLED = "true";
			const handler = registeredTools.get("create_pod")!;

			const res1 = await requestContextStore.run(
				{ jwtPayload: { sub: "user-1", scope: "nogoo9:write" } },
				() =>
					handler({
						name: "evil-pod",
						containers: [{ name: "c", image: "alpine" }],
						labels: { app: "nogoo9-mcp" },
					}),
			);
			expect(res1.isError).toBe(true);
			expect(res1.message).toContain("Reserved pod label 'app'");

			const res2 = await requestContextStore.run(
				{ jwtPayload: { sub: "user-1", scope: "nogoo9:write" } },
				() =>
					handler({
						name: "evil-pod",
						containers: [{ name: "c", image: "alpine" }],
						labels: { "nogoo9/user-sub": "other-user" },
					}),
			);
			expect(res2.isError).toBe(true);
			expect(res2.message).toContain("Reserved pod label 'nogoo9/user-sub'");
		});

		test("patch_pod rejects reserved labels including null removal patches", async () => {
			process.env.AUTH_ENABLED = "true";
			const patchSpy = spyOn(coreApi, "patchNamespacedPod").mockResolvedValue({
				metadata: { name: "pod-1", resourceVersion: "2" },
			} as any);
			const handler = registeredTools.get("patch_pod")!;

			const res1 = await requestContextStore.run(
				{ jwtPayload: { sub: "user-1", scope: "nogoo9:write" } },
				() =>
					handler({
						name: "pod-1",
						patch: { metadata: { labels: { "nogoo9/user-sub": null } } },
					}),
			);
			expect(res1.isError).toBe(true);
			expect(res1.message).toContain("Reserved pod label 'nogoo9/user-sub'");
			expect(patchSpy).not.toHaveBeenCalled();

			const res2 = await requestContextStore.run(
				{ jwtPayload: { sub: "user-1", scope: "nogoo9:write" } },
				() =>
					handler({
						name: "pod-1",
						patch: { metadata: { labels: { app: "nogoo9-mcp" } } },
					}),
			);
			expect(res2.isError).toBe(true);
			expect(res2.message).toContain("Reserved pod label 'app'");
			expect(patchSpy).not.toHaveBeenCalled();
		});
	});
});
