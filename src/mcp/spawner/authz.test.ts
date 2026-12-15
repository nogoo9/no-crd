import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
	"MAX_WORKSPACES_PER_USER",
	"MODE",
	"NAMESPACE",
];

describe("Spawner MCP Tools - Authorization, Quotas & Security", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let harness: McpTestHarness | null = null;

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

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.AUTH_ENABLED = "true";
		process.env.DISABLE_PERMISSION_CHECKS = "true";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "developer";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		delete process.env.MAX_WORKSPACES_PER_USER;
		delete process.env.MODE;
		delete process.env.NAMESPACE;
	});

	afterEach(async () => {
		if (harness) {
			await harness.close();
			harness = null;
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

	test("enforces scope/role isolation, targetUserSub admin checks, and ignores forged args.jwtPayload", async () => {
		harness = await createMcpTestHarness({
			pods: [
				{
					metadata: {
						name: "ws-bob-1",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-bob",
							[ANNOTATION_KEYS.USER_SUB]: "bob",
						},
					},
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
		});

		// Unauthenticated with forged admin jwtPayload -> rejected
		const unauth = await harness.callToolAs(undefined, "list_workspaces", {
			jwtPayload: adminJwt,
		});
		expect(unauth.isError).toBe(true);
		expect(unauth.text).toContain("Unauthorized");

		// Reader with only nogoo9:read cannot spawn_workspace
		const readOnlySpawn = await harness.callToolAs(
			viewerReadJwt,
			"spawn_workspace",
			{
				id: "ws-denied",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			},
		);
		expect(readOnlySpawn.isError).toBe(true);
		expect(readOnlySpawn.text).toContain("Missing required scope");

		// Reader with viewer role + nogoo9:write scope CAN spawn_workspace (ADR-020)
		const viewerSpawn = await harness.callToolAs(
			viewerWriteJwt,
			"spawn_workspace",
			{
				id: "ws-viewer-ok",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			},
		);
		expect(viewerSpawn.isError).toBeUndefined();

		// Non-admin cannot specify targetUserSub or see bob's workspace
		const nonAdminTarget = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-spoof",
				userSub: "bob",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			},
		);
		expect(nonAdminTarget.isError).toBe(true);
		expect(nonAdminTarget.text).toContain("cannot specify a different userSub");

		const aliceGetBob = await harness.callToolAs(devAliceJwt, "get_workspace", {
			id: "ws-bob",
		});
		expect(aliceGetBob.isError).toBe(true);

		// Admin missing nogoo9:admin scope cannot target another user or list others' workspaces
		const adminMissingScope = {
			sub: "admin-user",
			scope: "nogoo9:write nogoo9:read",
			realm_access: { roles: ["nogoo9-admin"] },
		};
		const missingScopeTarget = await harness.callToolAs(
			adminMissingScope,
			"spawn_workspace",
			{
				id: "ws-adm-fail",
				userSub: "bob",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			},
		);
		expect(missingScopeTarget.isError).toBe(true);

		// Real admin can list all and spawn for bob
		const adminSpawn = await harness.callToolAs(adminJwt, "spawn_workspace", {
			id: "ws-for-bob",
			userSub: "bob",
			spec: { containers: [{ name: "agent", image: "node:20" }] },
		});
		expect(adminSpawn.isError).toBeUndefined();
		const bobPod = harness.fake.getPod(
			adminSpawn.structuredContent?.podName as string,
			"nogoo9",
		);
		expect(bobPod?.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe("bob");
	});

	test("rejects invalid workspace IDs, invalid targetUserSub, reserved labels, and reserved annotation tampering", async () => {
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "std-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
		});

		for (const toolName of [
			"spawn_workspace",
			"get_workspace",
			"stop_workspace",
			"get_workspace_events",
			"upgrade_workspace",
		]) {
			const res = await harness.callToolAs(devAliceJwt, toolName, {
				id: "bad/id,foo=bar",
				...(toolName === "spawn_workspace"
					? { spec: { containers: [{ name: "c", image: "alpine" }] } }
					: {}),
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Invalid workspace ID");
		}

		const badSub = await harness.callToolAs(adminJwt, "spawn_workspace", {
			id: "ws-valid",
			userSub: "bad,sub=1",
			spec: { containers: [{ name: "c", image: "alpine" }] },
		});
		expect(badSub.isError).toBe(true);
		expect(badSub.text).toContain("Kubernetes label value");

		// Reserved labels rejected via labels, spec.labels, and topLevelOverrides.labels
		for (const extra of [
			{ labels: { app: "nogoo9-mcp" } },
			{
				spec: {
					labels: { "nogoo9/type": "other" },
					containers: [{ name: "c", image: "alpine" }],
				},
			},
			{ topLevelOverrides: { labels: { "nogoo9/user-sub": "bob" } } },
		]) {
			const res = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
				id: "ws-res-lbl",
				...(extra.spec ? {} : { templateRef: "std-tmpl" }),
				...extra,
			});
			expect(res.isError).toBe(true);
			expect(res.text).toContain("Reserved pod label");
		}

		// Reserved control annotation tampering rejected when templateRef is used
		const tamperedAnn = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-tamper",
				templateRef: "std-tmpl",
				annotations: {
					[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE]: "no-auth",
				},
			},
		);
		expect(tamperedAnn.isError).toBe(true);
		expect(tamperedAnn.text).toContain("Reserved pod annotation");
	});

	test("enforces template allowed-roles/scopes, assertSafeNonAdminPodSpec on inline/overrides, and namespaced cross-ns templateRef", async () => {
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
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "base-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "other-tmpl",
						namespace: "other-ns",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
		});

		// Template RBAC blocked for developer without lead-dev / nogoo9:special
		const blockedRole = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-lead-1",
				templateRef: "lead-tmpl",
			},
		);
		expect(blockedRole.isError).toBe(true);
		expect(blockedRole.text).toContain("Missing required role");

		// Inline unsafe spec blocked for non-admin
		const unsafeInline = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-unsafe-1",
				spec: {
					hostPID: true,
					containers: [{ name: "agent", image: "node:20" }],
				},
			},
		);
		expect(unsafeInline.isError).toBe(true);
		expect(unsafeInline.text).toContain("Forbidden");

		// Privileged containerOverride or hostPath topLevelOverride blocked for non-admin
		const unsafeOverride1 = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-unsafe-2",
				templateRef: "base-tmpl",
				containerOverrides: [
					{ name: "agent", securityContext: { privileged: true } },
				],
			},
		);
		expect(unsafeOverride1.isError).toBe(true);
		expect(unsafeOverride1.text).toContain("Forbidden");

		const unsafeOverride2 = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-unsafe-3",
				templateRef: "base-tmpl",
				topLevelOverrides: {
					volumes: [{ name: "hp", hostPath: { path: "/var/run/docker.sock" } }],
				},
			},
		);
		expect(unsafeOverride2.isError).toBe(true);
		expect(unsafeOverride2.text).toContain("Forbidden");

		// MODE=namespaced blocks cross-namespace templateRef
		process.env.MODE = "namespaced";
		const crossNs = await harness.callToolAs(adminJwt, "spawn_workspace", {
			id: "ws-cross",
			templateRef: "other-ns/other-tmpl",
		});
		expect(crossNs.isError).toBe(true);
		expect(crossNs.text).toContain("Cross-namespace template reference");
	});

	test("blocks non-admin spawn_workspace on privileged/reserved-label templates via templateRef while allowing iam-role-arn", async () => {
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "priv-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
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
						name: "priv-container-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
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
						name: "reserved-lbl-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
					},
					data: {
						spec: JSON.stringify({
							labels: { "nogoo9/user-sub": "admin" },
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
				{
					metadata: {
						name: "iam-role-tmpl",
						namespace: "nogoo9",
						labels: { [ANNOTATION_KEYS.POD_TEMPLATE]: "true" },
						annotations: {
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
		});

		// Non-admin Writer cannot spawn privileged template via templateRef (no overrides)
		const blockedHostNet = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-priv-net",
				templateRef: "priv-tmpl",
			},
		);
		expect(blockedHostNet.isError).toBe(true);
		expect(blockedHostNet.text).toContain("Forbidden");

		const blockedPrivContainer = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-priv-ctr",
				templateRef: "priv-container-tmpl",
			},
		);
		expect(blockedPrivContainer.isError).toBe(true);
		expect(blockedPrivContainer.text).toContain("Forbidden");

		// Template spec containing reserved pod labels is rejected
		const blockedReserved = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-res-tmpl",
				templateRef: "reserved-lbl-tmpl",
			},
		);
		expect(blockedReserved.isError).toBe(true);
		expect(blockedReserved.text).toContain("Reserved pod label");

		// Non-admin Writer CAN spawn non-privileged template with nogoo9/iam-role-arn (SA provisioned AFTER safety check)
		const iamSpawn = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
			id: "ws-iam-ok",
			templateRef: "iam-role-tmpl",
		});
		expect(iamSpawn.isError).toBeUndefined();
		const iamPod = harness.fake.getPod(
			iamSpawn.structuredContent?.podName as string,
			"nogoo9",
		);
		expect(iamPod?.spec?.serviceAccountName).toBe("ws-sa-ws-iam-ok");
		expect(
			harness.fake.getServiceAccount("ws-sa-ws-iam-ok", "nogoo9")?.metadata
				?.annotations?.["eks.amazonaws.com/role-arn"],
		).toBe("arn:aws:iam::123456789012:role/dev-role");

		// Admin CAN spawn privileged template via templateRef
		const adminPrivSpawn = await harness.callToolAs(
			adminJwt,
			"spawn_workspace",
			{
				id: "ws-adm-priv",
				templateRef: "priv-tmpl",
			},
		);
		expect(adminPrivSpawn.isError).toBeUndefined();
	});

	test("blocks pre-seeded template ConfigMap app label, strips nogoo9/pod-template/user-sub from Pods, and blocks non-admin inline iam-role-arn & workspace-auth-mode", async () => {
		harness = await createMcpTestHarness({
			configMaps: [
				{
					metadata: {
						name: "hijack-app-tmpl",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
							app: "nogoo9-mcp",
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
						name: "identity-lbl-tmpl",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
							[ANNOTATION_KEYS.USER_SUB]: "admin-user",
							[ANNOTATION_KEYS.TYPE]: "other",
							tier: "gpu",
						},
					},
					data: {
						spec: JSON.stringify({
							containers: [{ name: "agent", image: "node:20" }],
						}),
					},
				},
			],
		});

		// Pre-seeded ConfigMap metadata.labels: { app: "nogoo9-mcp" } cannot spawn a Pod
		const blockedApp = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-app-hijack",
				templateRef: "hijack-app-tmpl",
			},
		);
		expect(blockedApp.isError).toBe(true);
		expect(blockedApp.text).toContain("Reserved pod label");

		// Pre-seeded ConfigMap strips nogoo9/pod-template and template identity labels while preserving safe labels
		const safeSpawn = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
			id: "ws-safe-lbl",
			templateRef: "identity-lbl-tmpl",
		});
		expect(safeSpawn.isError).toBeUndefined();
		const spawnedPod = harness.fake.getPod(
			safeSpawn.structuredContent?.podName as string,
			"nogoo9",
		);
		expect(
			spawnedPod?.metadata?.labels?.[ANNOTATION_KEYS.POD_TEMPLATE],
		).toBeUndefined();
		expect(spawnedPod?.metadata?.labels?.[ANNOTATION_KEYS.USER_SUB]).toBe(
			"alice",
		);
		expect(spawnedPod?.metadata?.labels?.[ANNOTATION_KEYS.TYPE]).toBe(
			"workspace",
		);
		expect(spawnedPod?.metadata?.labels?.tier).toBe("gpu");

		// Non-admin inline spawn_workspace rejects security-sensitive and ownership/RBAC annotations
		// across annotations, spec.annotations, and topLevelOverrides.annotations
		const blockedCases: Array<[string, string]> = [
			[
				ANNOTATION_KEYS.IAM_ROLE_ARN,
				"arn:aws:iam::123456789012:role/admin-role",
			],
			[ANNOTATION_KEYS.WORKSPACE_AUTH_MODE, "no-auth"],
			[ANNOTATION_KEYS.USER_SUB, "admin-user"],
			[ANNOTATION_KEYS.ALLOWED_ROLES, "nogoo9-admin"],
			[ANNOTATION_KEYS.ALLOWED_SCOPES, "nogoo9:admin"],
			[ANNOTATION_KEYS.LAST_UPGRADE_ERROR, "fake error"],
			["nogoo9/api.stats.visibility", "internal"],
		];
		for (const [badKey, badVal] of blockedCases) {
			for (const attempt of [
				{
					spec: { containers: [{ name: "agent", image: "node:20" }] },
					annotations: { [badKey]: badVal },
				},
				{
					spec: {
						annotations: { [badKey]: badVal },
						containers: [{ name: "agent", image: "node:20" }],
					},
				},
				{
					spec: { containers: [{ name: "agent", image: "node:20" }] },
					topLevelOverrides: { annotations: { [badKey]: badVal } },
				},
			]) {
				const res = await harness.callToolAs(devAliceJwt, "spawn_workspace", {
					id: "ws-inline-blocked",
					...attempt,
				});
				expect(res.isError).toBe(true);
				expect(res.text).toContain("Reserved pod annotation");
			}
		}

		// Non-admin inline spawn_workspace allows nogoo9/workspace-port + nogoo9/workspace-name
		const okDisplayName = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-inline-ok",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
				annotations: {
					[ANNOTATION_KEYS.WORKSPACE_PORT]: "8080",
					[ANNOTATION_KEYS.WORKSPACE_NAME]: "Alice Inline",
				},
			},
		);
		expect(okDisplayName.isError).toBeUndefined();
		const okPod = harness.fake.getPod(
			okDisplayName.structuredContent?.podName as string,
			"nogoo9",
		);
		expect(okPod?.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_PORT]).toBe(
			"8080",
		);
		expect(okPod?.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_NAME]).toBe(
			"Alice Inline",
		);

		// Non-admin templateRef spawn_workspace allows nogoo9/workspace-port override while still blocking user-sub/allowed-roles
		const okTemplatePortOverride = await harness.callToolAs(
			devAliceJwt,
			"spawn_workspace",
			{
				id: "ws-tmpl-port-ok",
				templateRef: "identity-lbl-tmpl",
				annotations: {
					[ANNOTATION_KEYS.WORKSPACE_PORT]: "8080",
					[ANNOTATION_KEYS.WORKSPACE_NAME]: "Alice Template Port",
				},
			},
		);
		expect(okTemplatePortOverride.isError).toBeUndefined();
		const tmplPortPod = harness.fake.getPod(
			okTemplatePortOverride.structuredContent?.podName as string,
			"nogoo9",
		);
		expect(
			tmplPortPod?.metadata?.annotations?.[ANNOTATION_KEYS.WORKSPACE_PORT],
		).toBe("8080");

		for (const blockedTmplKey of [
			ANNOTATION_KEYS.USER_SUB,
			ANNOTATION_KEYS.ALLOWED_ROLES,
		]) {
			const blockedTmplOverride = await harness.callToolAs(
				devAliceJwt,
				"spawn_workspace",
				{
					id: "ws-tmpl-override-blocked",
					templateRef: "identity-lbl-tmpl",
					annotations: { [blockedTmplKey]: "admin" },
				},
			);
			expect(blockedTmplOverride.isError).toBe(true);
			expect(blockedTmplOverride.text).toContain("Reserved pod annotation");
		}
	});

	test("enforces MAX_WORKSPACES_PER_USER across namespaces in cluster mode and under concurrent spawn_workspace calls", async () => {
		process.env.MAX_WORKSPACES_PER_USER = "2";
		process.env.MODE = "cluster";

		harness = await createMcpTestHarness({
			namespaces: ["nogoo9", "team-b"],
			pods: [
				// 1 active workspace in team-b already counts toward Alice's quota
				{
					metadata: {
						name: "ws-alice-teamb",
						namespace: "team-b",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-tb",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.5" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
				// Completed Succeeded pod in nogoo9 should NOT count
				{
					metadata: {
						name: "ws-alice-done",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-done",
							[ANNOTATION_KEYS.USER_SUB]: "alice",
						},
					},
					status: { phase: "Succeeded" },
					spec: { containers: [{ name: "agent", image: "node:20" }] },
				},
			],
		});

		// Fire 3 concurrent spawn_workspace calls for Alice — per-user lock serializes them so ONLY 1 succeeds (1 existing + 1 new = 2)!
		const results = await Promise.all([
			harness.callToolAs(devAliceJwt, "spawn_workspace", {
				id: "ws-c1",
				namespace: "nogoo9",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			}),
			harness.callToolAs(devAliceJwt, "spawn_workspace", {
				id: "ws-c2",
				namespace: "nogoo9",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			}),
			harness.callToolAs(devAliceJwt, "spawn_workspace", {
				id: "ws-c3",
				namespace: "nogoo9",
				spec: { containers: [{ name: "agent", image: "node:20" }] },
			}),
		]);

		const successes = results.filter((r) => !r.isError);
		const failures = results.filter((r) => r.isError);
		expect(successes).toHaveLength(1);
		expect(failures).toHaveLength(2);
		for (const f of failures) {
			expect(f.text).toContain("maximum allowed concurrent workspace limit");
		}

		// Bob (independent user) is unaffected by Alice's quota
		const bobSpawn = await harness.callToolAs(devBobJwt, "spawn_workspace", {
			id: "ws-bob-1",
			namespace: "nogoo9",
			spec: { containers: [{ name: "agent", image: "node:20" }] },
		});
		expect(bobSpawn.isError).toBeUndefined();

		// Admin bypasses quota even when exceeding limit
		const adminSpawn = await harness.callToolAs(adminJwt, "spawn_workspace", {
			id: "ws-adm-extra",
			userSub: "alice",
			namespace: "nogoo9",
			spec: { containers: [{ name: "agent", image: "node:20" }] },
		});
		expect(adminSpawn.isError).toBeUndefined();
	});
});
