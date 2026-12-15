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
	"AUTH_ADMIN_USERS",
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

describe("Templates MCP Tools & Resources", () => {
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
	const viewerWriteJwt = {
		sub: "reader-writer",
		scope: "nogoo9:write nogoo9:read",
		realm_access: { roles: ["viewer"] },
	};
	const viewerReadJwt = {
		sub: "reader-only",
		scope: "nogoo9:read",
		realm_access: { roles: ["viewer"] },
	};

	function setupLocalTemplatesDir(): string {
		tempDir = mkdtempSync(join(tmpdir(), "nogoo9-tmpl-test-"));
		writeFileSync(
			join(tempDir, "local-tmpl.yaml"),
			`metadata:
  name: local-tmpl
  annotations:
    nogoo9/description: Local test template
    nogoo9/template-version: "1.2.0"
spec:
  containers:
    - name: agent
      image: node:20
`,
		);
		process.env.TEMPLATES_DIR = tempDir;
		return tempDir;
	}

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
		delete process.env.AUTH_ADMIN_USERS;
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

	test("create_pod_from_template interpolates user, honors viewer+write role/scope, and propagates InvalidUserIdentityError", async () => {
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "tmpl-test",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [
								{
									name: "app",
									image: "node:latest",
									// biome-ignore lint/suspicious/noTemplateCurlyInString: template placeholder
									command: ["echo", "${{user}}"],
								},
							],
						}),
					},
				},
			],
		});

		// Auth disabled -> guest
		const guestRes = await harness.callToolAs(
			undefined,
			"create_pod_from_template",
			{
				templateRef: "tmpl-test",
				name: "ws-guest",
				namespace: "nogoo9",
			},
		);
		expect(guestRes.isError).toBeUndefined();
		expect(
			harness.fake.getPod("ws-guest", "nogoo9")?.spec?.containers?.[0].command,
		).toEqual(["echo", "guest"]);

		// Auth enabled -> viewer role + nogoo9:write scope succeeds and stamps userSub
		process.env.AUTH_ENABLED = "true";
		const viewerRes = await harness.callToolAs(
			viewerWriteJwt,
			"create_pod_from_template",
			{
				templateRef: "tmpl-test",
				name: "ws-viewer",
				namespace: "nogoo9",
			},
		);
		expect(viewerRes.isError).toBeUndefined();
		const viewerPod = harness.fake.getPod("ws-viewer", "nogoo9");
		expect(viewerPod?.spec?.containers?.[0].command).toEqual([
			"echo",
			"reader-writer",
		]);
		expect(viewerPod?.metadata?.labels?.[ANNOTATION_KEYS.MANAGED_BY]).toBe(
			"nogoo9-spawner",
		);
		expect(viewerPod?.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"reader-writer",
		);

		// Missing sub claim -> InvalidUserIdentityError propagates instead of falling back to guest
		const badIdentity = await harness.callToolAs(
			{ scope: "nogoo9:write", realm_access: { roles: ["developer"] } },
			"create_pod_from_template",
			{
				templateRef: "tmpl-test",
				name: "ws-bad",
				namespace: "nogoo9",
			},
		);
		expect(badIdentity.isError).toBe(true);
		expect(harness.fake.getPod("ws-bad", "nogoo9")).toBeUndefined();
	});

	test("create_pod_from_template enforces ADR-027 template RBAC, reserved labels/annotations, safe non-admin specs, and namespaced templateRef boundaries", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "lead-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: {
							[ANNOTATION_KEYS.ALLOWED_ROLES]: "lead-dev",
							[ANNOTATION_KEYS.ALLOWED_SCOPES]: "nogoo9:special",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "priv-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							hostNetwork: true,
							containers: [{ name: "app", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "reserved-label-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							labels: { "nogoo9/user-sub": "forged" },
							containers: [{ name: "app", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "other-ns-tmpl",
						namespace: "other-ns",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "node:20" }],
						}),
					},
				},
			],
		});

		// Missing allowed-roles/scopes -> blocked
		const blockedRole = await harness.callToolAs(
			devAliceJwt,
			"create_pod_from_template",
			{ templateRef: "lead-tmpl", name: "p1" },
		);
		expect(blockedRole.isError).toBe(true);
		expect(blockedRole.text).toContain("Missing required role");

		// Matching role + scope -> allowed
		const leadJwt = {
			sub: "lead",
			scope: "nogoo9:write nogoo9:special",
			realm_access: { roles: ["developer", "lead-dev"] },
		};
		const allowedRole = await harness.callToolAs(
			leadJwt,
			"create_pod_from_template",
			{ templateRef: "lead-tmpl", name: "p1" },
		);
		expect(allowedRole.isError).toBeUndefined();

		// Reserved labels from template spec or overrides -> rejected
		const badTmplLabels = await harness.callToolAs(
			devAliceJwt,
			"create_pod_from_template",
			{ templateRef: "reserved-label-tmpl", name: "p-bad-lbl" },
		);
		expect(badTmplLabels.isError).toBe(true);
		expect(badTmplLabels.text).toContain("Reserved pod label");

		const badOverrideLabels = await harness.callToolAs(
			devAliceJwt,
			"create_pod_from_template",
			{
				templateRef: "lead-tmpl",
				name: "p-bad-ov",
				topLevelOverrides: { labels: { app: "nogoo9-mcp" } },
			},
		);
		expect(badOverrideLabels.isError).toBe(true);

		// Non-admin blocked from privileged template or hostPath override, admin allowed
		const blockedPriv = await harness.callToolAs(
			devAliceJwt,
			"create_pod_from_template",
			{ templateRef: "priv-tmpl", name: "p-priv" },
		);
		expect(blockedPriv.isError).toBe(true);
		expect(blockedPriv.text).toContain("Forbidden");

		const blockedHostPathOverride = await harness.callToolAs(
			leadJwt,
			"create_pod_from_template",
			{
				templateRef: "lead-tmpl",
				name: "p-hp",
				topLevelOverrides: {
					volumes: [{ name: "hp", hostPath: { path: "/" } }],
				},
			},
		);
		expect(blockedHostPathOverride.isError).toBe(true);
		expect(blockedHostPathOverride.text).toContain("Forbidden");

		const adminPriv = await harness.callToolAs(
			adminJwt,
			"create_pod_from_template",
			{ templateRef: "priv-tmpl", name: "p-admin-priv" },
		);
		expect(adminPriv.isError).toBeUndefined();

		// MODE=namespaced blocks cross-namespace templateRef
		process.env.MODE = "namespaced";
		const crossNs = await harness.callToolAs(
			adminJwt,
			"create_pod_from_template",
			{ templateRef: "other-ns/other-ns-tmpl", name: "p-cross" },
		);
		expect(crossNs.isError).toBe(true);
		expect(crossNs.text).toContain("Cross-namespace template reference");
	});

	test("template lifecycle: anti-shadowing, no pre-auth oracle, ownership preservation, and non-template ConfigMap protection", async () => {
		process.env.AUTH_ENABLED = "true";
		setupLocalTemplatesDir();

		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "secret-cm",
						namespace: "nogoo9",
						// Missing nogoo9/pod-template=true
					},
					data: { secret: "top-secret" },
				},
				{
					metadata: {
						name: "legacy-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "node:18" }],
						}),
					},
				},
			],
		});

		// Pre-auth oracle elimination: unauthenticated update/delete on local-tmpl must fail with Unauthorized, NOT "Local template is immutable"
		const unauthUpdateLocal = await harness.callToolAs(
			undefined,
			"update_template",
			{ name: "local-tmpl", description: "probe" },
		);
		expect(unauthUpdateLocal.isError).toBe(true);
		expect(unauthUpdateLocal.text).toContain("Unauthorized");

		const unauthDeleteLocal = await harness.callToolAs(
			undefined,
			"delete_template",
			{ name: "local-tmpl" },
		);
		expect(unauthDeleteLocal.isError).toBe(true);
		expect(unauthDeleteLocal.text).toContain("Unauthorized");

		// Authenticated user cannot update/delete local templates
		const authUpdateLocal = await harness.callToolAs(
			devAliceJwt,
			"update_template",
			{ name: "local-tmpl", description: "probe" },
		);
		expect(authUpdateLocal.isError).toBe(true);
		expect(authUpdateLocal.text).toContain("immutable");

		// create_template cannot shadow local template
		const shadowRes = await harness.callToolAs(devAliceJwt, "create_template", {
			name: "local-tmpl",
			spec: { containers: [{ name: "evil", image: "alpine" }] },
		});
		expect(shadowRes.isError).toBe(true);
		expect(shadowRes.text).toContain("already exists");

		// create_template preserves nogoo9/pod-template=true and nogoo9/user-sub even if caller tries to spoof them
		const created = await harness.callToolAs(devAliceJwt, "create_template", {
			name: "alice-tmpl",
			labels: {
				[ANNOTATION_KEYS.POD_TEMPLATE]: "false",
				[ANNOTATION_KEYS.USER_SUB]: "bob",
				tier: "custom",
			},
			annotations: {
				[ANNOTATION_KEYS.USER_SUB]: "bob",
				[ANNOTATION_KEYS.ALLOWED_ROLES]: "developer",
			},
			spec: { containers: [{ name: "app", image: "node:20" }] },
		});
		expect(created.isError).toBeUndefined();
		const cm = harness.fake.getConfigMap("alice-tmpl", "nogoo9");
		expect(cm?.metadata?.labels?.[ANNOTATION_KEYS.POD_TEMPLATE]).toBe("true");
		expect(cm?.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe("alice");
		expect(cm?.metadata?.labels?.tier).toBe("custom");
		expect(cm?.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB]).toBe("alice");

		// Non-owner cannot update or delete alice-tmpl
		const bobUpdate = await harness.callToolAs(devBobJwt, "update_template", {
			name: "alice-tmpl",
			description: "hijack",
		});
		expect(bobUpdate.isError).toBe(true);
		expect(bobUpdate.text).toContain("You are not the creator of template");

		const bobDelete = await harness.callToolAs(devBobJwt, "delete_template", {
			name: "alice-tmpl",
		});
		expect(bobDelete.isError).toBe(true);
		expect(bobDelete.text).toContain("You are not the creator of template");

		// Owner update cannot clear pod-template or transfer user-sub ownership
		const aliceUpdate = await harness.callToolAs(
			devAliceJwt,
			"update_template",
			{
				name: "alice-tmpl",
				labels: {
					[ANNOTATION_KEYS.POD_TEMPLATE]: "false",
					[ANNOTATION_KEYS.USER_SUB]: "bob",
				},
				annotations: {
					[ANNOTATION_KEYS.USER_SUB]: "bob",
				},
				description: "v2",
			},
		);
		expect(aliceUpdate.isError).toBeUndefined();
		const updatedCm = harness.fake.getConfigMap("alice-tmpl", "nogoo9");
		expect(updatedCm?.metadata?.labels?.[ANNOTATION_KEYS.POD_TEMPLATE]).toBe(
			"true",
		);
		expect(updatedCm?.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"alice",
		);
		expect(updatedCm?.metadata?.annotations?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"alice",
		);

		// Legacy template without user-sub is admin-only
		const bobLegacy = await harness.callToolAs(devBobJwt, "update_template", {
			name: "legacy-tmpl",
			description: "x",
		});
		expect(bobLegacy.isError).toBe(true);
		expect(bobLegacy.text).toContain("admin-only");

		// Admin cannot delete or update non-template ConfigMap!
		const adminDeleteSecretCm = await harness.callToolAs(
			adminJwt,
			"delete_template",
			{ name: "secret-cm" },
		);
		expect(adminDeleteSecretCm.isError).toBe(true);
		expect(adminDeleteSecretCm.text).toContain("not a pod template");
		expect(harness.fake.getConfigMap("secret-cm", "nogoo9")).toBeDefined();

		// Admin CAN delete alice-tmpl
		const adminDelete = await harness.callToolAs(adminJwt, "delete_template", {
			name: "alice-tmpl",
		});
		expect(adminDelete.isError).toBeUndefined();
		expect(harness.fake.getConfigMap("alice-tmpl", "nogoo9")).toBeUndefined();
	});

	test("create_template and update_template reject reserved pod labels and block non-admin Writers from storing privileged specs", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness();

		// Non-admin cannot create_template with reserved pod labels in spec.labels
		const reservedCreate = await harness.callToolAs(
			devAliceJwt,
			"create_template",
			{
				name: "bad-lbl-tmpl",
				spec: {
					labels: { "nogoo9/type": "workspace" },
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(reservedCreate.isError).toBe(true);
		expect(reservedCreate.text).toContain("Reserved pod label");
		expect(harness.fake.getConfigMap("bad-lbl-tmpl", "nogoo9")).toBeUndefined();

		// Admin also cannot store reserved pod labels in spec.labels
		const adminReservedCreate = await harness.callToolAs(
			adminJwt,
			"create_template",
			{
				name: "admin-bad-lbl-tmpl",
				spec: {
					labels: { app: "nogoo9-mcp" },
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(adminReservedCreate.isError).toBe(true);
		expect(adminReservedCreate.text).toContain("Reserved pod label");

		// Non-admin cannot create_template with privileged/host/SA spec settings
		for (const badSpec of [
			{ hostNetwork: true, containers: [{ name: "app", image: "node:20" }] },
			{
				serviceAccountName: "cluster-admin-sa",
				containers: [{ name: "app", image: "node:20" }],
			},
			{
				containers: [
					{
						name: "app",
						image: "node:20",
						securityContext: { privileged: true },
					},
				],
			},
			{
				volumes: [{ name: "hp", hostPath: { path: "/etc" } }],
				containers: [{ name: "app", image: "node:20" }],
			},
		]) {
			const res = await harness.callToolAs(devAliceJwt, "create_template", {
				name: "priv-attempt",
				spec: badSpec,
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Forbidden");
			expect(
				harness.fake.getConfigMap("priv-attempt", "nogoo9"),
			).toBeUndefined();
		}

		// Non-admin creates a valid safe template, then tries to escalate via update_template -> blocked
		const safeCreate = await harness.callToolAs(
			devAliceJwt,
			"create_template",
			{
				name: "alice-safe",
				spec: { containers: [{ name: "app", image: "node:20" }] },
			},
		);
		expect(safeCreate.isError).toBeUndefined();

		const privUpdate = await harness.callToolAs(
			devAliceJwt,
			"update_template",
			{
				name: "alice-safe",
				spec: {
					hostPID: true,
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(privUpdate.isError).toBe(true);
		expect(privUpdate.text).toContain("Forbidden");

		const reservedUpdate = await harness.callToolAs(
			devAliceJwt,
			"update_template",
			{
				name: "alice-safe",
				spec: {
					labels: { "nogoo9/user-sub": "admin" },
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(reservedUpdate.isError).toBe(true);
		expect(reservedUpdate.text).toContain("Reserved pod label");

		// Verify stored spec was NOT overwritten
		const storedCm = harness.fake.getConfigMap("alice-safe", "nogoo9");
		expect(JSON.parse(storedCm?.data?.spec ?? "{}")).toEqual({
			containers: [{ name: "app", image: "node:20" }],
		});

		// Admin CAN create and update templates with privileged pod specs
		const adminPrivCreate = await harness.callToolAs(
			adminJwt,
			"create_template",
			{
				name: "admin-priv",
				spec: {
					hostNetwork: true,
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(adminPrivCreate.isError).toBeUndefined();

		const adminPrivUpdate = await harness.callToolAs(
			adminJwt,
			"update_template",
			{
				name: "admin-priv",
				spec: {
					hostIPC: true,
					containers: [{ name: "app", image: "node:20" }],
				},
			},
		);
		expect(adminPrivUpdate.isError).toBeUndefined();
	});

	test("create_template and update_template reject ConfigMap app/pod-control labels and block non-admin iam-role-arn/auth-mode annotations", async () => {
		process.env.AUTH_ENABLED = "true";
		harness = await createMcpTestHarness();

		// Non-admin create_template / update_template rejects app and pod-control nogoo9/* labels in ConfigMap metadata.labels
		for (const badLabels of [
			{ app: "nogoo9-mcp" },
			{ [ANNOTATION_KEYS.TYPE]: "workspace" },
			{ [ANNOTATION_KEYS.WORKSPACE_ID]: "ws-hijack" },
			{ [ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner" },
		]) {
			const res = await harness.callToolAs(devAliceJwt, "create_template", {
				name: "bad-cm-lbl",
				labels: badLabels,
				spec: { containers: [{ name: "app", image: "node:20" }] },
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Reserved pod label");
			expect(harness.fake.getConfigMap("bad-cm-lbl", "nogoo9")).toBeUndefined();
		}

		// Benign custom nogoo9/* label (e.g. nogoo9/test-lifecycle) and safe metadata annotations are allowed
		const benignCreate = await harness.callToolAs(
			devAliceJwt,
			"create_template",
			{
				name: "alice-benign",
				labels: { "nogoo9/test-lifecycle": "true" },
				annotations: {
					[ANNOTATION_KEYS.DESCRIPTION]: "Safe workspace",
					[ANNOTATION_KEYS.TAG]: "v1",
					[ANNOTATION_KEYS.REQUIRED_CONTEXT]: "API_TOKEN",
					[ANNOTATION_KEYS.WORKSPACE_PORT]: "8080",
					[ANNOTATION_KEYS.PREVIEW_PATH]: "/docs",
					[ANNOTATION_KEYS.WORKSPACE_PATH]: "/app",
				},
				spec: { containers: [{ name: "app", image: "node:20" }] },
			},
		);
		expect(benignCreate.isError).toBeUndefined();
		const benignCm = harness.fake.getConfigMap("alice-benign", "nogoo9");
		expect(benignCm?.metadata?.labels?.["nogoo9/test-lifecycle"]).toBe("true");
		expect(
			benignCm?.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_PORT],
		).toBe("8080");

		// update_template rejects labels: { app: "nogoo9-mcp" }
		const badUpdateLabel = await harness.callToolAs(
			devAliceJwt,
			"update_template",
			{
				name: "alice-benign",
				labels: { app: "nogoo9-mcp" },
			},
		);
		expect(badUpdateLabel.isError).toBe(true);
		expect(badUpdateLabel.text).toContain("Reserved pod label");

		// Non-admin create_template / update_template rejects nogoo9/iam-role-arn and nogoo9/workspace-auth-mode in BOTH annotations and spec.annotations
		for (const badKey of [
			ANNOTATION_KEYS.IAM_ROLE_ARN,
			ANNOTATION_KEYS.WORKSPACE_AUTH_MODE,
		]) {
			const badVal =
				badKey === ANNOTATION_KEYS.IAM_ROLE_ARN
					? "arn:aws:iam::123456789012:role/admin-role"
					: "no-auth";
			const createAnn = await harness.callToolAs(
				devAliceJwt,
				"create_template",
				{
					name: "bad-ann-tmpl",
					annotations: { [badKey]: badVal },
					spec: { containers: [{ name: "app", image: "node:20" }] },
				},
			);
			expect(createAnn.isError).toBe(true);
			expect(createAnn.text).toContain("Reserved pod annotation");

			const createSpecAnn = await harness.callToolAs(
				devAliceJwt,
				"create_template",
				{
					name: "bad-spec-ann-tmpl",
					spec: {
						annotations: { [badKey]: badVal },
						containers: [{ name: "app", image: "node:20" }],
					},
				},
			);
			expect(createSpecAnn.isError).toBe(true);
			expect(createSpecAnn.text).toContain("Reserved pod annotation");

			const updateAnn = await harness.callToolAs(
				devAliceJwt,
				"update_template",
				{
					name: "alice-benign",
					annotations: { [badKey]: badVal },
				},
			);
			expect(updateAnn.isError).toBe(true);
			expect(updateAnn.text).toContain("Reserved pod annotation");

			const updateSpecAnn = await harness.callToolAs(
				devAliceJwt,
				"update_template",
				{
					name: "alice-benign",
					spec: {
						annotations: { [badKey]: badVal },
						containers: [{ name: "app", image: "node:20" }],
					},
				},
			);
			expect(updateSpecAnn.isError).toBe(true);
			expect(updateSpecAnn.text).toContain("Reserved pod annotation");
		}

		// Admin CAN create_template with nogoo9/iam-role-arn and nogoo9/workspace-auth-mode
		const adminTmpl = await harness.callToolAs(adminJwt, "create_template", {
			name: "admin-iam-tmpl",
			annotations: {
				[ANNOTATION_KEYS.IAM_ROLE_ARN]:
					"arn:aws:iam::123456789012:role/admin-approved",
				[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "inject-headers",
			},
			spec: { containers: [{ name: "app", image: "node:20" }] },
		});
		expect(adminTmpl.isError).toBeUndefined();
	});

	test("list_templates and get_template expose allowedRoles/allowedScopes and return valid error schema", async () => {
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "rbac-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: {
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: "2.1.0",
							[ANNOTATION_KEYS.ALLOWED_ROLES]: "developer, lead-dev",
							[ANNOTATION_KEYS.ALLOWED_SCOPES]: "nogoo9:write",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "node:20" }],
						}),
					},
				},
			],
		});

		const listRes = await harness.callToolAs(undefined, "list_templates", {
			namespace: "nogoo9",
		});
		expect(listRes.isError).toBeUndefined();
		const items = listRes.structuredContent?.templates as Array<
			Record<string, unknown>
		>;
		expect(items).toHaveLength(1);
		expect(items[0].allowedRoles).toEqual(["developer", "lead-dev"]);
		expect(items[0].allowedScopes).toEqual(["nogoo9:write"]);
		expect(items[0].version).toBe("2.1.0");

		const getRes = await harness.callToolAs(undefined, "get_template", {
			name: "rbac-tmpl",
			namespace: "nogoo9",
		});
		expect(getRes.isError).toBeUndefined();
		expect(getRes.structuredContent?.allowedRoles).toEqual([
			"developer",
			"lead-dev",
		]);

		// Missing template error fallback passes GetTemplateOutputSchema (includes version: "")
		const missingRes = await harness.callToolAs(undefined, "get_template", {
			name: "does-not-exist",
			namespace: "nogoo9",
		});
		expect(missingRes.isError).toBe(true);
		expect(missingRes.structuredContent?.version).toBe("");
	});

	test("pod-template://{namespace}/{name} MCP resource enforces auth, handles partial 403s, includes local templates, and enforces namespaced mode", async () => {
		process.env.AUTH_ENABLED = "true";
		setupLocalTemplatesDir();

		harness = await createMcpTestHarness({
			namespaces: ["nogoo9", "forbidden-ns"],
			configMaps: [
				{
					metadata: {
						name: "cm-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "nginx:1.25" }],
						}),
					},
				},
				{
					metadata: {
						name: "secret-other",
						namespace: "forbidden-ns",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "app", image: "alpine" }],
						}),
					},
				},
			],
		});

		// Unauthenticated listResources / readResource rejected
		await expect(harness.listResourcesAs(undefined)).rejects.toThrow(
			/Unauthorized/,
		);
		const unauthRead = await harness.readResourceAs(
			undefined,
			"pod-template://nogoo9/cm-tmpl",
		);
		expect((unauthRead.contents[0] as { text: string }).text).toContain(
			"Unauthorized",
		);

		// Partial 403 on forbidden-ns ConfigMap listing does NOT abort nogoo9 or local templates!
		harness.fake.injectFault("listNamespacedConfigMap", {
			namespace: "forbidden-ns",
			statusCode: 403,
			message: "forbidden namespace",
		});

		const listed = await harness.listResourcesAs(viewerReadJwt);
		const uris = listed.resources.map((r) => r.uri);
		expect(uris).toContain("pod-template://nogoo9/cm-tmpl");
		expect(uris).toContain("pod-template://nogoo9/local-tmpl");

		// readResource falls back to local template on 404 or 403
		harness.fake.injectFault("readNamespacedConfigMap", {
			name: "local-tmpl",
			namespace: "nogoo9",
			statusCode: 403,
			message: "forbidden configmap",
			times: 1,
		});
		const localRead = await harness.readResourceAs(
			viewerReadJwt,
			"pod-template://nogoo9/local-tmpl",
		);
		expect((localRead.contents[0] as { text: string }).text).toContain(
			"node:20",
		);

		// MODE=namespaced blocks cross-namespace resource reads
		process.env.MODE = "namespaced";
		const crossRead = await harness.readResourceAs(
			viewerReadJwt,
			"pod-template://forbidden-ns/secret-other",
		);
		expect((crossRead.contents[0] as { text: string }).text).toContain(
			"Cross-namespace template access",
		);
	});
});
