import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
	"DISABLE_PERMISSION_CHECKS",
	"MANAGED_ONLY",
	"MODE",
	"NAMESPACE",
];

describe("Namespace MCP Tools", () => {
	const savedEnv: Record<string, string | undefined> = {};
	let harness: McpTestHarness | null = null;

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		process.env.AUTH_ENABLED = "true";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "developer";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.DISABLE_PERMISSION_CHECKS = "false";
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.MANAGED_ONLY;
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

	test("current_namespace and check_permissions enforce requestContextStore and ignore forged args.jwtPayload", async () => {
		harness = await createMcpTestHarness();

		const forgedAdminArgs = {
			jwtPayload: {
				sub: "attacker",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
		};

		const unauthNs = await harness.callToolAs(
			undefined,
			"current_namespace",
			forgedAdminArgs,
		);
		expect(unauthNs.isError).toBe(true);
		expect(unauthNs.text).toContain("Unauthorized: jwtPayload required");

		const unauthPerms = await harness.callToolAs(
			undefined,
			"check_permissions",
			forgedAdminArgs,
		);
		expect(unauthPerms.isError).toBe(true);
		expect(unauthPerms.text).toContain("Unauthorized: jwtPayload required");

		const readerJwt = {
			sub: "alice",
			scope: "nogoo9:read",
			realm_access: { roles: ["viewer"] },
		};
		const validNs = await harness.callToolAs(readerJwt, "current_namespace");
		expect(validNs.isError).toBeUndefined();
		expect(validNs.structuredContent).toEqual({
			namespace: "nogoo9",
			mode: "cluster",
		});

		const validPerms = await harness.callToolAs(readerJwt, "check_permissions");
		expect(validPerms.isError).toBeUndefined();
		expect(validPerms.structuredContent?.namespace).toBe("nogoo9");
		expect(validPerms.structuredContent?.mode).toBe("cluster");
	});

	test("get_capabilities enforces read auth, propagates InvalidUserIdentityError, and detects admin accurately", async () => {
		harness = await createMcpTestHarness();

		// Unauthenticated request (even with forged admin args) MUST fail
		const unauthCap = await harness.callToolAs(undefined, "get_capabilities", {
			jwtPayload: {
				sub: "attacker",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
		});
		expect(unauthCap.isError).toBe(true);
		expect(unauthCap.text).toContain("Unauthorized: jwtPayload required");

		// Missing read scope MUST fail
		const missingScope = await harness.callToolAs(
			{
				sub: "user-no-scope",
				scope: "openid profile",
				realm_access: { roles: ["viewer"] },
			},
			"get_capabilities",
		);
		expect(missingScope.isError).toBe(true);
		expect(missingScope.text).toContain("Forbidden");

		// Missing sub claim MUST propagate error rather than treating as anonymous non-admin
		const missingSub = await harness.callToolAs(
			{
				scope: "nogoo9:read",
				realm_access: { roles: ["viewer"] },
			},
			"get_capabilities",
		);
		expect(missingSub.isError).toBe(true);

		// Non-admin with forged admin args.jwtPayload -> succeeds with isAdmin: false
		const nonAdmin = await harness.callToolAs(
			{
				sub: "regular-user",
				scope: "nogoo9:read",
				realm_access: { roles: ["viewer"] },
			},
			"get_capabilities",
			{
				jwtPayload: {
					sub: "attacker",
					scope: "nogoo9:admin",
					realm_access: { roles: ["nogoo9-admin"] },
				},
			},
		);
		expect(nonAdmin.isError).toBeUndefined();
		expect(nonAdmin.structuredContent?.isAdmin).toBe(false);
		expect(nonAdmin.structuredContent?.authEnabled).toBe(true);
		expect(nonAdmin.structuredContent?.managedOnly).toBe(true);

		// Real admin via role + scope -> reports isAdmin: true
		const adminCap = await harness.callToolAs(
			{
				sub: "real-admin",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
			"get_capabilities",
		);
		expect(adminCap.isError).toBeUndefined();
		expect(adminCap.structuredContent?.isAdmin).toBe(true);

		// Admin via AUTH_ADMIN_USERS whitelist -> reports isAdmin: true
		process.env.AUTH_ADMIN_USERS = "whitelisted-alice";
		const whitelistCap = await harness.callToolAs(
			{ sub: "whitelisted-alice" },
			"get_capabilities",
		);
		expect(whitelistCap.isError).toBeUndefined();
		expect(whitelistCap.structuredContent?.isAdmin).toBe(true);
	});

	test("check_permissions and get_capabilities reflect real FakeK8s RBAC rules", async () => {
		harness = await createMcpTestHarness({
			rbacRules: [
				{ verb: "list", resource: "pods" },
				{ verb: "get", resource: "pods" },
				{ verb: "list", resource: "namespaces" },
				{ verb: "get", resource: "configmaps" },
				{ verb: "create", resource: "pods", allowed: false },
				{ verb: "delete", resource: "pods", allowed: false },
				{ verb: "patch", resource: "pods", allowed: false },
			],
		});

		const readerJwt = {
			sub: "alice",
			scope: "nogoo9:read",
			realm_access: { roles: ["viewer"] },
		};

		const perms = await harness.callToolAs(readerJwt, "check_permissions");
		expect(perms.isError).toBeUndefined();
		const enabled = perms.structuredContent?.enabledTools as string[];
		const disabled = perms.structuredContent?.disabledTools as string[];
		expect(enabled).toContain("list_pods");
		expect(enabled).toContain("get_pod");
		expect(enabled).toContain("list_workspaces");
		expect(disabled).toContain("create_pod");
		expect(disabled).toContain("delete_pod");
		expect(disabled).toContain("upgrade_workspace");

		const caps = await harness.callToolAs(readerJwt, "get_capabilities");
		expect(caps.isError).toBeUndefined();
		expect(caps.structuredContent?.enabledTools).toEqual(enabled);
	});
});
