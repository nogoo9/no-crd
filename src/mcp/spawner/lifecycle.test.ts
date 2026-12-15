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

describe("Spawner MCP Tools - Lifecycle", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let harness: McpTestHarness | null = null;
	let tempDir: string | null = null;

	const adminJwt = {
		sub: "admin-user",
		scope: "nogoo9:admin nogoo9:write nogoo9:read",
		realm_access: { roles: ["nogoo9-admin"] },
	};
	const devAliceJwt = {
		sub: "Alice_Dev",
		scope: "nogoo9:write nogoo9:read",
		realm_access: { roles: ["developer"] },
	};

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.AUTH_ENABLED = "false";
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

	test("spawn_workspace preserves displayName with templateRef, interpolates variables, and deep-merges overrides & labels", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "dev-tmpl",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
							"tmpl-label": "from-template",
						},
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "1.5.0",
							[ANNOTATION_KEYS.INIT_IMAGE]: "alpine:3.19",
							[ANNOTATION_KEYS.INIT_COMMAND]:
								// biome-ignore lint/suspicious/noTemplateCurlyInString: template placeholder
								"echo init-${{user}}-${{workspace_id}}",
							[ANNOTATION_KEYS.PRE_STOP_COMMAND]:
								// biome-ignore lint/suspicious/noTemplateCurlyInString: template placeholder
								"echo stop-${{workspace}}",
							"nogoo9/api.stats.port": "9090",
							"nogoo9/api.stats.path": "/metrics",
						},
					},
					data: {
						spec: JSON.stringify({
							labels: { "spec-label": "keep-me" },
							annotations: { "spec-ann": "keep-ann" },
							containers: [
								{
									name: "agent",
									image: "node:20",
									env: [
										// biome-ignore lint/suspicious/noTemplateCurlyInString: template placeholder
										{ name: "USER_ID", value: "${{user}}" },
										// biome-ignore lint/suspicious/noTemplateCurlyInString: template placeholder
										{ name: "WS_ID", value: "${{workspace_id}}" },
									],
									resources: {
										limits: { cpu: "1", memory: "1Gi" },
									},
								},
							],
						}),
					},
				},
			],
		});

		const spawnRes = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
			id: "ws-life-1",
			name: "My Custom Workspace",
			templateRef: "nogoo9/dev-tmpl",
			labels: { "caller-label": "yes" },
			topLevelOverrides: {
				labels: { "override-label": "ok" },
				annotations: { "custom.io/note": "from-override" },
				restartPolicy: "OnFailure",
			},
			containerOverrides: [
				{
					name: "agent",
					resources: {
						limits: { memory: "2Gi" },
						requests: { cpu: "250m" },
					},
				},
			],
		});

		expect(spawnRes.isError).toBeUndefined();
		const podName = spawnRes.structuredContent?.podName as string;
		expect(podName).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);

		const createdPod = harness.fake.getPod(podName, "nogoo9")!;
		expect(
			createdPod.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_NAME],
		).toBe("My Custom Workspace");
		expect(
			createdPod.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_REF],
		).toBe("nogoo9/dev-tmpl");
		expect(
			createdPod.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_VERSION],
		).toBe("1.5.0");
		expect(
			createdPod.metadata?.annotations?.[ANNOTATION_KEYS.INIT_COMMAND],
		).toBe("echo init-Alice_Dev-ws-life-1");
		expect(
			createdPod.metadata?.annotations?.[ANNOTATION_KEYS.PRE_STOP_COMMAND],
		).toBe("echo stop-ws-life-1");
		expect(createdPod.metadata?.annotations?.["spec-ann"]).toBe("keep-ann");
		expect(createdPod.metadata?.annotations?.["custom.io/note"]).toBe(
			"from-override",
		);

		// Deep-merged labels (template + spec + topLevelOverrides + caller labels + system labels)
		expect(createdPod.metadata?.labels?.["tmpl-label"]).toBe("from-template");
		expect(createdPod.metadata?.labels?.["spec-label"]).toBe("keep-me");
		expect(createdPod.metadata?.labels?.["override-label"]).toBe("ok");
		expect(createdPod.metadata?.labels?.["caller-label"]).toBe("yes");
		expect(createdPod.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"Alice_Dev",
		);
		expect(
			createdPod.metadata?.labels?.[ANNOTATION_KEYS.POD_TEMPLATE],
		).toBeUndefined();

		// Container overrides + initContainer + restartPolicy
		expect(createdPod.spec?.restartPolicy).toBe("OnFailure");
		expect(createdPod.spec?.initContainers?.[0].name).toBe("spawner-init");
		expect(createdPod.spec?.containers?.[0].resources).toEqual({
			limits: { cpu: "1", memory: "2Gi" },
			requests: { cpu: "250m" },
		});
		expect(createdPod.spec?.containers?.[0].env).toEqual([
			{ name: "USER_ID", value: "Alice_Dev" },
			{ name: "WS_ID", value: "ws-life-1" },
		]);

		// list_workspaces & get_workspace expose templateRef, display name, and APIs
		const listRes = await harness.callToolAs(devAliceJwt, "list_workspaces", {
			namespace: "nogoo9",
		});
		const workspaces = listRes.structuredContent?.workspaces as Array<
			Record<string, unknown>
		>;
		expect(workspaces).toHaveLength(1);
		expect(workspaces[0].name).toBe("My Custom Workspace");
		expect(workspaces[0].templateRef).toBe("nogoo9/dev-tmpl");
		expect(workspaces[0].apis).toEqual([
			{
				name: "stats",
				port: "9090",
				path: "/metrics",
				visibility: "admin",
			},
		]);

		const getRes = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-life-1",
		});
		expect(getRes.isError).toBeUndefined();
		expect(getRes.structuredContent?.name).toBe("My Custom Workspace");
		expect(getRes.structuredContent?.templateRef).toBe("nogoo9/dev-tmpl");
	});

	test("spawn_workspace falls back to local templates, rejects duplicate workspace IDs, and provisions ServiceAccount only for iam-role-arn", async () => {
		process.env.AUTH_ENABLED = "true";
		tempDir = mkdtempSync(join(tmpdir(), "nogoo9-spawner-local-"));
		writeFileSync(
			join(tempDir, "local-ws.yaml"),
			`metadata:
  name: local-ws
  labels:
    tier: local
  annotations:
    nogoo9/template-version: "1.0.0"
spec:
  containers:
    - name: agent
      image: node:20
      command: ["echo", "\${{user}}"]
`,
		);
		process.env.TEMPLATES_DIR = tempDir;

		harness = await createMcpTestHarness();

		const res1 = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
			id: "ws-local-1",
			templateRef: "local-ws",
		});
		expect(res1.isError).toBeUndefined();
		const pod1 = harness.fake.getPod(
			res1.structuredContent?.podName as string,
			"nogoo9",
		)!;
		expect(pod1.metadata?.labels?.tier).toBe("local");
		expect(pod1.spec?.containers?.[0].command).toEqual(["echo", "Alice_Dev"]);
		expect(
			harness.fake.getServiceAccount("ws-sa-ws-local-1", "nogoo9"),
		).toBeUndefined();

		// Duplicate ID rejected
		const dup = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
			id: "ws-local-1",
			templateRef: "local-ws",
		});
		expect(dup.isError).toBe(true);
		expect(dup.text).toContain("already exists");

		// Admin inline spec with iam-role-arn provisions ServiceAccount (non-admins are blocked by authz)
		const res2 = await harness.callToolAs(adminJwt, "spawn_workspace", {
			id: "ws-iam-1",
			userSub: "Alice_Dev",
			spec: { containers: [{ name: "agent", image: "node:20" }] },
			annotations: {
				[ANNOTATION_KEYS.IAM_ROLE_ARN]: "arn:aws:iam::123456789012:role/ws",
			},
		});
		expect(res2.isError).toBeUndefined();
		const sa = harness.fake.getServiceAccount("ws-sa-ws-iam-1", "nogoo9");
		expect(sa?.metadata?.annotations?.["eks.amazonaws.com/role-arn"]).toBe(
			"arn:aws:iam::123456789012:role/ws",
		);
		expect(sa?.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"Alice_Dev",
		);
	});

	test("get_workspace_events formats ISO timestamps, filters strictly by podName, and sorts descending", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-ev-pod",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-ev",
						},
					},
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
			events: [
				{
					metadata: { name: "ev-old", namespace: "nogoo9" },
					involvedObject: { name: "ws-ev-pod" },
					type: "Normal",
					reason: "Created",
					message: "Created container",
					lastTimestamp: new Date("2026-06-08T09:00:00Z") as any,
				},
				{
					metadata: { name: "ev-new", namespace: "nogoo9" },
					involvedObject: { name: "ws-ev-pod" },
					type: "Warning",
					reason: "BackOff",
					message: "Back-off restarting",
					lastTimestamp: new Date("2026-06-08T10:00:00Z") as any,
				},
				{
					metadata: { name: "ev-orphan", namespace: "nogoo9" },
					// Missing involvedObject.name — must NOT leak!
					involvedObject: {},
					type: "Warning",
					reason: "Unrelated",
					message: "Should be excluded",
					lastTimestamp: "2026-06-08T11:00:00Z" as any,
				},
			],
		});

		const res = await harness.callToolAs(undefined, "get_workspace_events", {
			id: "ws-ev",
			namespace: "nogoo9",
		});
		expect(res.isError).toBeUndefined();
		const events = res.structuredContent?.events as Array<
			Record<string, unknown>
		>;
		expect(events).toHaveLength(2);
		expect(events[0].reason).toBe("BackOff");
		expect(events[0].timestamp).toBe("2026-06-08T10:00:00.000Z");
		expect(events[1].reason).toBe("Created");
		expect(events[1].timestamp).toBe("2026-06-08T09:00:00.000Z");
	});

	test("stop_workspace deletes workspace pods and ignores 404 NotFound from concurrent upgrade cleanup", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-stop-1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-stop",
						},
					},
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
				{
					metadata: {
						name: "ws-stop-2",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-stop",
						},
					},
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
		});

		// Inject 404 on deleting ws-stop-1 to simulate concurrent cleanup
		harness.fake.injectFault("deleteNamespacedPod", {
			name: "ws-stop-1",
			namespace: "nogoo9",
			statusCode: 404,
			message: "pod already deleted",
			times: 1,
		});

		const stopRes = await harness.callToolAs(undefined, "stop_workspace", {
			id: "ws-stop",
			namespace: "nogoo9",
		});
		expect(stopRes.isError).toBeUndefined();
		expect(stopRes.structuredContent?.status).toBe("stopped");
		expect(harness.fake.getPod("ws-stop-2", "nogoo9")).toBeUndefined();
	});
});
