import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANNOTATION_KEYS } from "~/config/index.js";
import { clearPermissionCache } from "~/k8s/index.js";
import {
	createMcpTestHarness,
	type McpTestHarness,
} from "~/test-utils/index.js";

const ENV_KEYS = [
	"NODE_ENV",
	"AUTH_ENABLED",
	"AUTH_ADMIN_ROLE",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"DISABLE_PERMISSION_CHECKS",
	"TEMPLATES_DIR",
	"BUILTIN_TEMPLATES",
	"MODE",
	"NAMESPACE",
];

async function waitUntil(
	predicate: () => boolean,
	timeoutMs = 2000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
		}
		await new Promise((r) => setTimeout(r, 5));
	}
}

describe("Spawner MCP Tools - Upgrades", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let harness: McpTestHarness | null = null;
	let tempDir: string | null = null;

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
	const devBobJwt = {
		sub: "bob",
		scope: "nogoo9:write nogoo9:read",
		realm_access: { roles: ["developer"] },
	};

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.NODE_ENV = "test";
		process.env.AUTH_ENABLED = "true";
		process.env.DISABLE_PERMISSION_CHECKS = "true";
		process.env.BUILTIN_TEMPLATES = "false";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "developer";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		delete process.env.TEMPLATES_DIR;
		delete process.env.MODE;
		delete process.env.NAMESPACE;
	});

	afterEach(async () => {
		if (harness) {
			await harness.close();
			harness = null;
		}
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
			tempDir = null;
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

	test("side-by-side upgrade preserves user metadata/env/mounts while letting v2 annotations & defaults win and stripping stale errors", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-alice-v1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-sbs",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
							[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/node-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
							[ANNOTATION_KEYS.WORKSPACE_NAME]: "Alice Sandbox",
							[ANNOTATION_KEYS.WORKSPACE_PORT]: "3000",
							[ANNOTATION_KEYS.INIT_COMMAND]: "echo old-init",
							[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth",
							"nogoo9/last-upgrade-error": "stale error from previous attempt",
							"custom.io/team": "ml-platform",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: {
						serviceAccountName: "ws-sa-ws-sbs",
						containers: [
							{
								name: "workspace",
								image: "node:18",
								env: [
									{ name: "APP_MODE", value: "v1-default" },
									{ name: "CUSTOM_ENV", value: "keep-me" },
									{ name: "REQ_TOKEN", value: "secret-ctx" },
								],
								volumeMounts: [{ name: "custom-vol", mountPath: "/custom" }],
							},
							{
								name: "helper",
								image: "busybox:1.36",
								env: [{ name: "HELPER_CUSTOM", value: "yes" }],
							},
						],
						volumes: [{ name: "custom-vol", emptyDir: {} }],
					},
				},
			],
			configMaps: [
				{
					metadata: {
						name: "node-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0",
							[ANNOTATION_KEYS.WORKSPACE_PORT]: "8080",
							[ANNOTATION_KEYS.INIT_IMAGE]: "alpine:3.19",
							[ANNOTATION_KEYS.INIT_COMMAND]: "echo new-v2-init",
							[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
							[ANNOTATION_KEYS.REQUIRED_CONTEXT]: "REQ_TOKEN",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [
								{
									name: "workspace",
									image: "node:20",
									env: [{ name: "APP_MODE", value: "v2-default" }],
								},
								{
									name: "helper",
									image: "busybox:1.37",
									env: [{ name: "HELPER_V2", value: "new" }],
								},
							],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				phase: "Running",
				podIP: "10.0.0.22",
			},
		});

		const res = await harness.callToolAs(adminJwt, "upgrade_workspace", {
			id: "ws-sbs",
			namespace: "nogoo9",
		});
		expect(res.isError).toBeUndefined();
		expect(res.structuredContent?.status).toBe("upgrading");
		const newPodName = res.structuredContent?.podName as string;

		// Wait for background side-by-side upgrade to delete old pod
		await waitUntil(() => !harness!.fake.getPod("ws-alice-v1", "nogoo9"));

		const newPod = harness.fake.getPod(newPodName, "nogoo9")!;
		expect(newPod).toBeDefined();

		// Preserves original owner (alice), display name, template-ref, and non-nogoo9 custom annotations
		expect(newPod.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe("alice");
		expect(newPod.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"alice",
		);
		expect(newPod.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_NAME]).toBe(
			"Alice Sandbox",
		);
		expect(newPod.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_REF]).toBe(
			"nogoo9/node-tmpl",
		);
		expect(newPod.metadata?.annotations?.["custom.io/team"]).toBe(
			"ml-platform",
		);

		// v2 template annotations win over v1 annotations & stale last-upgrade-error is stripped
		expect(
			newPod.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_VERSION],
		).toBe("2.0.0");
		expect(newPod.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_PORT]).toBe(
			"8080",
		);
		expect(newPod.metadata?.annotations?.[ANNOTATION_KEYS.INIT_COMMAND]).toBe(
			"echo new-v2-init",
		);
		expect(
			newPod.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE],
		).toBe("inject-headers");
		expect(
			newPod.metadata?.annotations?.["nogoo9/last-upgrade-error"],
		).toBeUndefined();

		// v2 template defaults preserved; custom/required-context env vars & mounts preserved across matching container names
		const wsContainer = newPod.spec?.containers?.find(
			(c) => c.name === "workspace",
		);
		expect(wsContainer).toBeDefined();
		expect(wsContainer?.image).toBe("node:20");
		expect(wsContainer?.env).toContainEqual({
			name: "APP_MODE",
			value: "v2-default",
		});
		expect(wsContainer?.env).toContainEqual({
			name: "CUSTOM_ENV",
			value: "keep-me",
		});
		expect(wsContainer?.env).toContainEqual({
			name: "REQ_TOKEN",
			value: "secret-ctx",
		});
		expect(wsContainer?.volumeMounts).toContainEqual({
			name: "custom-vol",
			mountPath: "/custom",
		});

		const helperContainer = newPod.spec?.containers?.find(
			(c) => c.name === "helper",
		);
		expect(helperContainer).toBeDefined();
		expect(helperContainer?.env).toContainEqual({
			name: "HELPER_V2",
			value: "new",
		});
		expect(helperContainer?.env).toContainEqual({
			name: "HELPER_CUSTOM",
			value: "yes",
		});
	});

	test("RWO PVC recreate-style upgrade deletes old pod and awaits 404 BEFORE creating new pod (even when PVC is only in v2 spec)", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-pvc-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pvc",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/pvc-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.15" },
					spec: {
						containers: [{ name: "workspace", image: "node:18" }],
					},
				},
			],
			configMaps: [
				{
					metadata: {
						name: "pvc-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "workspace", image: "node:20" }],
							// PVC introduced in v2 template spec
							volumes: [
								{
									name: "data",
									persistentVolumeClaim: { claimName: "pvc-alice" },
								},
							],
						}),
					},
				},
			],
		});

		const res = await harness.callToolAs(devAliceJwt, "upgrade_workspace", {
			id: "ws-pvc",
			namespace: "nogoo9",
		});
		expect(res.isError).toBeUndefined();
		const newPodName = res.structuredContent?.podName as string;

		await waitUntil(() => Boolean(harness!.fake.getPod(newPodName, "nogoo9")));
		expect(harness.fake.getPod("ws-pvc-old", "nogoo9")).toBeUndefined();

		const ops = harness.fake.operations.map((o) => o.op);
		const delIdx = ops.indexOf("deleteNamespacedPod");
		const createIdx = ops.indexOf("createNamespacedPod");
		expect(delIdx).toBeGreaterThan(-1);
		expect(createIdx).toBeGreaterThan(delIdx);

		// Also verify recreate failure records nogoo9/last-upgrade-error on oldPodName
		harness.fake.putPod({
			metadata: {
				name: "ws-pvc-fail-old",
				namespace: "nogoo9",
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pvc-fail",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
				annotations: {
					[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/pvc-tmpl",
					[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
				},
			},
			spec: {
				containers: [{ name: "workspace", image: "node:18" }],
				volumes: [
					{
						name: "data",
						persistentVolumeClaim: { claimName: "pvc-fail" },
					},
				],
			},
		});
		harness.fake.injectFault("deleteNamespacedPod", {
			name: "ws-pvc-fail-old",
			namespace: "nogoo9",
			statusCode: 500,
			message: "apiserver delete error",
			times: 1,
		});

		const failRes = await harness.callToolAs(devAliceJwt, "upgrade_workspace", {
			id: "ws-pvc-fail",
			namespace: "nogoo9",
		});
		expect(failRes.isError).toBeUndefined();

		await waitUntil(() =>
			Boolean(
				harness!.fake.getPod("ws-pvc-fail-old", "nogoo9")?.metadata
					?.annotations?.["nogoo9/last-upgrade-error"],
			),
		);
		expect(
			harness.fake.getPod("ws-pvc-fail-old", "nogoo9")?.metadata?.annotations?.[
				"nogoo9/last-upgrade-error"
			],
		).toContain("apiserver delete error");
	});

	test("upgrade_workspace enforces template RBAC, ownership, namespaced mode, and rejects concurrent upgrades", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-alice-rbac",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-rbac",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/restricted-v2",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.5" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-busy-1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-busy",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/open-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.6" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-ws-busy-up-112233",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-busy",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/open-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0",
						},
					},
					status: { phase: "Pending" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "restricted-v2",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0",
							[ANNOTATION_KEYS.ALLOWED_ROLES]: "lead-dev",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "open-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
		});

		// Bob cannot upgrade Alice's workspace
		const bobDenied = await harness.callToolAs(devBobJwt, "upgrade_workspace", {
			id: "ws-rbac",
		});
		expect(bobDenied.isError).toBe(true);

		// Alice lacks lead-dev role required by v2 template -> blocked!
		const aliceRbacBlocked = await harness.callToolAs(
			devAliceJwt,
			"upgrade_workspace",
			{ id: "ws-rbac" },
		);
		expect(aliceRbacBlocked.isError).toBe(true);
		expect(aliceRbacBlocked.text).toContain("Missing required role");

		// Concurrent upgrade on ws-busy (already has active -up- pod) -> Conflict!
		const conflict = await harness.callToolAs(
			devAliceJwt,
			"upgrade_workspace",
			{ id: "ws-busy" },
		);
		expect(conflict.isError).toBe(true);
		expect(conflict.text).toContain("already has an upgrade in progress");

		// Cross-namespace templateRef rejected in MODE=namespaced
		process.env.MODE = "namespaced";
		harness.fake.putPod({
			metadata: {
				name: "ws-alice-cross",
				namespace: "nogoo9",
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-cross",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
				annotations: {
					[ANNOTATION_KEYS.TEMPLATE_REF]: "other-ns/open-tmpl",
					[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
				},
			},
			spec: { containers: [{ name: "agent", image: "node:18" }] },
		});
		const crossRes = await harness.callToolAs(adminJwt, "upgrade_workspace", {
			id: "ws-cross",
		});
		expect(crossRes.isError).toBe(true);
		expect(crossRes.text).toContain("Cross-namespace template reference");
	});

	test("side-by-side upgrade fast-fails on ImagePullBackOff, records last-upgrade-error, and cleans up failed pod", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-fastfail-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-ff",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/bad-img-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "bad-img-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "bad/image:missing" }],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				status: {
					phase: "Pending",
					containerStatuses: [
						{
							name: "agent",
							ready: false,
							restartCount: 0,
							image: "bad/image:missing",
							imageID: "",
							state: {
								waiting: {
									reason: "ImagePullBackOff",
									message: "Back-off pulling image",
								},
							},
						},
					],
				},
			},
		});

		const res = await harness.callToolAs(devAliceJwt, "upgrade_workspace", {
			id: "ws-ff",
		});
		expect(res.isError).toBeUndefined();
		const newPodName = res.structuredContent?.podName as string;

		// Fast-fails immediately (no 120-attempt 10-min wait!)
		await waitUntil(
			() =>
				Boolean(
					harness!.fake.getPod("ws-fastfail-old", "nogoo9")?.metadata
						?.annotations?.["nogoo9/last-upgrade-error"],
				) && !harness!.fake.getPod(newPodName, "nogoo9"),
		);
		expect(
			harness.fake.getPod("ws-fastfail-old", "nogoo9")?.metadata?.annotations?.[
				"nogoo9/last-upgrade-error"
			],
		).toContain("ImagePullBackOff");
	});

	test("AUTH_ENABLED=false upgrades labeled pods without user-sub=guest filter mismatch", async () => {
		process.env.AUTH_ENABLED = "false";
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-labeled-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-noauth",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/noauth-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "noauth-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				phase: "Running",
				podIP: "10.0.0.25",
			},
		});

		const res = await harness.callToolAs(undefined, "upgrade_workspace", {
			id: "ws-noauth",
		});
		expect(res.isError).toBeUndefined();
		await waitUntil(() => !harness!.fake.getPod("ws-labeled-old", "nogoo9"));
	});

	test("upgrade_all_workspaces enforces admin, deduplicates multi-pod workspaces, and skips missing templates without false 1.0.0 outdated status", async () => {
		harness = await createMcpTestHarness({
			pods: [
				// Outdated multi-pod workspace (should only trigger ONCE!)
				{
					metadata: {
						name: "ws-multi-old",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-multi",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/tmpl-v2",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-multi-ready",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T10:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-multi",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/tmpl-v2",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.11" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				// v2.0.0 workspace whose template ConfigMap is missing -> must NOT be falsely flagged outdated as 1.0.0!
				{
					metadata: {
						name: "ws-missing-tmpl",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-missing",
							[ANNOTATION_KEYS.USER_SUB]: "bob",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/deleted-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.12" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "tmpl-v2",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				phase: "Running",
				podIP: "10.0.0.99",
			},
		});

		// Non-admin is forbidden
		const nonAdminRes = await harness.callToolAs(
			devAliceJwt,
			"upgrade_all_workspaces",
		);
		expect(nonAdminRes.isError).toBe(true);
		expect(nonAdminRes.text).toContain("Only admin users");

		// Verify ws-missing is NOT reported outdated
		const wsMissingRes = await harness.callToolAs(adminJwt, "get_workspace", {
			id: "ws-missing",
		});
		expect(wsMissingRes.structuredContent?.isOutdated).toBe(false);
		expect(
			wsMissingRes.structuredContent?.latestTemplateVersion,
		).toBeUndefined();

		const allRes = await harness.callToolAs(adminJwt, "upgrade_all_workspaces");
		expect(allRes.isError).toBeUndefined();
		expect(allRes.structuredContent?.upgraded).toEqual(["ws-multi"]);
		expect(allRes.structuredContent?.failed).toEqual([]);

		await waitUntil(() => !harness!.fake.getPod("ws-multi-ready", "nogoo9"));
	});

	test("concurrent Promise.all upgrade_workspace calls trigger in-flight lock and release lock after completion", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-race-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-race",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/race-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "race-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				phase: "Running",
				podIP: "10.0.0.30",
			},
		});

		const [resA, resB] = await Promise.all([
			harness.callToolAs(devAliceJwt, "upgrade_workspace", {
				id: "ws-race",
				namespace: "nogoo9",
			}),
			harness.callToolAs(devAliceJwt, "upgrade_workspace", {
				id: "ws-race",
				namespace: "nogoo9",
			}),
		]);

		const successes = [resA, resB].filter((r) => !r.isError);
		const failures = [resA, resB].filter((r) => r.isError);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(1);
		expect(successes[0].structuredContent?.status).toBe("upgrading");
		expect(failures[0].text).toContain("already has an upgrade in progress");

		const firstNewPodName = successes[0].structuredContent?.podName as string;
		await waitUntil(() => !harness!.fake.getPod("ws-race-old", "nogoo9"));
		// Allow background async finally { inFlightSet.delete } microtask to settle
		await new Promise((r) => setTimeout(r, 10));
		expect(harness.fake.getPod(firstNewPodName, "nogoo9")).toBeDefined();

		const secondUpgrade = await harness.callToolAs(
			devAliceJwt,
			"upgrade_workspace",
			{
				id: "ws-race",
				namespace: "nogoo9",
			},
		);
		expect(secondUpgrade.isError).toBeUndefined();
		expect(secondUpgrade.structuredContent?.status).toBe("upgrading");
		await waitUntil(() => !harness!.fake.getPod(firstNewPodName, "nogoo9"));
	});

	test("un-annotated ConfigMap template resolves latestTemplateVersion 1.0.0 over higher-version local template", async () => {
		tempDir = mkdtempSync(join(tmpdir(), "nogoo9-ver-test-"));
		writeFileSync(
			join(tempDir, "shared-tmpl.yaml"),
			`metadata:
  name: shared-tmpl
  annotations:
    nogoo9/template-version: "2.0.0"
spec:
  containers:
    - name: agent
      image: node:20
`,
		);
		process.env.TEMPLATES_DIR = tempDir;

		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-unann-pod",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-unann",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/shared-tmpl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
			],
			configMaps: [
				{
					metadata: {
						name: "shared-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						// Deliberately NO metadata.annotations!
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:18" }],
						}),
					},
				},
			],
		});

		const res = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-unann",
			namespace: "nogoo9",
		});
		expect(res.isError).toBeUndefined();
		expect(res.structuredContent?.templateVersion).toBe("1.0.0");
		expect(res.structuredContent?.latestTemplateVersion).toBe("1.0.0");
		expect(res.structuredContent?.isOutdated).toBe(false);
	});

	test("get_workspace and list_workspaces report Upgrading during active transition, clean up >2 pods, and roll back on ImagePullBackOff", async () => {
		const now = Date.now();
		const oldTs = new Date(now - 60_000) as any;
		const midTs = new Date(now - 30_000) as any;
		const newTs = new Date(now - 5_000) as any;

		harness = await createMcpTestHarness({
			pods: [
				// 1. Active transition workspace (old Running + new Pending)
				{
					metadata: {
						name: "ws-trans-old",
						namespace: "nogoo9",
						creationTimestamp: oldTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-trans",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.11" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-trans-up-111111",
						namespace: "nogoo9",
						creationTimestamp: newTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-trans",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Pending" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
				// 2. >2 pods workspace where newest is ready
				{
					metadata: {
						name: "ws-3pods-p1",
						namespace: "nogoo9",
						creationTimestamp: oldTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.21" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-3pods-p2",
						namespace: "nogoo9",
						creationTimestamp: midTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.22" },
					spec: { containers: [{ name: "agent", image: "node:19" }] },
				},
				{
					metadata: {
						name: "ws-3pods-p3-new",
						namespace: "nogoo9",
						creationTimestamp: newTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.23" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
				// 3. ImagePullBackOff rollback workspace
				{
					metadata: {
						name: "ws-pullerr-old",
						namespace: "nogoo9",
						creationTimestamp: oldTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pullerr",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.31" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-pullerr-up-222222",
						namespace: "nogoo9",
						creationTimestamp: newTs,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pullerr",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: {
						phase: "Pending",
						containerStatuses: [
							{
								name: "agent",
								ready: false,
								restartCount: 0,
								image: "bad/img:latest",
								imageID: "",
								state: {
									waiting: {
										reason: "ImagePullBackOff",
										message: "Back-off pulling image",
									},
								},
							},
						],
					},
					spec: { containers: [{ name: "agent", image: "bad/img:latest" }] },
				},
			],
		});

		// get_workspace during active transition
		const getTrans = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-trans",
			namespace: "nogoo9",
		});
		expect(getTrans.isError).toBeUndefined();
		expect(getTrans.structuredContent?.status).toBe("Upgrading");
		expect(getTrans.structuredContent?.podName).toBe("ws-trans-old");
		expect(harness.fake.getPod("ws-trans-old", "nogoo9")).toBeDefined();
		expect(harness.fake.getPod("ws-trans-up-111111", "nogoo9")).toBeDefined();

		// list_workspaces triggers active transition, >2 pod cleanup, and ImagePullBackOff rollback
		const listRes = await harness.callToolAs(devAliceJwt, "list_workspaces", {
			namespace: "nogoo9",
		});
		expect(listRes.isError).toBeUndefined();
		const workspaces = listRes.structuredContent?.workspaces as Array<
			Record<string, any>
		>;
		const byId = new Map(workspaces.map((w) => [w.id, w]));

		expect(byId.get("ws-trans")?.status).toBe("Upgrading");
		expect(byId.get("ws-trans")?.podName).toBe("ws-trans-old");

		expect(byId.get("ws-3pods")?.status).toBe("Running");
		expect(byId.get("ws-3pods")?.podName).toBe("ws-3pods-p3-new");
		expect(harness.fake.getPod("ws-3pods-p1", "nogoo9")).toBeUndefined();
		expect(harness.fake.getPod("ws-3pods-p2", "nogoo9")).toBeUndefined();
		expect(harness.fake.getPod("ws-3pods-p3-new", "nogoo9")).toBeDefined();

		expect(byId.get("ws-pullerr")?.status).toBe("Running");
		expect(byId.get("ws-pullerr")?.podName).toBe("ws-pullerr-old");
		expect(
			harness.fake.getPod("ws-pullerr-up-222222", "nogoo9"),
		).toBeUndefined();
		expect(
			harness.fake.getPod("ws-pullerr-old", "nogoo9")?.metadata?.annotations?.[
				"nogoo9/last-upgrade-error"
			],
		).toContain("ImagePullBackOff");

		// Subsequent get_workspace reads persisted last-upgrade-error annotation
		const getPullAfter = await harness.callToolAs(
			devAliceJwt,
			"get_workspace",
			{
				id: "ws-pullerr",
				namespace: "nogoo9",
			},
		);
		expect(getPullAfter.isError).toBeUndefined();
		expect(
			(getPullAfter.structuredContent?.annotations as Record<string, string>)?.[
				"nogoo9/last-upgrade-error"
			],
		).toContain("ImagePullBackOff");

		// Also verify get_workspace directly on >2 pod cleanup and ImagePullBackOff rollback
		harness.fake.putPod({
			metadata: {
				name: "ws-3g-p1",
				namespace: "nogoo9",
				creationTimestamp: new Date("2026-06-08T07:00:00Z") as any,
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods-get",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
			},
			status: { phase: "Running", podIP: "10.0.0.41" },
			spec: { containers: [{ name: "agent", image: "node:18" }] },
		});
		harness.fake.putPod({
			metadata: {
				name: "ws-3g-p2",
				namespace: "nogoo9",
				creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods-get",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
			},
			status: { phase: "Running", podIP: "10.0.0.42" },
			spec: { containers: [{ name: "agent", image: "node:19" }] },
		});
		harness.fake.putPod({
			metadata: {
				name: "ws-3g-p3-new",
				namespace: "nogoo9",
				creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-3pods-get",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
			},
			status: { phase: "Running", podIP: "10.0.0.43" },
			spec: { containers: [{ name: "agent", image: "node:20" }] },
		});
		const get3Pods = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-3pods-get",
			namespace: "nogoo9",
		});
		expect(get3Pods.isError).toBeUndefined();
		expect(get3Pods.structuredContent?.status).toBe("Running");
		expect(get3Pods.structuredContent?.podName).toBe("ws-3g-p3-new");
		expect(harness.fake.getPod("ws-3g-p1", "nogoo9")).toBeUndefined();
		expect(harness.fake.getPod("ws-3g-p2", "nogoo9")).toBeUndefined();

		harness.fake.putPod({
			metadata: {
				name: "ws-pg-old",
				namespace: "nogoo9",
				creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pull-get",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
			},
			status: { phase: "Running", podIP: "10.0.0.51" },
			spec: { containers: [{ name: "agent", image: "node:18" }] },
		});
		harness.fake.putPod({
			metadata: {
				name: "ws-pg-up-333333",
				namespace: "nogoo9",
				creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
				labels: {
					[ANNOTATION_KEYS.TYPE]: "workspace",
					[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-pull-get",
					[ANNOTATION_KEYS.USER_SUB]: "alice",
				},
			},
			status: {
				phase: "Pending",
				containerStatuses: [
					{
						name: "agent",
						ready: false,
						restartCount: 0,
						image: "bad/img:latest",
						imageID: "",
						state: {
							waiting: {
								reason: "ImagePullBackOff",
								message: "Back-off pulling image",
							},
						},
					},
				],
			},
			spec: { containers: [{ name: "agent", image: "bad/img:latest" }] },
		});
		const getPullErr = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-pull-get",
			namespace: "nogoo9",
		});
		expect(getPullErr.isError).toBeUndefined();
		expect(getPullErr.structuredContent?.status).toBe("Running");
		expect(getPullErr.structuredContent?.podName).toBe("ws-pg-old");
		expect(harness.fake.getPod("ws-pg-up-333333", "nogoo9")).toBeUndefined();
		expect(
			harness.fake.getPod("ws-pg-old", "nogoo9")?.metadata?.annotations?.[
				"nogoo9/last-upgrade-error"
			],
		).toContain("ImagePullBackOff");

		const getPullErrAfter = await harness.callToolAs(
			devAliceJwt,
			"get_workspace",
			{
				id: "ws-pull-get",
				namespace: "nogoo9",
			},
		);
		expect(
			(
				getPullErrAfter.structuredContent?.annotations as Record<string, string>
			)?.["nogoo9/last-upgrade-error"],
		).toContain("ImagePullBackOff");
	});

	test("upgrade_workspace blocks non-admin privileged/reserved-label v2 templates while preserving existing ws-sa-* on safe upgrades and stripping ConfigMap template labels", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-alice-hostnet-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-hostnet",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-hostnet",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.10" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-priv-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-priv",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-priv",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.11" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-hp-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-hp",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-hostpath",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.12" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-sa-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-sa",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-sa",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.13" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-app-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-app",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-app-lbl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.14" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-speclbl-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-speclbl",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-spec-lbl",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.15" },
					spec: { containers: [{ name: "agent", image: "node:18" }] },
				},
				{
					metadata: {
						name: "ws-alice-iam-old",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-up-iam",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_REF]: "nogoo9/v2-safe-iam",
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.0.0",
							[ANNOTATION_KEYS.IAM_ROLE_ARN]:
								"arn:aws:iam::123456789012:role/dev-role",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.16" },
					spec: {
						serviceAccountName: "ws-sa-ws-up-iam",
						containers: [{ name: "agent", image: "node:18" }],
					},
				},
			],
			configMaps: [
				{
					metadata: {
						name: "v2-hostnet",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							hostNetwork: true,
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "v2-priv",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [
								{
									name: "agent",
									image: "node:20",
									securityContext: { privileged: true },
								},
							],
						}),
					},
				},
				{
					metadata: {
						name: "v2-hostpath",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							volumes: [{ name: "hp", hostPath: { path: "/etc" } }],
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "v2-sa",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							serviceAccountName: "cluster-admin-sa",
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "v2-app-lbl",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
							app: "nogoo9-mcp",
						},
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "v2-spec-lbl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: { [ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0" },
					},
					data: {
						spec: JSON.stringify({
							labels: { [ANNOTATION_KEYS.TYPE]: "other" },
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "v2-safe-iam",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
							[ANNOTATION_KEYS.USER_SUB]: "admin-user",
							tier: "v2-safe",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.0.0",
							[ANNOTATION_KEYS.IAM_ROLE_ARN]:
								"arn:aws:iam::123456789012:role/dev-role",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
			podTransitionRule: {
				match: /-up-/,
				afterReads: 1,
				phase: "Running",
				podIP: "10.0.0.88",
			},
		});

		// Non-admin upgrade rejected for hostNetwork, privileged container, hostPath, and serviceAccountName
		for (const wsId of [
			"ws-up-hostnet",
			"ws-up-priv",
			"ws-up-hp",
			"ws-up-sa",
		]) {
			const res = await harness.callToolAs(devAliceJwt, "upgrade_workspace", {
				id: wsId,
				namespace: "nogoo9",
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Forbidden");
		}

		// Pre-seeded v2 template ConfigMap metadata.labels app=nogoo9-mcp or spec.labels reserved key rejected
		for (const wsId of ["ws-up-app", "ws-up-speclbl"]) {
			const res = await harness.callToolAs(devAliceJwt, "upgrade_workspace", {
				id: wsId,
				namespace: "nogoo9",
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Reserved pod label");
		}

		// Non-admin whose existing pod already has ws-sa-* CAN upgrade to a safe v2 template
		const safeIamUpgrade = await harness.callToolAs(
			devAliceJwt,
			"upgrade_workspace",
			{
				id: "ws-up-iam",
				namespace: "nogoo9",
			},
		);
		expect(safeIamUpgrade.isError).toBeUndefined();
		const newPodName = safeIamUpgrade.structuredContent?.podName as string;
		await waitUntil(() => !harness!.fake.getPod("ws-alice-iam-old", "nogoo9"));

		const upgradedPod = harness.fake.getPod(newPodName, "nogoo9")!;
		expect(upgradedPod).toBeDefined();
		expect(upgradedPod.spec?.serviceAccountName).toBe("ws-sa-ws-up-iam");
		expect(
			upgradedPod.metadata?.labels?.[ANNOTATION_KEYS.POD_TEMPLATE],
		).toBeUndefined();
		expect(upgradedPod.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"alice",
		);
		expect(upgradedPod.metadata?.labels?.tier).toBe("v2-safe");
	});
});
