import { describe, expect, test } from "bun:test";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	InvalidUserIdentityError,
	SESSION_CLAIMS_SYMBOL,
	toDns1123Label,
	validateK8sLabelSub,
	WORKSPACE_ID_REGEX,
} from "./jwt-parser.js";

describe("jwt-parser unified claim extraction and K8s identity validation", () => {
	describe("validateK8sLabelSub & extractUserIdentity", () => {
		test("accepts valid K8s label-safe subject claims across dot and bracket JSONPaths", () => {
			expect(validateK8sLabelSub("Alice_User-1.dev")).toBe("Alice_User-1.dev");
			expect(
				extractUserIdentity(
					{ profile: { "user-id": "Nested_User.01" } },
					"$.profile['user-id']",
				),
			).toBe("Nested_User.01");
		});

		test("rejects email, pipe, whitespace, leading punctuation, and >63-character subjects with InvalidUserIdentityError (403)", () => {
			for (const bad of [
				"",
				"alice@example.com",
				"auth0|12345",
				"-leading",
				"trailing-",
				"a".repeat(64),
			]) {
				expect(() => validateK8sLabelSub(bad)).toThrow(
					InvalidUserIdentityError,
				);
			}

			try {
				extractUserIdentity({ custom_id: "alice@example.com" }, "$.custom_id");
				expect(true).toBe(false);
			} catch (err) {
				expect(err).toBeInstanceOf(InvalidUserIdentityError);
				expect((err as InvalidUserIdentityError).statusCode).toBe(403);
				expect((err as Error).message).toContain("AUTH_SUB_JSONPATH");
			}
		});
	});

	describe("extractUserRoles & extractUserScopes default-only fallback gating", () => {
		test("uses $.roles and $.scp fallbacks only when configured paths are default", () => {
			const payload = {
				roles: ["viewer"],
				scp: "mcp:read",
			};
			expect(extractUserRoles(payload, "$.realm_access.roles")).toEqual([
				"viewer",
			]);
			expect(extractUserScopes(payload, "$.scope")).toEqual(["mcp:read"]);

			// Custom JSONPath must NOT silently fall back to $.roles / $.scp
			expect(extractUserRoles(payload, "$.custom_roles")).toEqual([]);
			expect(extractUserScopes(payload, "$.custom_scope")).toEqual([]);
		});

		test("reads custom dot and bracketed JSONPath arrays and delimited strings safely", () => {
			const payload = {
				"https://example.com/claims": {
					roles: "admin, editor",
					scopes: ["mcp:read", "mcp:write"],
				},
			};
			expect(
				extractUserRoles(payload, "$['https://example.com/claims'].roles"),
			).toEqual(["admin", "editor"]);
			expect(
				extractUserScopes(payload, "$['https://example.com/claims'].scopes"),
			).toEqual(["mcp:read", "mcp:write"]);
		});

		test("prefers attached SESSION_CLAIMS_SYMBOL canonical claims over JSONPath lookup", () => {
			const payload: Record<PropertyKey, unknown> = {
				[SESSION_CLAIMS_SYMBOL]: {
					sub: "session-user",
					roles: ["role-a"],
					scopes: ["mcp:read"],
				},
			};
			expect(extractUserIdentity(payload, "$['custom.nested'].id")).toBe(
				"session-user",
			);
			expect(extractUserRoles(payload, "$['custom.nested'].roles")).toEqual([
				"role-a",
			]);
			expect(extractUserScopes(payload, "$['custom.nested'].scopes")).toEqual([
				"mcp:read",
			]);
		});
	});

	describe("toDns1123Label & WORKSPACE_ID_REGEX", () => {
		test("normalizes mixed-case and underscore subjects into lowercase DNS-1123 labels", () => {
			expect(toDns1123Label("ws-Test_User.Alpha-ws1")).toBe(
				"ws-test-user-alpha-ws1",
			);
			expect(toDns1123Label("___")).toBe("u");
		});

		test("truncates >63-char labels with deterministic SHA-256 suffix avoiding collisions", () => {
			const a = toDns1123Label(`ws-${"a".repeat(70)}-1`);
			const b = toDns1123Label(`ws-${"a".repeat(70)}-2`);
			expect(a.length).toBeLessThanOrEqual(63);
			expect(b.length).toBeLessThanOrEqual(63);
			expect(a).not.toBe(b);
			expect(a).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
		});

		test("handles long repeated hyphen sequences in linear time", () => {
			expect(toDns1123Label("-".repeat(50_000))).toBe("u");
			expect(
				toDns1123Label(`${"-".repeat(50_000)}abc${"-".repeat(50_000)}`),
			).toBe("abc");
		});

		test("WORKSPACE_ID_REGEX accepts valid IDs and rejects traversal or >63-char IDs", () => {
			expect(WORKSPACE_ID_REGEX.test("ws_1-Alpha")).toBe(true);
			expect(WORKSPACE_ID_REGEX.test("../evil")).toBe(false);
			expect(WORKSPACE_ID_REGEX.test("a".repeat(64))).toBe(false);
		});
	});
});
