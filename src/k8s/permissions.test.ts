import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type * as k8s from "@kubernetes/client-node";
import { createFakeK8s, type FakeK8s } from "~/test-utils/index.js";
import {
	checkPermission,
	clearPermissionCache,
	evaluatePermissions,
	PERMISSION_CACHE_TTL_MS,
	REQUIRED_PERMISSIONS,
} from "./permissions.js";

const ALWAYS_ENABLED = [
	"list_registry_images",
	"current_namespace",
	"check_permissions",
	"get_capabilities",
	"list_templates",
	"get_template",
];

const ALL_RBAC_TOOLS = Object.keys(REQUIRED_PERMISSIONS);

const POD_TOOLS = [
	"list_pods",
	"get_pod",
	"create_pod",
	"delete_pod",
	"patch_pod",
	"get_pod_logs",
	"list_workspaces",
	"spawn_workspace",
	"stop_workspace",
	"get_workspace",
	"get_workspace_events",
	"upgrade_workspace",
	"upgrade_all_workspaces",
];

const CONFIGMAP_WRITE_TOOLS = [
	"create_template",
	"update_template",
	"delete_template",
];

describe("Permissions Module", () => {
	const originalDisableEnv = process.env.DISABLE_PERMISSION_CHECKS;
	const realDateNow = Date.now;

	beforeEach(() => {
		delete process.env.DISABLE_PERMISSION_CHECKS;
		clearPermissionCache();
	});

	afterEach(() => {
		Date.now = realDateNow;
		clearPermissionCache();
		if (originalDisableEnv !== undefined) {
			process.env.DISABLE_PERMISSION_CHECKS = originalDisableEnv;
		} else {
			delete process.env.DISABLE_PERMISSION_CHECKS;
		}
	});

	describe("checkPermission", () => {
		test("returns true when allowed and false when denied via FakeK8s rbacRules", async () => {
			const fake = createFakeK8s({
				rbacRules: [
					{
						verb: "list",
						resource: "pods",
						namespace: "default",
						allowed: true,
					},
					{
						verb: "delete",
						resource: "pods",
						namespace: "default",
						allowed: false,
					},
				],
			});

			expect(
				await checkPermission(fake.authApi, "list", "pods", "default"),
			).toBe(true);
			expect(
				await checkPermission(fake.authApi, "delete", "pods", "default"),
			).toBe(false);
			expect(
				fake.operations.filter(
					(op) => op.op === "createSelfSubjectAccessReview",
				),
			).toHaveLength(2);
		});

		test("sends subresource on pods/log and omits namespace on cluster-scoped namespaces", async () => {
			const fake = createFakeK8s({
				rbacRules: [
					{
						verb: "get",
						resource: "pods/log",
						namespace: "ns-1",
						allowed: true,
					},
					{ verb: "list", resource: "namespaces", allowed: true },
				],
			});

			expect(
				await checkPermission(fake.authApi, "get", "pods", "ns-1", "log"),
			).toBe(true);
			expect(
				await checkPermission(fake.authApi, "list", "namespaces", "ns-1"),
			).toBe(true);

			const ssarCalls = fake.operations
				.filter((op) => op.op === "createSelfSubjectAccessReview")
				.map(
					(op) =>
						(
							op.args as {
								body: {
									spec: { resourceAttributes: k8s.V1ResourceAttributes };
								};
							}
						).body.spec.resourceAttributes,
				);

			expect(ssarCalls[0]).toEqual({
				verb: "get",
				resource: "pods",
				subresource: "log",
				namespace: "ns-1",
			});
			expect(ssarCalls[1]).toEqual({
				verb: "list",
				resource: "namespaces",
			});
			expect(ssarCalls[1].namespace).toBeUndefined();
		});

		test("returns false on network or API exception", async () => {
			const fake = createFakeK8s();
			fake.injectFault("createSelfSubjectAccessReview", {
				network: "ECONNREFUSED",
				times: 1,
			});

			const allowed = await checkPermission(
				fake.authApi,
				"list",
				"pods",
				"default",
			);
			expect(allowed).toBe(false);
		});
	});

	describe("Disabled Checks (DISABLE_PERMISSION_CHECKS=true)", () => {
		test("checkPermission returns true immediately without API calls", async () => {
			process.env.DISABLE_PERMISSION_CHECKS = "true";
			const result = await checkPermission(
				null as unknown as k8s.AuthorizationV1Api,
				"create",
				"pods",
				"default",
			);
			expect(result).toBe(true);
		});

		test("evaluatePermissions grants all tools and pods/log without querying K8s", async () => {
			process.env.DISABLE_PERMISSION_CHECKS = "true";
			const fake = createFakeK8s();
			const report = await evaluatePermissions(
				fake.context,
				"default",
				"cluster",
				true,
			);
			expect(report.configuredFlags.mode).toBe("cluster");
			expect(report.configuredFlags.namespace).toBe("default");
			expect(report.disabledTools).toEqual([]);
			for (const tool of ALL_RBAC_TOOLS) {
				expect(report.enabledTools).toContain(tool);
			}
			expect(report.permissions.pods.create).toBe(true);
			expect(report.permissions["pods/log"].get).toBe(true);
			expect(report.permissions.configmaps.get).toBe(true);
			expect(fake.operations).toHaveLength(0);
		});
	});

	describe("evaluatePermissions & Permission Denial Matrix", () => {
		test("all permissions granted -> all REQUIRED_PERMISSIONS tools + diagnostic tools enabled", async () => {
			const fake = createFakeK8s({ defaultRbacAllowed: true });

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			for (const tool of ALL_RBAC_TOOLS) {
				expect(report.enabledTools).toContain(tool);
			}
			for (const tool of ALWAYS_ENABLED) {
				expect(report.enabledTools).toContain(tool);
			}
			expect(report.disabledTools).toHaveLength(0);
			expect(report.permissions["pods/log"]?.get).toBe(true);
		});

		test("pods denied -> pod/workspace tools & create_pod_from_template disabled, template tools enabled", async () => {
			const fake = createFakeK8s({
				rbacRules: (attrs) => attrs.resource !== "pods",
			});

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			for (const tool of POD_TOOLS) {
				expect(report.disabledTools).toContain(tool);
			}
			expect(report.disabledTools).toContain("create_pod_from_template");
			for (const tool of CONFIGMAP_WRITE_TOOLS) {
				expect(report.enabledTools).toContain(tool);
			}
			for (const tool of ALWAYS_ENABLED) {
				expect(report.enabledTools).toContain(tool);
			}
		});

		test("pods/log subresource denied -> only get_pod_logs disabled while get_pod remains enabled", async () => {
			const fake = createFakeK8s({
				rbacRules: (attrs) =>
					!(attrs.resource === "pods" && attrs.subresource === "log"),
			});

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			expect(report.permissions["pods/log"]?.get).toBe(false);
			expect(report.permissions.pods?.get).toBe(true);
			expect(report.disabledTools).toEqual(["get_pod_logs"]);
			expect(report.enabledTools).toContain("get_pod");
		});

		test("aligned REQUIRED_PERMISSIONS verbs gate delete_pod, patch_pod, get_workspace, spawn/stop/events, and upgrade_workspace", async () => {
			// Deny pods:get only -> get_pod, delete_pod, patch_pod, get_pod_logs, upgrade_workspace disabled
			const fakeNoGet = createFakeK8s({
				rbacRules: (attrs) =>
					!(attrs.resource === "pods" && attrs.verb === "get"),
			});
			const noGetReport = await evaluatePermissions(
				fakeNoGet.context,
				"ns-a",
				"cluster",
				true,
			);
			expect(noGetReport.disabledTools).toEqual(
				expect.arrayContaining([
					"get_pod",
					"delete_pod",
					"patch_pod",
					"get_pod_logs",
					"upgrade_workspace",
					"upgrade_all_workspaces",
				]),
			);
			expect(noGetReport.enabledTools).toContain("get_workspace");
			expect(noGetReport.enabledTools).toContain("spawn_workspace");
			expect(noGetReport.enabledTools).toContain("stop_workspace");

			// Deny pods:list only -> list_pods, list_workspaces, get_workspace, spawn/stop/events, upgrade_workspace, upgrade_all_workspaces disabled
			clearPermissionCache();
			const fakeNoList = createFakeK8s({
				rbacRules: (attrs) =>
					!(attrs.resource === "pods" && attrs.verb === "list"),
			});
			const noListReport = await evaluatePermissions(
				fakeNoList.context,
				"ns-a",
				"cluster",
				true,
			);
			expect(noListReport.disabledTools).toEqual(
				expect.arrayContaining([
					"list_pods",
					"list_workspaces",
					"get_workspace",
					"spawn_workspace",
					"stop_workspace",
					"get_workspace_events",
					"upgrade_workspace",
					"upgrade_all_workspaces",
				]),
			);

			// Deny pods:patch only -> patch_pod and upgrade_workspace disabled
			clearPermissionCache();
			const fakeNoPatch = createFakeK8s({
				rbacRules: (attrs) =>
					!(attrs.resource === "pods" && attrs.verb === "patch"),
			});
			const noPatchReport = await evaluatePermissions(
				fakeNoPatch.context,
				"ns-a",
				"cluster",
				true,
			);
			expect(noPatchReport.disabledTools).toEqual([
				"patch_pod",
				"upgrade_workspace",
				"upgrade_all_workspaces",
			]);
		});

		test("configmaps denied -> template write tools disabled, pod tools enabled, template read works (ADR-010)", async () => {
			const fake = createFakeK8s({
				rbacRules: (attrs) => attrs.resource !== "configmaps",
			});

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			for (const tool of CONFIGMAP_WRITE_TOOLS) {
				expect(report.disabledTools).toContain(tool);
			}
			expect(report.disabledTools).toContain("create_pod_from_template");
			expect(report.enabledTools).toContain("list_templates");
			expect(report.enabledTools).toContain("get_template");
			for (const tool of POD_TOOLS) {
				expect(report.enabledTools).toContain(tool);
			}
			for (const tool of ALWAYS_ENABLED) {
				expect(report.enabledTools).toContain(tool);
			}
		});

		test("namespaces denied in cluster mode -> only list_namespaces disabled; namespaced mode skips SSAR for namespaces", async () => {
			const fake = createFakeK8s({
				rbacRules: (attrs) => attrs.resource !== "namespaces",
			});

			const clusterReport = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);
			expect(clusterReport.disabledTools).toEqual(["list_namespaces"]);
			for (const tool of ALWAYS_ENABLED) {
				expect(clusterReport.enabledTools).toContain(tool);
			}

			fake.clearOperations();
			const nsReport = await evaluatePermissions(
				fake.context,
				"test-ns",
				"namespaced",
				true,
			);
			expect(nsReport.disabledTools).toEqual([]);
			expect(nsReport.enabledTools).toContain("list_namespaces");
			const ssarResources = fake.operations
				.filter((op) => op.op === "createSelfSubjectAccessReview")
				.map(
					(op) =>
						(
							op.args as {
								body: { spec: { resourceAttributes: { resource?: string } } };
							}
						).body.spec.resourceAttributes.resource,
				);
			expect(ssarResources).not.toContain("namespaces");
		});

		test("all permissions denied -> only diagnostic tools remain", async () => {
			const fake = createFakeK8s({ defaultRbacAllowed: false });

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			for (const tool of ALL_RBAC_TOOLS) {
				expect(report.disabledTools).toContain(tool);
			}
			expect(report.enabledTools).toEqual(ALWAYS_ENABLED);
		});

		test("K8s auth API unreachable -> degrades same as all denied", async () => {
			const fake = createFakeK8s();
			fake.injectFault("createSelfSubjectAccessReview", {
				network: "ECONNREFUSED",
			});

			const report = await evaluatePermissions(
				fake.context,
				"test-ns",
				"cluster",
				true,
			);

			for (const tool of ALL_RBAC_TOOLS) {
				expect(report.disabledTools).toContain(tool);
			}
			expect(report.enabledTools).toEqual(ALWAYS_ENABLED);
		});
	});

	describe("Caching, Singleflight, TTL, & Transient Error Non-Caching", () => {
		function countSsarOps(fake: FakeK8s): number {
			return fake.operations.filter(
				(op) => op.op === "createSelfSubjectAccessReview",
			).length;
		}

		test("scopes cache by (namespace, mode) and respects 5-minute TTL + clearPermissionCache", async () => {
			let nowMs = 1_000_000;
			Date.now = () => nowMs;

			const fake = createFakeK8s({ defaultRbacAllowed: true });

			// First call for (ns-1, cluster)
			await evaluatePermissions(fake.context, "ns-1", "cluster");
			const singleBatchCount = countSsarOps(fake);
			expect(singleBatchCount).toBeGreaterThan(0);

			// Second call within TTL -> cached (0 extra SSAR ops)
			nowMs += 60_000;
			await evaluatePermissions(fake.context, "ns-1", "cluster");
			expect(countSsarOps(fake)).toBe(singleBatchCount);

			// Different namespace -> separate cache key
			await evaluatePermissions(fake.context, "ns-2", "cluster");
			expect(countSsarOps(fake)).toBe(singleBatchCount * 2);

			// Different mode -> separate cache key
			await evaluatePermissions(fake.context, "ns-1", "namespaced");
			const afterNsModeCount = countSsarOps(fake);
			expect(afterNsModeCount).toBeGreaterThan(singleBatchCount * 2);

			// Advance past 5-minute TTL -> expires and re-evaluates
			nowMs += PERMISSION_CACHE_TTL_MS + 1;
			await evaluatePermissions(fake.context, "ns-1", "cluster");
			expect(countSsarOps(fake)).toBe(afterNsModeCount + singleBatchCount);

			// clearPermissionCache forces fresh evaluation
			clearPermissionCache();
			await evaluatePermissions(fake.context, "ns-1", "cluster");
			expect(countSsarOps(fake)).toBe(afterNsModeCount + singleBatchCount * 2);
		});

		test("coalesces concurrent in-flight evaluations for the same (namespace, mode)", async () => {
			let slowEvalStarted = 0;
			const fake = createFakeK8s({
				rbacRules: async () => {
					slowEvalStarted += 1;
					await new Promise((r) => setTimeout(r, 15));
					return true;
				},
			});

			const [r1, r2, r3] = await Promise.all([
				evaluatePermissions(fake.context, "ns-conc", "cluster"),
				evaluatePermissions(fake.context, "ns-conc", "cluster"),
				evaluatePermissions(fake.context, "ns-conc", "cluster"),
			]);

			expect(r1).toEqual(r2);
			expect(r2).toEqual(r3);
			expect(slowEvalStarted).toBe(countSsarOps(fake));
			// Only 1 batch of SSAR checks ran, not 3x
			const singleExpected = new Set(
				Object.values(REQUIRED_PERMISSIONS)
					.flat()
					.map((p) => `${p.verb}:${p.resource}:${p.subresource ?? ""}`),
			).size;
			expect(countSsarOps(fake)).toBe(singleExpected);
		});

		test("does NOT cache transient connectivity or 5xx SSAR failures", async () => {
			const fake = createFakeK8s({ defaultRbacAllowed: true });

			// Fail the first SSAR call with 503 Service Unavailable
			fake.injectFault("createSelfSubjectAccessReview", {
				statusCode: 503,
				message: "Service Unavailable",
				times: 1,
			});

			const degraded = await evaluatePermissions(
				fake.context,
				"ns-transient",
				"cluster",
			);
			// At least one tool became disabled because that SSAR check failed
			expect(degraded.disabledTools.length).toBeGreaterThan(0);

			// Immediate retry must NOT serve the broken cached report
			fake.clearOperations();
			const recovered = await evaluatePermissions(
				fake.context,
				"ns-transient",
				"cluster",
			);
			expect(countSsarOps(fake)).toBeGreaterThan(0);
			expect(recovered.disabledTools).toEqual([]);
		});
	});
});
