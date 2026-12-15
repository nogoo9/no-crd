import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as extApps from "@modelcontextprotocol/ext-apps/server";
import { clearPermissionCache, requestContextStore } from "~/k8s/index.js";
import { registerNamespaceTools } from "./namespace.js";

const registeredTools = new Map<string, (...args: any[]) => any>();

const k8sContext = {
	kc: { getCurrentCluster: () => null },
	coreApi: {},
	authApi: {
		createSelfSubjectAccessReview: async () => ({ status: { allowed: true } }),
	},
} as any;

describe("Namespace MCP Tools", () => {
	let registerSpy: any;

	beforeEach(() => {
		clearPermissionCache();
		registeredTools.clear();
		registerSpy = spyOn(extApps, "registerAppTool").mockImplementation(
			(_server: any, name: string, _schema: any, handler: any) => {
				registeredTools.set(name, handler);
				return {} as any;
			},
		);
		registerNamespaceTools({} as any, k8sContext, "nogoo9", "cluster");
		process.env.AUTH_ENABLED = "true";
		process.env.AUTH_ADMIN_ROLE = "nogoo9-admin";
		process.env.AUTH_REQUIRED_READ_ROLE = "";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "";
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "";
		process.env.DISABLE_PERMISSION_CHECKS = "true";
	});

	afterEach(() => {
		clearPermissionCache();
		registerSpy.mockRestore();
		delete process.env.AUTH_ENABLED;
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.DISABLE_PERMISSION_CHECKS;
	});

	test("current_namespace ignores forged args.jwtPayload and uses requestContextStore when AUTH_ENABLED=true", async () => {
		const handler = registeredTools.get("current_namespace")!;

		const unauthRes = await handler({
			jwtPayload: {
				sub: "attacker",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
		});
		expect(unauthRes.isError).toBe(true);
		expect(unauthRes.message).toContain("Unauthorized: jwtPayload required");

		const validRes = await requestContextStore.run(
			{ jwtPayload: { sub: "alice", scope: "nogoo9:read" } },
			() => handler({}),
		);
		expect(validRes.isError).toBeUndefined();
		expect(validRes.structuredContent).toEqual({
			namespace: "nogoo9",
			mode: "cluster",
		});
	});

	test("check_permissions ignores forged args.jwtPayload and uses requestContextStore when AUTH_ENABLED=true", async () => {
		const handler = registeredTools.get("check_permissions")!;

		const unauthRes = await handler({
			jwtPayload: {
				sub: "attacker",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
		});
		expect(unauthRes.isError).toBe(true);
		expect(unauthRes.content[0].text).toContain(
			"Unauthorized: jwtPayload required",
		);

		const validRes = await requestContextStore.run(
			{ jwtPayload: { sub: "alice", scope: "nogoo9:read" } },
			() => handler({}),
		);
		expect(validRes.isError).toBeUndefined();
		expect(validRes.structuredContent.namespace).toBe("nogoo9");
		expect(validRes.structuredContent.mode).toBe("cluster");
	});

	test("get_capabilities ignores forged admin args.jwtPayload and checks admin claims from requestContextStore", async () => {
		const handler = registeredTools.get("get_capabilities")!;

		// Empty store with forged admin args -> must NOT report isAdmin: true
		const emptyStoreRes = await handler({
			jwtPayload: {
				sub: "attacker",
				scope: "nogoo9:admin",
				realm_access: { roles: ["nogoo9-admin"] },
			},
		});
		expect(emptyStoreRes.isError).toBeUndefined();
		expect(emptyStoreRes.structuredContent.isAdmin).toBe(false);

		// Non-admin store with forged admin args -> must NOT report isAdmin: true
		const nonAdminRes = await requestContextStore.run(
			{
				jwtPayload: {
					sub: "regular-user",
					scope: "nogoo9:read",
					realm_access: { roles: ["viewer"] },
				},
			},
			() =>
				handler({
					jwtPayload: {
						sub: "attacker",
						scope: "nogoo9:admin",
						realm_access: { roles: ["nogoo9-admin"] },
					},
				}),
		);
		expect(nonAdminRes.structuredContent.isAdmin).toBe(false);

		// Admin claims inside requestContextStore -> reports isAdmin: true
		const adminRes = await requestContextStore.run(
			{
				jwtPayload: {
					sub: "real-admin",
					scope: "nogoo9:admin",
					realm_access: { roles: ["nogoo9-admin"] },
				},
			},
			() => handler({}),
		);
		expect(adminRes.structuredContent.isAdmin).toBe(true);
	});
});
