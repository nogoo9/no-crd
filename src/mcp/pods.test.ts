import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import http from "node:http";
import { ANNOTATION_KEYS } from "~/config/index.js";
import { clearPermissionCache } from "~/k8s/index.js";
import {
	createMcpTestHarness,
	type McpTestHarness,
} from "~/test-utils/index.js";

const ENV_KEYS = [
	"AUTH_ENABLED",
	"AUTH_ADMIN_ROLE",
	"AUTH_ADMIN_USERS",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"DISABLE_PERMISSION_CHECKS",
	"MANAGED_ONLY",
	"REGISTRY_URL",
	"MODE",
	"NAMESPACE",
];

describe("Pods MCP Tools", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let harness: McpTestHarness | null = null;
	let registryServer: http.Server | null = null;

	const adminJwt = {
		sub: "admin-user",
		scope: "nogoo9:admin nogoo9:write nogoo9:read",
		realm_access: { roles: ["nogoo9-admin"] },
	};
	const devAliceJwt = {
		sub: "alice",
		scope: "nogoo9:write nogoo9:read",
		realm_access: { roles: ["developer"] },
	};
	const viewerWithWriteScopeJwt = {
		sub: "reader-writer",
		scope: "nogoo9:write nogoo9:read",
		realm_access: { roles: ["viewer"] },
	};
	const viewerReadOnlyJwt = {
		sub: "reader-only",
		scope: "nogoo9:read",
		realm_access: { roles: ["viewer"] },
	};

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.AUTH_ENABLED = "false";
		process.env.MANAGED_ONLY = "true";
		process.env.DISABLE_PERMISSION_CHECKS = "true";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "developer";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.REGISTRY_URL;
		delete process.env.MODE;
		delete process.env.NAMESPACE;
	});

	afterEach(async () => {
		if (harness) {
			await harness.close();
			harness = null;
		}
		if (registryServer) {
			await new Promise<void>((resolve) =>
				registryServer!.close(() => resolve()),
			);
			registryServer = null;
		}
		for (const k of ENV_KEYS) {
			if (savedEnv[k] === undefined) {
				delete process.env[k];
			} else {
				process.env[k] = savedEnv[k];
			}
		}
		clearPermissionCache();
	});

	test("registers all pod tools via McpServer", async () => {
		harness = await createMcpTestHarness();
		const { tools } = await harness.listToolsAs();
		const names = tools.map((t) => t.name);
		expect(names).toContain("list_pods");
		expect(names).toContain("get_pod");
		expect(names).toContain("create_pod");
		expect(names).toContain("delete_pod");
		expect(names).toContain("patch_pod");
		expect(names).toContain("get_pod_logs");
		expect(names).toContain("list_namespaces");
		expect(names).toContain("list_registry_images");
	});

	test("list_pods computes unmanagedCount accurately without counting other users' managed pods", async () => {
		process.env.AUTH_ENABLED = "true";
		process.env.MANAGED_ONLY = "true";

		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "alice-managed",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					spec: { containers: [{ name: "main", image: "node:20" }] },
				},
				{
					metadata: {
						name: "bob-managed",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
							[ANNOTATION_KEYS.USER_SUB]: "bob",
						},
					},
					spec: { containers: [{ name: "main", image: "node:20" }] },
				},
				{
					metadata: {
						name: "unmanaged-system-pod",
						namespace: "nogoo9",
						labels: { app: "coredns" },
					},
					spec: { containers: [{ name: "dns", image: "coredns:latest" }] },
				},
			],
		});

		const aliceRes = await harness.callToolAs(devAliceJwt, "list_pods", {
			namespace: "nogoo9",
		});
		expect(aliceRes.isError).toBeUndefined();
		const alicePods = aliceRes.structuredContent?.pods as Array<{
			name: string;
		}>;
		expect(alicePods.map((p) => p.name)).toEqual(["alice-managed"]);
		// Only unmanaged-system-pod is unmanaged (NOT bob-managed!)
		expect(aliceRes.structuredContent?.unmanagedCount).toBe(1);

		const adminRes = await harness.callToolAs(adminJwt, "list_pods", {
			namespace: "nogoo9",
		});
		const adminPods = adminRes.structuredContent?.pods as Array<{
			name: string;
		}>;
		expect(adminPods.map((p) => p.name).sort()).toEqual([
			"alice-managed",
			"bob-managed",
		]);
		expect(adminRes.structuredContent?.unmanagedCount).toBe(1);
	});

	test("managed-only access blocks unmanaged pods even for admin, and allows when MANAGED_ONLY=false", async () => {
		process.env.AUTH_ENABLED = "true";
		process.env.MANAGED_ONLY = "true";

		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "unmanaged-pod",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.USER_SUB]: "admin-user" },
					},
					spec: { containers: [{ name: "c", image: "alpine" }] },
				},
			],
		});

		const getBlocked = await harness.callToolAs(adminJwt, "get_pod", {
			name: "unmanaged-pod",
		});
		expect(getBlocked.isError).toBe(true);
		expect(getBlocked.text).toContain("not found or access denied");

		const delBlocked = await harness.callToolAs(adminJwt, "delete_pod", {
			name: "unmanaged-pod",
		});
		expect(delBlocked.isError).toBe(true);
		expect(delBlocked.text).toContain("not found or access denied");
		expect(harness.fake.getPod("unmanaged-pod", "nogoo9")).toBeDefined();

		process.env.MANAGED_ONLY = "false";
		const getAllowed = await harness.callToolAs(adminJwt, "get_pod", {
			name: "unmanaged-pod",
		});
		expect(getAllowed.isError).toBeUndefined();
	});

	test("enforces per-user isolation and strict admin scope checks across get_pod, delete_pod, patch_pod, get_pod_logs", async () => {
		process.env.AUTH_ENABLED = "true";

		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "bob-pod",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
							[ANNOTATION_KEYS.USER_SUB]: "bob",
						},
					},
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
		});
		harness.fake.setPodLog("bob-pod", "secret-bob-log", {
			namespace: "nogoo9",
			container: "agent",
		});

		const adminMissingScope = {
			sub: "admin-user",
			scope: "nogoo9:write nogoo9:read",
			realm_access: { roles: ["nogoo9-admin"] },
		};

		// Non-admin & admin-missing-scope cannot access bob's pod
		for (const jwt of [devAliceJwt, adminMissingScope]) {
			const g = await harness.callToolAs(jwt, "get_pod", { name: "bob-pod" });
			expect(g.isError).toBe(true);
			const l = await harness.callToolAs(jwt, "get_pod_logs", {
				name: "bob-pod",
			});
			expect(l.isError).toBe(true);
			const p = await harness.callToolAs(jwt, "patch_pod", {
				name: "bob-pod",
				patch: { metadata: { annotations: { note: "x" } } },
			});
			expect(p.isError).toBe(true);
			const d = await harness.callToolAs(jwt, "delete_pod", {
				name: "bob-pod",
			});
			expect(d.isError).toBe(true);
		}
		expect(harness.fake.getPod("bob-pod", "nogoo9")).toBeDefined();

		// Real admin can read logs, patch, and delete bob's managed pod
		const logs = await harness.callToolAs(adminJwt, "get_pod_logs", {
			name: "bob-pod",
		});
		expect(logs.isError).toBeUndefined();
		expect(logs.structuredContent?.logs).toBe("secret-bob-log");

		const del = await harness.callToolAs(adminJwt, "delete_pod", {
			name: "bob-pod",
		});
		expect(del.isError).toBeUndefined();
		expect(harness.fake.getPod("bob-pod", "nogoo9")).toBeUndefined();
	});

	test("ADR-020: viewer role with nogoo9:write scope can manage own pods via create_pod, patch_pod, delete_pod", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness();

		// Reader without nogoo9:write scope is blocked
		const blockedCreate = await harness.callToolAs(
			viewerReadOnlyJwt,
			"create_pod",
			{
				name: "reader-pod",
				containers: [{ name: "main", image: "alpine" }],
			},
		);
		expect(blockedCreate.isError).toBe(true);
		expect(blockedCreate.text).toContain("Forbidden");

		// Reader WITH viewer role + nogoo9:write scope succeeds
		const created = await harness.callToolAs(
			viewerWithWriteScopeJwt,
			"create_pod",
			{
				name: "reader-pod",
				containers: [{ name: "main", image: "alpine" }],
			},
		);
		expect(created.isError).toBeUndefined();
		expect(
			harness.fake.getPod("reader-pod", "nogoo9")?.metadata?.labels?.[
				ANNOTATION_KEYS.USER_SUB
			],
		).toBe("reader-writer");

		const patched = await harness.callToolAs(
			viewerWithWriteScopeJwt,
			"patch_pod",
			{
				name: "reader-pod",
				patch: {
					metadata: {
						annotations: {
							"custom.io/note": "updated",
							[ANNOTATION_KEYS.WORKSPACE_NAME]: "My Pod",
						},
					},
				},
			},
		);
		expect(patched.isError).toBeUndefined();
		expect(
			harness.fake.getPod("reader-pod", "nogoo9")?.metadata?.annotations?.[
				ANNOTATION_KEYS.WORKSPACE_NAME
			],
		).toBe("My Pod");

		const deleted = await harness.callToolAs(
			viewerWithWriteScopeJwt,
			"delete_pod",
			{
				name: "reader-pod",
			},
		);
		expect(deleted.isError).toBeUndefined();
		expect(harness.fake.getPod("reader-pod", "nogoo9")).toBeUndefined();
	});

	test("security hardening: rejects reserved labels, reserved control annotations, and unsafe non-admin pod specs/patches", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "alice-pod",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					spec: { containers: [{ name: "main", image: "node:20" }] },
				},
			],
		});

		// Forged jwtPayload in args cannot bypass auth
		const forged = await harness.callToolAs(undefined, "list_pods", {
			jwtPayload: adminJwt,
		});
		expect(forged.isError).toBe(true);

		// Reserved labels in create_pod & patch_pod
		const badLabelCreate = await harness.callToolAs(devAliceJwt, "create_pod", {
			name: "bad-label-pod",
			containers: [{ name: "c", image: "alpine" }],
			labels: { app: "nogoo9-mcp" },
		});
		expect(badLabelCreate.isError).toBe(true);
		expect(badLabelCreate.text).toContain("Reserved pod label 'app'");

		const badLabelPatch = await harness.callToolAs(devAliceJwt, "patch_pod", {
			name: "alice-pod",
			patch: { metadata: { labels: { "nogoo9/user-sub": null } } },
		});
		expect(badLabelPatch.isError).toBe(true);
		expect(badLabelPatch.text).toContain(
			"Reserved pod label 'nogoo9/user-sub'",
		);

		// Reserved control annotations in create_pod & patch_pod
		for (const key of [
			ANNOTATION_KEYS.TEMPLATE_REF,
			ANNOTATION_KEYS.WORKSPACE_AUTH_MODE,
			ANNOTATION_KEYS.IAM_ROLE_ARN,
			ANNOTATION_KEYS.USER_SUB,
			ANNOTATION_KEYS.ALLOWED_ROLES,
			ANNOTATION_KEYS.INIT_COMMAND,
			"nogoo9/api.stats.port",
		]) {
			const badPatch = await harness.callToolAs(devAliceJwt, "patch_pod", {
				name: "alice-pod",
				patch: { metadata: { annotations: { [key]: "tampered" } } },
			});
			expect(badPatch.isError).toBe(true);
			expect(badPatch.text).toContain(`Reserved pod annotation '${key}'`);
		}

		// Non-admin unsafe spec fields blocked in create_pod
		const unsafeSpecs: Array<Record<string, unknown>> = [
			{ hostNetwork: true, containers: [{ name: "c", image: "alpine" }] },
			{
				containers: [
					{ name: "c", image: "alpine", securityContext: { privileged: true } },
				],
			},
			{
				containers: [{ name: "c", image: "alpine" }],
				volumes: [{ name: "hp", hostPath: { path: "/etc" } }],
			},
			{
				serviceAccountName: "cluster-admin",
				containers: [{ name: "c", image: "alpine" }],
			},
		];
		for (let i = 0; i < unsafeSpecs.length; i++) {
			const res = await harness.callToolAs(devAliceJwt, "create_pod", {
				name: `unsafe-${i}`,
				...unsafeSpecs[i],
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Forbidden");
		}

		// Admin CAN create privileged pod
		const adminPrivileged = await harness.callToolAs(adminJwt, "create_pod", {
			name: "admin-priv",
			hostNetwork: true,
			containers: [{ name: "c", image: "alpine" }],
		});
		expect(adminPrivileged.isError).toBeUndefined();

		// Non-admin unsafe patch fields blocked in patch_pod
		for (const specPatch of [
			{ hostNetwork: true },
			{ serviceAccountName: "evil-sa" },
			{ volumes: [{ name: "hp", hostPath: { path: "/" } }] },
			{
				containers: [{ name: "main", securityContext: { privileged: true } }],
			},
		]) {
			const badPatch = await harness.callToolAs(devAliceJwt, "patch_pod", {
				name: "alice-pod",
				patch: { spec: specPatch },
			});
			expect(badPatch.isError).toBe(true);
			expect(badPatch.text).toContain("Forbidden");
		}
	});

	test("list_registry_images reads REGISTRY_URL dynamically and queries a real HTTP registry server", async () => {
		registryServer = http.createServer((req, res) => {
			if (req.url === "/v2/_catalog") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(
					JSON.stringify({
						repositories: ["nogoo9/node", "nogoo9/python", "other/redis"],
					}),
				);
				return;
			}
			if (req.url === "/v2/nogoo9/node/tags/list") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ tags: ["20", "22"] }));
				return;
			}
			if (req.url === "/v2/nogoo9/python/tags/list") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ tags: ["3.12"] }));
				return;
			}
			res.writeHead(404);
			res.end();
		});
		await new Promise<void>((resolve) =>
			registryServer!.listen(0, "127.0.0.1", () => resolve()),
		);
		const addr = registryServer.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;

		harness = await createMcpTestHarness();

		// Before REGISTRY_URL is set -> empty
		const unconfigured = await harness.callToolAs(
			undefined,
			"list_registry_images",
		);
		expect(unconfigured.isError).toBeUndefined();
		expect(unconfigured.structuredContent?.images).toEqual([]);

		// Set REGISTRY_URL AFTER server registration -> handler reads dynamically!
		process.env.REGISTRY_URL = `http://127.0.0.1:${port}`;
		const res = await harness.callToolAs(undefined, "list_registry_images", {
			repository: "nogoo9/",
		});
		expect(res.isError).toBeUndefined();
		expect(res.structuredContent?.images).toEqual([
			`127.0.0.1:${port}/nogoo9/node:20`,
			`127.0.0.1:${port}/nogoo9/node:22`,
			`127.0.0.1:${port}/nogoo9/python:3.12`,
		]);
	});
});
