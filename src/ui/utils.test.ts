import { describe, expect, test } from "bun:test";
import {
	appendQueryParam,
	buildWorkspaceRouteUrl,
	checkTemplateAccess,
	getValueByJsonPath,
	getWorkspaceIframeSandbox,
	isNoAuthWorkspace,
	isSafeRedirectUri,
	jsonToYaml,
	parseRefreshIntervalMs,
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

	test("quotes empty strings, floats, negative numbers, YAML booleans, and leading/trailing whitespace", () => {
		const yaml = jsonToYaml({
			empty: "",
			floatStr: "3.14",
			negStr: "-1",
			yesStr: "yes",
			noStr: "no",
			onStr: "on",
			offStr: "off",
			padded: " padded ",
			plain: "hello-world",
		});
		expect(yaml).toContain('empty: ""');
		expect(yaml).toContain('floatStr: "3.14"');
		expect(yaml).toContain('negStr: "-1"');
		expect(yaml).toContain('yesStr: "yes"');
		expect(yaml).toContain('noStr: "no"');
		expect(yaml).toContain('onStr: "on"');
		expect(yaml).toContain('offStr: "off"');
		expect(yaml).toContain('padded: " padded "');
		expect(yaml).toContain("plain: hello-world");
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

	test("unlocks restricted templates when authEnabled=false, supports admin bypass, and nogoo9:write implies nogoo9:read", () => {
		const restrictedTmpl = {
			allowedRoles: ["ml-user"],
			allowedScopes: ["nogoo9:read"],
		};

		// authEnabled=false unlocks even with empty token
		expect(
			checkTemplateAccess(restrictedTmpl, "", false, { authEnabled: false })
				.isAllowed,
		).toBe(true);

		// nogoo9:write implies nogoo9:read
		const writeTok = fakeJwt({
			sub: "user-2",
			roles: ["ml-user"],
			scope: "openid nogoo9:write",
		});
		expect(checkTemplateAccess(restrictedTmpl, writeTok, false).isAllowed).toBe(
			true,
		);

		// admin claim bypasses role/scope restrictions
		const adminTok = fakeJwt({
			sub: "admin-1",
			roles: ["nogoo9-admin"],
			scope: "openid",
		});
		expect(checkTemplateAccess(restrictedTmpl, adminTok, false).isAllowed).toBe(
			true,
		);
	});

	test("merges configOverride with window.__NOCR_OAUTH_CONFIG__ so authEnabled override preserves custom JSONPaths", () => {
		const prevWindow = (globalThis as any).window;
		(globalThis as any).window = {
			__NOCR_OAUTH_CONFIG__: {
				rolesJsonPath: "$['https://example.com/claims'].roles",
				scopeJsonPath: "$['https://example.com/claims'].scopes",
			},
		};
		try {
			const tmpl = { allowedRoles: ["ml-user"], allowedScopes: ["gpu:use"] };
			const matchingTok = fakeJwt({
				sub: "user-1",
				"https://example.com/claims": {
					roles: ["ml-user"],
					scopes: "gpu:use",
				},
			});
			expect(
				checkTemplateAccess(tmpl, matchingTok, false, { authEnabled: true })
					.isAllowed,
			).toBe(true);

			// Default claims must NOT bypass configured runtime JSONPaths when { authEnabled: true } is passed
			const defaultOnlyTok = fakeJwt({
				sub: "user-2",
				roles: ["ml-user"],
				scope: "gpu:use",
			});
			expect(
				checkTemplateAccess(tmpl, defaultOnlyTok, false, { authEnabled: true })
					.isAllowed,
			).toBe(false);

			// authEnabled: false still unlocks even with custom runtime JSONPaths
			expect(
				checkTemplateAccess(tmpl, "", false, { authEnabled: false }).isAllowed,
			).toBe(true);
		} finally {
			(globalThis as any).window = prevWindow;
		}
	});
});

describe("isSafeRedirectUri", () => {
	test("accepts same-origin http/https paths and rejects external, protocol-relative, non-http(s), null-origin, backslash, and control chars", () => {
		const prevWindow = (globalThis as any).window;
		(globalThis as any).window = {
			location: { origin: "https://nocr.example" },
		};
		try {
			expect(isSafeRedirectUri("/route/ws-1/")).toBe(true);
			expect(isSafeRedirectUri("https://nocr.example/ui")).toBe(true);
			expect(isSafeRedirectUri("//evil.com/phish")).toBe(false);
			expect(isSafeRedirectUri("https://evil.com/phish")).toBe(false);
			expect(isSafeRedirectUri("javascript:alert(1)")).toBe(false);
			expect(
				isSafeRedirectUri("data:text/html,<script>alert(1)</script>"),
			).toBe(false);
			expect(isSafeRedirectUri("about:blank")).toBe(false);
			expect(isSafeRedirectUri("/route\\evil")).toBe(false);
			expect(isSafeRedirectUri("/route/ws-1\r\nSet-Cookie: a=b")).toBe(false);
			expect(isSafeRedirectUri("/route/\x00ws")).toBe(false);

			// Null origin on window.location.origin must fail closed for full URLs
			(globalThis as any).window = {
				location: { origin: "null" },
			};
			expect(isSafeRedirectUri("about:blank")).toBe(false);
			expect(isSafeRedirectUri("https://nocr.example/ui")).toBe(false);
		} finally {
			(globalThis as any).window = prevWindow;
		}
	});
});

describe("Workspace URL, Sandbox, and Polling Helpers", () => {
	test("buildWorkspaceRouteUrl normalizes paths and appendQueryParam preserves existing query & hash", () => {
		expect(buildWorkspaceRouteUrl("/nocr", "ws-1", "api/stats")).toBe(
			"/nocr/route/ws-1/api/stats",
		);
		expect(
			appendQueryParam("/nocr/route/ws-1/?view=logs#line-1", "token", "abc"),
		).toBe("/nocr/route/ws-1/?view=logs&token=abc#line-1");
		expect(appendQueryParam("/nocr/route/ws-1/", "token", "a b")).toBe(
			"/nocr/route/ws-1/?token=a+b",
		);
	});

	test("getWorkspaceIframeSandbox omits allow-same-origin on no-auth and WorkspacePreviewModal", () => {
		const authWs = {
			annotations: { "nogoo9/workspace-auth-mode": "token-api" },
		};
		const noAuthWs = {
			annotations: { "nogoo9/workspace-auth-mode": "inject-headers, no-auth" },
		};

		expect(isNoAuthWorkspace(noAuthWs)).toBe(true);
		expect(isNoAuthWorkspace(authWs)).toBe(false);

		expect(getWorkspaceIframeSandbox(authWs)).toContain("allow-same-origin");
		expect(getWorkspaceIframeSandbox(noAuthWs)).not.toContain(
			"allow-same-origin",
		);
		expect(
			getWorkspaceIframeSandbox(authWs, {
				isPreviewModal: true,
				previewType: "html",
			}),
		).toBe("allow-scripts");
		expect(
			getWorkspaceIframeSandbox(authWs, {
				isPreviewModal: true,
				previewType: "markdown",
			}),
		).toBe("");
	});

	test("parseRefreshIntervalMs parses ms before s and handles init", () => {
		expect(parseRefreshIntervalMs("500ms")).toBe(500);
		expect(parseRefreshIntervalMs("5s")).toBe(5000);
		expect(parseRefreshIntervalMs("2m")).toBe(120000);
		expect(parseRefreshIntervalMs("init")).toBeNull();
	});
});
