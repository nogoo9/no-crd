import { describe, expect, test } from "bun:test";
import {
	checkTemplateAccess,
	getValueByJsonPath,
	isSafeRedirectUri,
	jsonToYaml,
} from "~/ui/utils.js";

function fakeJwt(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
		"base64url",
	);
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

describe("jsonToYaml string escaping", () => {
	test("escapes backslashes before double quotes in string scalar values", () => {
		const input = {
			testKey: 'value with "quotes" and \\backslashes\\',
		};
		const result = jsonToYaml(input);
		expect(result).toContain(
			'testKey: "value with \\"quotes\\" and \\\\backslashes\\\\"',
		);
	});

	test("handles multiline strings using block scalar format", () => {
		const input = {
			multiline: "line 1\nline 2\n",
		};
		const result = jsonToYaml(input);
		expect(result).toContain("multiline: |\n    line 1\n    line 2\n");
	});
});

describe("getValueByJsonPath", () => {
	test("supports dot and bracketed segments and rejects prototype-pollution keys", () => {
		const payload = {
			sub: "user-1",
			profile: { id: "nested-1" },
			"https://example.com/roles": ["dev", "ops"],
			nested: { "a.b": "bracket-dot" },
		};
		expect(getValueByJsonPath(payload, "$.sub")).toBe("user-1");
		expect(getValueByJsonPath(payload, "$.profile.id")).toBe("nested-1");
		expect(
			getValueByJsonPath(payload, "$['https://example.com/roles']"),
		).toEqual(["dev", "ops"]);
		expect(getValueByJsonPath(payload, '$.nested["a.b"]')).toBe("bracket-dot");
		expect(getValueByJsonPath(payload, "$.__proto__.polluted")).toBeUndefined();
		expect(getValueByJsonPath(payload, "$.constructor.name")).toBeUndefined();
		expect(getValueByJsonPath(payload, "$.prototype")).toBeUndefined();
		expect(getValueByJsonPath(payload, "$.toString")).toBeUndefined();
	});
});

describe("checkTemplateAccess", () => {
	test("reads rolesJsonPath/scopeJsonPath dynamically, gates default fallbacks, and splits string roles", () => {
		const tmpl = { allowedRoles: ["ml-user"], allowedScopes: ["gpu:use"] };

		// Custom bracketed paths + space/comma string roles
		const customTok = fakeJwt({
			sub: "user-1",
			roles: ["ml-user"],
			scp: ["gpu:use"],
			"https://example.com/claims": {
				roles: "reader, ml-user",
				scopes: "openid gpu:use",
			},
		});
		const allowed = checkTemplateAccess(tmpl, customTok, false, {
			rolesJsonPath: "$['https://example.com/claims'].roles",
			scopeJsonPath: "$['https://example.com/claims'].scopes",
		});
		expect(allowed.isAllowed).toBe(true);

		// When custom path is configured, default $.roles and $.scp fallbacks must NOT grant access
		const fallbackOnlyTok = fakeJwt({
			sub: "user-1",
			roles: ["ml-user"],
			scp: ["gpu:use"],
		});
		const denied = checkTemplateAccess(tmpl, fallbackOnlyTok, false, {
			rolesJsonPath: "$.custom_roles",
			scopeJsonPath: "$.custom_scopes",
		});
		expect(denied.isAllowed).toBe(false);

		// When default paths are active, $.roles and $.scp fallbacks apply
		const defaultFallbackAllowed = checkTemplateAccess(
			tmpl,
			fallbackOnlyTok,
			false,
			{
				rolesJsonPath: "$.realm_access.roles",
				scopeJsonPath: "$.scope",
			},
		);
		expect(defaultFallbackAllowed.isAllowed).toBe(true);
	});
});

describe("isSafeRedirectUri", () => {
	test("accepts same-origin relative paths and rejects external, protocol-relative, backslash, and control chars", () => {
		const prevWindow = (globalThis as any).window;
		(globalThis as any).window = {
			location: { origin: "https://nocr.example" },
		};
		try {
			expect(isSafeRedirectUri("/route/ws-1/")).toBe(true);
			expect(isSafeRedirectUri("https://nocr.example/ui")).toBe(true);
			expect(isSafeRedirectUri("//evil.com/phish")).toBe(false);
			expect(isSafeRedirectUri("https://evil.com/phish")).toBe(false);
			expect(isSafeRedirectUri("/route\\evil")).toBe(false);
			expect(isSafeRedirectUri("/route/ws-1\r\nSet-Cookie: a=b")).toBe(false);
			expect(isSafeRedirectUri("/route/\x00ws")).toBe(false);
		} finally {
			(globalThis as any).window = prevWindow;
		}
	});
});
