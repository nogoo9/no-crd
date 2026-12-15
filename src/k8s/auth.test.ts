import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	createFakeOidc,
	type FakeOidc,
	signHs256Jwt,
} from "~/test-utils/index.js";
import {
	_resetJwksCacheForTesting,
	base64urlDecode,
	checkResourceAllowed,
	extractAdminRole,
	extractTokenFromCookie,
	extractUserIdentity,
	hasRequiredRole,
	hasRequiredScope,
	InvalidUserIdentityError,
	isAdminUser,
	verifyAccessOrThrow,
	verifyScopeOrThrow,
	verifyTemplateAccessOrThrow,
	verifyToken,
} from "./auth.js";

describe("extractUserIdentity", () => {
	test("extracts sub correctly", () => {
		const payload = { sub: "user-123" };
		expect(extractUserIdentity(payload, "$.sub")).toBe("user-123");
	});

	test("extracts numeric sub correctly", () => {
		const payload = { sub: 123 };
		expect(extractUserIdentity(payload, "$.sub")).toBe("123");
	});

	test("extracts custom claims with jsonpath", () => {
		const payload = {
			user: {
				id: "user-456",
			},
			roles: ["admin"],
		};
		expect(extractUserIdentity(payload, "$.user.id")).toBe("user-456");
	});

	test("throws if claim missing", () => {
		expect(() => extractUserIdentity({ name: "Bob" }, "$.sub")).toThrow(
			"Unauthorized: Identity claim not found in token",
		);
	});

	test("throws if payload is null or not object", () => {
		expect(() => extractUserIdentity(null, "$.sub")).toThrow(
			"Unauthorized: Invalid token payload",
		);
		expect(() => extractUserIdentity("string", "$.sub")).toThrow(
			"Unauthorized: Invalid token payload",
		);
	});

	test("throws if identity claim is not primitive", () => {
		const payload = { sub: { id: "user-123" } };
		expect(() => extractUserIdentity(payload, "$.sub")).toThrow(
			"Unauthorized: Identity claim must be a string or number",
		);
	});
});

describe("extractAdminRole", () => {
	test("returns true if role is present in array", () => {
		const payload = { realm_access: { roles: ["user", "nogoo9-admin"] } };
		expect(
			extractAdminRole(payload, "$.realm_access.roles", "nogoo9-admin"),
		).toBe(true);
	});

	test("returns false if role is not present in array", () => {
		const payload = { realm_access: { roles: ["user"] } };
		expect(
			extractAdminRole(payload, "$.realm_access.roles", "nogoo9-admin"),
		).toBe(false);
	});

	test("returns true if role matches string", () => {
		const payload = { realm_access: { roles: "nogoo9-admin" } };
		expect(
			extractAdminRole(payload, "$.realm_access.roles", "nogoo9-admin"),
		).toBe(true);
	});

	test("returns false if JSONPath match fails", () => {
		const payload = {};
		expect(
			extractAdminRole(payload, "$.realm_access.roles", "nogoo9-admin"),
		).toBe(false);
	});
});

describe("extractTokenFromCookie", () => {
	test("extracts cookie correctly", () => {
		const cookie = "nocr_token=abc-123; other=xyz";
		expect(extractTokenFromCookie(cookie, "nocr_token")).toBe("abc-123");
	});

	test("returns undefined if cookie missing", () => {
		const cookie = "other=xyz";
		expect(extractTokenFromCookie(cookie, "nocr_token")).toBeUndefined();
	});

	test("returns undefined if cookie header empty", () => {
		expect(extractTokenFromCookie(null, "nocr_token")).toBeUndefined();
	});
});

describe("hasRequiredScope", () => {
	test("returns true if no scope is required", () => {
		expect(hasRequiredScope({}, undefined)).toBe(true);
		expect(hasRequiredScope({}, "")).toBe(true);
	});

	test("returns false if payload is null or invalid", () => {
		expect(hasRequiredScope(null, "mcp:read")).toBe(false);
		expect(hasRequiredScope("invalid", "mcp:read")).toBe(false);
	});

	test("checks space-separated scope string", () => {
		const payload = { scope: "openid profile mcp:read" };
		expect(hasRequiredScope(payload, "mcp:read")).toBe(true);
		expect(hasRequiredScope(payload, "mcp:write")).toBe(false);
	});

	test("checks array scope list", () => {
		const payload = { scope: ["openid", "profile", "mcp:read"] };
		expect(hasRequiredScope(payload, "mcp:read")).toBe(true);
		expect(hasRequiredScope(payload, "mcp:write")).toBe(false);
	});

	test("checks scp fallback", () => {
		const payload = { scp: "openid profile mcp:read" };
		expect(hasRequiredScope(payload, "mcp:read")).toBe(true);
	});

	test("checks custom JSONPath claim location", () => {
		const payload = { custom: { myScope: "mcp:read" } };
		expect(hasRequiredScope(payload, "mcp:read", "$.custom.myScope")).toBe(
			true,
		);
		expect(hasRequiredScope(payload, "mcp:write", "$.custom.myScope")).toBe(
			false,
		);
	});
});

describe("verifyScopeOrThrow", () => {
	test("does not throw if valid scope", () => {
		const payload = { scope: "mcp:read" };
		expect(() => verifyScopeOrThrow(payload, "mcp:read")).not.toThrow();
	});

	test("throws if invalid scope", () => {
		const payload = { scope: "mcp:read" };
		expect(() => verifyScopeOrThrow(payload, "mcp:write")).toThrow(
			"Forbidden: Missing required scope: mcp:write",
		);
	});
});

describe("hasRequiredRole", () => {
	test("returns true if no role required", () => {
		expect(hasRequiredRole({ roles: ["user"] })).toBe(true);
	});

	test("returns false if invalid payload", () => {
		expect(hasRequiredRole(null, "admin")).toBe(false);
	});

	test("returns true if user is admin (bypass)", () => {
		const payload = { realm_access: { roles: ["admin"] } };
		expect(hasRequiredRole(payload, "some-other-role")).toBe(true);
	});

	test("checks space/comma-separated role string", () => {
		const payload = { roles: "user,editor viewer" };
		expect(hasRequiredRole(payload, "editor", "$.roles")).toBe(true);
		expect(hasRequiredRole(payload, "viewer", "$.roles")).toBe(true);
		expect(hasRequiredRole(payload, "other", "$.roles")).toBe(false);
	});

	test("checks array role list", () => {
		const payload = { roles: ["user", "editor"] };
		expect(hasRequiredRole(payload, "editor", "$.roles")).toBe(true);
		expect(hasRequiredRole(payload, "other", "$.roles")).toBe(false);
	});

	test("extractAdminRole delegates to extractUserRoles default $.roles fallback for admin bypass", () => {
		const payload = { roles: "user,admin viewer" };
		expect(hasRequiredRole(payload, "other", "$.roles")).toBe(true);
	});

	test("checks $.realm_access.roles default fallback", () => {
		const payload = { realm_access: { roles: ["mcp-reader"] } };
		expect(hasRequiredRole(payload, "mcp-reader")).toBe(true);
	});

	test("returns false on custom JSONPath when only $.roles exists", () => {
		const payload = { roles: ["viewer"] };
		expect(hasRequiredRole(payload, "viewer", "$.custom_roles")).toBe(true); // defaultRole fallback
		expect(hasRequiredRole(payload, "user", "$.custom_roles")).toBe(false);
	});

	test("reads custom bracketed JSONPath and [SESSION_CLAIMS_SYMBOL] claims", () => {
		const sym = Symbol.for("nogoo9.sessionClaims");
		const customPayload = { custom: { roles: ["user"] } };
		expect(hasRequiredRole(customPayload, "user", "$.custom.roles")).toBe(true);

		const symPayload: Record<PropertyKey, unknown> = {
			[sym]: { sub: "u1", roles: ["lead-dev"], scopes: ["mcp:read"] },
		};
		expect(hasRequiredRole(symPayload, "lead-dev", "$['custom'].roles")).toBe(
			true,
		);
	});
});

describe("verifyAccessOrThrow", () => {
	beforeEach(() => {
		process.env.AUTH_REQUIRED_READ_SCOPE = "read-scope";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "write-scope";
		process.env.AUTH_REQUIRED_READ_ROLE = "read-role";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "write-role";
	});

	afterEach(() => {
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
	});

	test("passes if both scope and role are valid", () => {
		const payload = {
			scope: "read-scope",
			realm_access: { roles: ["read-role"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).not.toThrow();
	});

	test("throws if scope is missing", () => {
		const payload = {
			scope: "other-scope",
			realm_access: { roles: ["read-role"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).toThrow(
			"Missing required scope",
		);
	});

	test("throws if role is missing", () => {
		const payload = {
			scope: "read-scope",
			realm_access: { roles: ["other-role"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).toThrow(
			"Missing required role",
		);
	});

	test("allows admin to bypass missing role check", () => {
		const payload = {
			scope: "read-scope",
			realm_access: { roles: ["admin"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).not.toThrow();
	});

	test("throws if scope claim is completely missing (fail-closed) even when role is valid", () => {
		const payload = {
			realm_access: { roles: ["read-role"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).toThrow(
			"Forbidden: Missing required scope: read-scope",
		);
	});

	test("passes if AUTH_REQUIRED_READ_SCOPE is explicitly unset (empty string)", () => {
		process.env.AUTH_REQUIRED_READ_SCOPE = "";
		const payload = {
			realm_access: { roles: ["read-role"] },
		};
		expect(() => verifyAccessOrThrow(payload, "read")).not.toThrow();
	});

	test("throws if role claim is completely missing but scope is valid", () => {
		const payload = {
			scope: "read-scope",
		};
		expect(() => verifyAccessOrThrow(payload, "read")).toThrow(
			"Forbidden: Missing required role: read-role",
		);
	});
});

describe("verifyToken with local JWKS file", () => {
	let tempDir: string;
	let tempJwksFile: string;

	beforeEach(() => {
		_resetJwksCacheForTesting();
		tempDir = mkdtempSync(join(tmpdir(), "nocr-jwks-"));
		tempJwksFile = join(tempDir, "jwks.json");
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
		_resetJwksCacheForTesting();
		delete process.env.JWKS_URI;
		delete process.env.JWT_AUDIENCE;
	});

	test("verifies token using local JWKS file and file:// URL", async () => {
		// 1. Generate an RS256 key pair
		const keyPair = await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: { name: "SHA-256" },
			},
			true,
			["sign", "verify"],
		);

		// 2. Export public key as JWK
		const jwk = (await crypto.subtle.exportKey(
			"jwk",
			keyPair.publicKey,
		)) as any;
		jwk.kid = "test-key-id";
		jwk.alg = "RS256";

		// 3. Write JWKS to local file in os.tmpdir()
		writeFileSync(tempJwksFile, JSON.stringify({ keys: [jwk] }));

		// 4. Create a signed JWT
		const header = { alg: "RS256", kid: "test-key-id" };
		const payload = {
			sub: "user-123",
			aud: "http://test-audience",
			exp: Math.floor(Date.now() / 1000) + 300,
		};

		const headerB64 = Buffer.from(JSON.stringify(header)).toString("base64url");
		const payloadB64 = Buffer.from(JSON.stringify(payload)).toString(
			"base64url",
		);
		const dataToSign = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

		const signatureBuffer = await crypto.subtle.sign(
			"RSASSA-PKCS1-v1_5",
			keyPair.privateKey,
			dataToSign,
		);
		const signatureB64 = Buffer.from(signatureBuffer).toString("base64url");
		const token = `${headerB64}.${payloadB64}.${signatureB64}`;

		// 5. Verify using the local JWKS file path
		process.env.JWKS_URI = tempJwksFile;
		process.env.JWT_AUDIENCE = "http://test-audience";

		const decoded = await verifyToken(token, "http://test-audience");
		expect(decoded.sub).toBe("user-123");

		// Test using file:// prefix as well
		process.env.JWKS_URI = `file://${resolve(tempJwksFile)}`;

		const decoded2 = await verifyToken(token, "http://test-audience");
		expect(decoded2.sub).toBe("user-123");
	});
});

describe("defaultRole fallback checks", () => {
	beforeEach(() => {
		process.env.AUTH_DEFAULT_ROLE = "viewer";
	});

	afterEach(() => {
		delete process.env.AUTH_DEFAULT_ROLE;
	});

	test("hasRequiredRole returns true if role is missing but requested role is the default role", () => {
		const payload = {}; // missing role completely
		expect(hasRequiredRole(payload, "viewer")).toBe(true);
		expect(hasRequiredRole(payload, "admin")).toBe(false);
	});

	test("hasRequiredScope fails closed (returns false) if scope is missing completely", () => {
		const payload = {}; // missing scope completely
		expect(hasRequiredScope(payload, "viewer")).toBe(false);
		expect(hasRequiredScope(payload, "read")).toBe(false);
	});
});

describe("admin scope and access hierarchy", () => {
	beforeEach(() => {
		process.env.AUTH_ADMIN_ROLE = "admin";
		process.env.AUTH_REQUIRED_ADMIN_SCOPE = "nogoo9:admin";
		process.env.AUTH_REQUIRED_READ_SCOPE = "nogoo9:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "nogoo9:write";
		process.env.AUTH_REQUIRED_READ_ROLE = "viewer";
		process.env.AUTH_REQUIRED_WRITE_ROLE = "user";
	});

	afterEach(() => {
		delete process.env.AUTH_ADMIN_ROLE;
		delete process.env.AUTH_REQUIRED_ADMIN_SCOPE;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
		delete process.env.AUTH_REQUIRED_READ_ROLE;
		delete process.env.AUTH_REQUIRED_WRITE_ROLE;
	});

	test("verifyAccessOrThrow(payload, 'admin') passes if both admin role and admin scope are present", () => {
		const payload = {
			scope: "nogoo9:admin",
			realm_access: { roles: ["admin"] },
		};
		expect(() => verifyAccessOrThrow(payload, "admin")).not.toThrow();
	});

	test("verifyAccessOrThrow(payload, 'admin') throws if admin role is present but admin scope is missing", () => {
		const payload = {
			scope: "nogoo9:read",
			realm_access: { roles: ["admin"] },
		};
		expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
			"Forbidden: Missing required scope: nogoo9:admin",
		);
	});

	test("verifyAccessOrThrow(payload, 'admin') throws if admin scope is present but admin role is missing", () => {
		const payload = {
			scope: "nogoo9:admin",
			realm_access: { roles: ["user"] },
		};
		expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
			"Forbidden: Missing required role: admin",
		);
	});

	test("verifyAccessOrThrow(payload, 'admin') throws if admin scope is missing completely even when admin role is present", () => {
		const payload = {
			realm_access: { roles: ["admin"] },
		};
		expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
			"Forbidden: Missing required scope: nogoo9:admin",
		);
	});

	test("verifyAccessOrThrow(payload, 'admin') throws if admin scope is present but role is missing completely", () => {
		const payload = {
			scope: "nogoo9:admin",
		};
		expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
			"Forbidden: Missing required role: admin",
		);
	});

	describe("AUTH_ADMIN_USERS whitelist workaround", () => {
		const origAdminUsers = process.env.AUTH_ADMIN_USERS;

		afterEach(() => {
			if (origAdminUsers !== undefined) {
				process.env.AUTH_ADMIN_USERS = origAdminUsers;
			} else {
				delete process.env.AUTH_ADMIN_USERS;
			}
		});

		test("whitelisted user sub bypasses scope and role checks for admin access", () => {
			process.env.AUTH_ADMIN_USERS = "whitelisted-sub-123, other-admin";
			const payload = { sub: "whitelisted-sub-123" };
			expect(() => verifyAccessOrThrow(payload, "admin")).not.toThrow();
			expect(isAdminUser(payload)).toBe(true);
		});

		test("non-whitelisted user sub is rejected if missing admin scope and role", () => {
			process.env.AUTH_ADMIN_USERS = "whitelisted-sub-123, other-admin";
			const payload = { sub: "regular-user-456" };
			expect(() => verifyAccessOrThrow(payload, "admin")).toThrow("Forbidden:");
			expect(isAdminUser(payload)).toBe(false);
		});
	});

	test("hasRequiredScope allows nogoo9:admin to satisfy nogoo9:read and nogoo9:write checks", () => {
		const payload = { scope: "nogoo9:admin" };
		expect(hasRequiredScope(payload, "nogoo9:read")).toBe(true);
		expect(hasRequiredScope(payload, "nogoo9:write")).toBe(true);
	});

	test("hasRequiredScope allows nogoo9:write to satisfy nogoo9:read checks", () => {
		const payload = { scope: "nogoo9:write" };
		expect(hasRequiredScope(payload, "nogoo9:read")).toBe(true);
	});

	describe("granular matrix combinations (ADR-020)", () => {
		test("Missing scope + viewer role + workspace:write -> Blocked (fail-closed)", () => {
			const payload = { realm_access: { roles: ["viewer"] } };
			expect(() => verifyAccessOrThrow(payload, "workspace:write")).toThrow(
				"Forbidden: Missing required scope: nogoo9:write",
			);
		});

		test("nogoo9:read scope + viewer role + workspace:write -> Blocked", () => {
			const payload = {
				scope: "nogoo9:read",
				realm_access: { roles: ["viewer"] },
			};
			expect(() => verifyAccessOrThrow(payload, "workspace:write")).toThrow(
				"Forbidden: Missing required scope: nogoo9:write",
			);
		});

		test("nogoo9:write scope + viewer role + workspace:write -> Allowed", () => {
			const payload = {
				scope: "nogoo9:write",
				realm_access: { roles: ["viewer"] },
			};
			expect(() =>
				verifyAccessOrThrow(payload, "workspace:write"),
			).not.toThrow();
		});

		test("nogoo9:write scope + viewer role + template:create -> Blocked", () => {
			const payload = {
				scope: "nogoo9:write",
				realm_access: { roles: ["viewer"] },
			};
			expect(() => verifyAccessOrThrow(payload, "template:create")).toThrow(
				"Forbidden: Missing required role: user",
			);
		});

		test("nogoo9:write scope + user role + template:create -> Allowed", () => {
			const payload = {
				scope: "nogoo9:write",
				realm_access: { roles: ["user"] },
			};
			expect(() =>
				verifyAccessOrThrow(payload, "template:create"),
			).not.toThrow();
		});

		test("nogoo9:write scope + user role + template:write -> Allowed", () => {
			const payload = {
				scope: "nogoo9:write",
				realm_access: { roles: ["user"] },
			};
			expect(() =>
				verifyAccessOrThrow(payload, "template:write"),
			).not.toThrow();
		});

		test("nogoo9:admin scope + admin role + workspace:write -> Allowed", () => {
			const payload = {
				scope: "nogoo9:admin",
				realm_access: { roles: ["admin"] },
			};
			expect(() =>
				verifyAccessOrThrow(payload, "workspace:write"),
			).not.toThrow();
		});

		test("nogoo9:admin scope + user role + admin -> Blocked", () => {
			const payload = {
				scope: "nogoo9:admin",
				realm_access: { roles: ["user"] },
			};
			expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
				"Forbidden: Missing required role: admin",
			);
		});

		test("nogoo9:write scope + admin role + admin -> Blocked", () => {
			const payload = {
				scope: "nogoo9:write",
				realm_access: { roles: ["admin"] },
			};
			expect(() => verifyAccessOrThrow(payload, "admin")).toThrow(
				"Forbidden: Missing required scope: nogoo9:admin",
			);
		});
	});

	describe("verifyTemplateAccessOrThrow", () => {
		const originalAuthEnabled = process.env.AUTH_ENABLED;

		beforeEach(() => {
			process.env.AUTH_ENABLED = "true";
		});

		afterEach(() => {
			process.env.AUTH_ENABLED = originalAuthEnabled;
		});

		test("passes when no template annotations exist", () => {
			expect(() =>
				verifyTemplateAccessOrThrow(
					{},
					{ realm_access: { roles: ["user"] } },
					false,
					"my-tmpl",
				),
			).not.toThrow();
		});

		test("passes for admin users bypassing role/scope checks", () => {
			const ann = {
				"nogoo9/allowed-roles": "lead-dev",
				"nogoo9/allowed-scopes": "special:scope",
			};
			expect(() =>
				verifyTemplateAccessOrThrow(ann, {}, true, "admin-tmpl"),
			).not.toThrow();
		});

		test("passes when non-admin user possesses required role", () => {
			const ann = { "nogoo9/allowed-roles": "developer, lead-dev" };
			const payload = { realm_access: { roles: ["developer"] } };
			expect(() =>
				verifyTemplateAccessOrThrow(ann, payload, false, "dev-tmpl"),
			).not.toThrow();
		});

		test("throws when non-admin user lacks required role", () => {
			const ann = { "nogoo9/allowed-roles": "lead-dev" };
			const payload = { realm_access: { roles: ["developer"] } };
			expect(() =>
				verifyTemplateAccessOrThrow(ann, payload, false, "dev-tmpl"),
			).toThrow("Forbidden: Missing required role for template");
		});

		test("passes when non-admin user possesses required scope", () => {
			const ann = { "nogoo9/allowed-scopes": "nogoo9:write, workspace:create" };
			const payload = { scope: "nogoo9:write" };
			expect(() =>
				verifyTemplateAccessOrThrow(ann, payload, false, "scope-tmpl"),
			).not.toThrow();
		});

		test("throws when non-admin user lacks required scope", () => {
			const ann = { "nogoo9/allowed-scopes": "special:scope" };
			const payload = { scope: "nogoo9:read" };
			expect(() =>
				verifyTemplateAccessOrThrow(ann, payload, false, "scope-tmpl"),
			).toThrow("Forbidden: Missing required scope for template");
		});

		test("evaluates AND rule when both allowed-roles and allowed-scopes exist", () => {
			const ann = {
				"nogoo9/allowed-roles": "developer",
				"nogoo9/allowed-scopes": "nogoo9:write",
			};
			// User has role but lacks scope -> throws
			const missingScopePayload = {
				realm_access: { roles: ["developer"] },
				scope: "nogoo9:read",
			};
			expect(() =>
				verifyTemplateAccessOrThrow(
					ann,
					missingScopePayload,
					false,
					"and-tmpl",
				),
			).toThrow("Forbidden: Missing required scope");

			// User has scope but lacks role -> throws
			const missingRolePayload = {
				realm_access: { roles: ["guest"] },
				scope: "nogoo9:write",
			};
			expect(() =>
				verifyTemplateAccessOrThrow(ann, missingRolePayload, false, "and-tmpl"),
			).toThrow("Forbidden: Missing required role");

			// User has both role and scope -> passes
			const validPayload = {
				realm_access: { roles: ["developer"] },
				scope: "nogoo9:write",
			};
			expect(() =>
				verifyTemplateAccessOrThrow(ann, validPayload, false, "and-tmpl"),
			).not.toThrow();
		});

		test("partial admin claims (admin role without admin scope, or admin scope without admin role) do NOT bypass template restrictions (ADR-027)", () => {
			const ann = {
				"nogoo9/allowed-roles": "lead-dev",
				"nogoo9/allowed-scopes": "special:scope",
			};

			// Admin role ONLY (missing nogoo9:admin scope) -> Forbidden
			expect(() =>
				verifyTemplateAccessOrThrow(
					ann,
					{
						sub: "partial-role-admin",
						realm_access: { roles: ["admin"] },
						scope: "nogoo9:write",
					},
					false,
					"restricted-tmpl",
				),
			).toThrow("Forbidden: Missing required role for template");

			// Admin scope ONLY (missing admin role) -> Forbidden
			expect(() =>
				verifyTemplateAccessOrThrow(
					ann,
					{
						sub: "partial-scope-admin",
						realm_access: { roles: ["lead-dev"] },
						scope: "nogoo9:admin",
					},
					false,
					"restricted-tmpl",
				),
			).toThrow("Forbidden: Missing required scope for template");

			// Full admin (BOTH admin role AND nogoo9:admin scope) -> allowed
			expect(() =>
				verifyTemplateAccessOrThrow(
					ann,
					{
						sub: "full-admin",
						realm_access: { roles: ["admin"] },
						scope: "nogoo9:admin",
					},
					false,
					"restricted-tmpl",
				),
			).not.toThrow();
		});
	});
});

describe("Phase 1 security hardening (alg binding, claims, JWKS cooldown, introspection, InvalidUserIdentityError)", () => {
	let oidc: FakeOidc | null = null;
	const originalEnv = { ...process.env };

	beforeEach(() => {
		_resetJwksCacheForTesting();
		delete process.env.JWT_SECRET;
		delete process.env.JWT_PUBLIC_KEY;
		delete process.env.JWKS_URI;
		delete process.env.JWT_AUDIENCE;
		delete process.env.OAUTH_CLIENT_ID;
		delete process.env.AUTH_ISSUER;
		delete process.env.JWT_ISSUER;
		delete process.env.INTROSPECTION_ENDPOINT;
		delete process.env.JWT_INTROSPECTION_ENDPOINT;
		delete process.env.JWT_VERIFICATION_REQUIRED;
		delete process.env.AUTH_ADMIN_USERS;
		delete process.env.PROXY_SESSION_SECRET;
		delete process.env.AUTH_REQUIRED_READ_SCOPE;
		delete process.env.AUTH_REQUIRED_WRITE_SCOPE;
	});

	afterEach(async () => {
		if (oidc) {
			await oidc.close();
			oidc = null;
		}
		_resetJwksCacheForTesting();
		for (const key of Object.keys(process.env)) {
			if (!(key in originalEnv)) {
				delete process.env[key];
			}
		}
		Object.assign(process.env, originalEnv);
	});

	async function signHs256(
		header: Record<string, unknown>,
		payload: Record<string, unknown>,
		secret: string,
	): Promise<string> {
		const h = Buffer.from(JSON.stringify(header)).toString("base64url");
		const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
		const key = await crypto.subtle.importKey(
			"raw",
			new TextEncoder().encode(secret),
			{ name: "HMAC", hash: { name: "SHA-256" } },
			false,
			["sign"],
		);
		const sig = await crypto.subtle.sign(
			"HMAC",
			key,
			new TextEncoder().encode(`${h}.${p}`),
		);
		return `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
	}

	test("rejects alg=none, missing alg, and HS256 when asymmetric keys are configured", async () => {
		process.env.JWT_SECRET = "super-secret-hmac-key";
		const future = Math.floor(Date.now() / 1000) + 300;

		const noneHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString(
			"base64url",
		);
		const payloadB64 = Buffer.from(
			JSON.stringify({ sub: "alice", exp: future }),
		).toString("base64url");
		await expect(verifyToken(`${noneHeader}.${payloadB64}.`)).rejects.toThrow(
			"Unsupported token algorithm",
		);

		const missingAlgHeader = Buffer.from(JSON.stringify({})).toString(
			"base64url",
		);
		await expect(
			verifyToken(`${missingAlgHeader}.${payloadB64}.sig`),
		).rejects.toThrow("Unsupported token algorithm");

		const hsToken = await signHs256(
			{ alg: "HS256" },
			{ sub: "alice", exp: future },
			"super-secret-hmac-key",
		);
		expect((await verifyToken(hsToken)).sub).toBe("alice");

		process.env.JWT_PUBLIC_KEY =
			"-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE\n-----END PUBLIC KEY-----";
		await expect(verifyToken(hsToken)).rejects.toThrow(
			"Algorithm HS256 is not allowed when asymmetric keys are configured",
		);
	});

	test("enforces exp (including 0 and missing exp), nbf (with 30s skew), iss, and OAUTH_CLIENT_ID aud fallback", async () => {
		process.env.JWT_SECRET = "super-secret-hmac-key";
		process.env.AUTH_ISSUER = "https://idp.example.com/realms/nogoo9";
		process.env.OAUTH_CLIENT_ID = "nogoo9-ui";
		const now = Math.floor(Date.now() / 1000);

		const expZero = await signHs256(
			{ alg: "HS256" },
			{ sub: "alice", exp: 0, iss: process.env.AUTH_ISSUER, aud: "nogoo9-ui" },
			"super-secret-hmac-key",
		);
		await expect(verifyToken(expZero)).rejects.toThrow("Token has expired");

		const missingExp = await signHs256(
			{ alg: "HS256" },
			{ sub: "alice", iss: process.env.AUTH_ISSUER, aud: "nogoo9-ui" },
			"super-secret-hmac-key",
		);
		await expect(verifyToken(missingExp)).rejects.toThrow(
			"missing required expiration (exp)",
		);

		const futureNbf = await signHs256(
			{ alg: "HS256" },
			{
				sub: "alice",
				exp: now + 600,
				nbf: now + 120,
				iss: process.env.AUTH_ISSUER,
				aud: "nogoo9-ui",
			},
			"super-secret-hmac-key",
		);
		await expect(verifyToken(futureNbf)).rejects.toThrow(
			"Token is not yet valid (nbf)",
		);

		const wrongIss = await signHs256(
			{ alg: "HS256" },
			{
				sub: "alice",
				exp: now + 600,
				iss: "https://evil.example.com",
				aud: "nogoo9-ui",
			},
			"super-secret-hmac-key",
		);
		await expect(verifyToken(wrongIss)).rejects.toThrow(
			"does not match expected issuer",
		);

		const validWithinSkew = await signHs256(
			{ alg: "HS256" },
			{
				sub: "alice",
				exp: now + 600,
				nbf: now + 10,
				iss: process.env.AUTH_ISSUER,
				aud: "nogoo9-ui",
			},
			"super-secret-hmac-key",
		);
		const verified = await verifyToken(validWithinSkew);
		expect(verified.sub).toBe("alice");
	});

	test("RFC 7662 introspection requires active === true and ignores active !== true via FakeOidc", async () => {
		oidc = await createFakeOidc();
		process.env.INTROSPECTION_ENDPOINT = oidc.introspectionUrl;

		const { accessToken } = await oidc.issueSession(
			{ sub: "alice" },
			{ opaque: true },
		);

		oidc.injectFault("introspect", {
			status: 200,
			body: { sub: "alice" },
			times: 1,
		});
		await expect(verifyToken(accessToken)).rejects.toThrow(
			"Token is not active",
		);

		oidc.injectFault("introspect", {
			status: 200,
			body: { active: "true", sub: "alice" },
			times: 1,
		});
		await expect(verifyToken(accessToken)).rejects.toThrow(
			"Token is not active",
		);

		const ok = await verifyToken(accessToken);
		expect(ok.sub).toBe("alice");
		expect(
			oidc.requests.filter((r) => r.pathname === "/introspect"),
		).toHaveLength(3);
	});

	test("JWKS rate-limits unknown kid refresh calls, handles transient 503 without lockout, coalesces concurrent fetches, and rejects enc/non-verify JWKs", async () => {
		oidc = await createFakeOidc({ alg: "RS256" });
		process.env.JWKS_URI = oidc.jwksUrl;

		const validTok = await oidc.signJwt({ sub: "alice" });
		expect((await verifyToken(validTok)).sub).toBe("alice");
		expect(oidc.requests.filter((r) => r.pathname === "/jwks")).toHaveLength(1);

		// First unknown kid triggers a force refresh; second immediately hits 10s cooldown
		const unknown1 = await oidc.signJwt(
			{ sub: "alice" },
			{ headerExtra: { kid: "unknown-1" } },
		);
		await expect(verifyToken(unknown1)).rejects.toThrow(
			"No key found in JWKS for kid: unknown-1",
		);
		expect(oidc.requests.filter((r) => r.pathname === "/jwks")).toHaveLength(2);

		const unknown2 = await oidc.signJwt(
			{ sub: "alice" },
			{ headerExtra: { kid: "unknown-2" } },
		);
		await expect(verifyToken(unknown2)).rejects.toThrow(
			"No key found in JWKS for kid: unknown-2",
		);
		expect(oidc.requests.filter((r) => r.pathname === "/jwks")).toHaveLength(2);

		// Reset cache and test transient 503 on force-refresh does NOT trigger cooldown lockout
		_resetJwksCacheForTesting();
		oidc.clearRequests();
		expect((await verifyToken(validTok)).sub).toBe("alice");
		const rotated = await oidc.rotateKey({ keepPrevious: true });
		const rotatedTok = await oidc.signJwt(
			{ sub: "alice" },
			{ kid: rotated.kid },
		);

		oidc.injectFault("jwks", { status: 503, body: "unavailable", times: 1 });
		await expect(verifyToken(rotatedTok)).rejects.toThrow(
			`No key found in JWKS for kid: ${rotated.kid}`,
		);

		// Immediately retry (should NOT be blocked by 10s cooldown since previous 503 failed!)
		// Concurrent calls for rotated kid should coalesce into a single /jwks fetch
		const [resA, resB] = await Promise.all([
			verifyToken(rotatedTok),
			verifyToken(rotatedTok),
		]);
		expect(resA.sub).toBe("alice");
		expect(resB.sub).toBe("alice");
		// 1 initial + 1 failed 503 + 1 coalesced retry = 3
		expect(oidc.requests.filter((r) => r.pathname === "/jwks")).toHaveLength(3);

		// Reject JWK with use: "enc" and key_ops: ["encrypt"]
		_resetJwksCacheForTesting();
		oidc.injectFault("jwks", {
			status: 200,
			body: {
				keys: [{ ...rotated.publicJwk, use: "enc" }],
			},
			times: 1,
		});
		await expect(verifyToken(rotatedTok)).rejects.toThrow(
			"Incompatible JWKS key for algorithm RS256",
		);

		_resetJwksCacheForTesting();
		oidc.injectFault("jwks", {
			status: 200,
			body: {
				keys: [{ ...rotated.publicJwk, use: "sig", key_ops: ["encrypt"] }],
			},
			times: 1,
		});
		await expect(verifyToken(rotatedTok)).rejects.toThrow(
			"Incompatible JWKS key for algorithm RS256",
		);
	});

	test("C8: checkResourceAllowed enforces path-boundary matching and rejects non-object payloads & non-string aud elements", async () => {
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com/nocr",
				configuredResource: "https://gw.example.com/nocr",
			}),
		).toBe(true);
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com/nocr/mcp",
				configuredResource: "https://gw.example.com/nocr",
			}),
		).toBe(true);
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com/nocr-evil",
				configuredResource: "https://gw.example.com/nocr",
			}),
		).toBe(false);
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com/other-app",
				configuredResource: "https://gw.example.com/nocr",
			}),
		).toBe(false);
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com@evil.com/nocr",
				configuredResource: "https://gw.example.com/nocr",
			}),
		).toBe(false);
		expect(
			checkResourceAllowed({
				requestedResource: "https://gw.example.com/mcp",
				configuredResource: "https://gw.example.com/",
			}),
		).toBe(true);
		expect(
			checkResourceAllowed({
				requestedResource: "resource///",
				configuredResource: "resource",
			}),
		).toBe(true);
		const longSlashResource = `a${"/".repeat(50_000)}b`;
		expect(
			checkResourceAllowed({
				requestedResource: `${longSlashResource}/`,
				configuredResource: longSlashResource,
			}),
		).toBe(true);

		process.env.JWT_SECRET = "super-secret-hmac-key";
		process.env.JWT_AUDIENCE = "https://gw.example.com/nocr";
		const future = Math.floor(Date.now() / 1000) + 300;
		const h = Buffer.from(JSON.stringify({ alg: "HS256" })).toString(
			"base64url",
		);

		// Non-object payload (null, array, primitive) -> clean Error, not TypeError
		for (const badPayload of [null, [1, 2], "hello"]) {
			const p = Buffer.from(JSON.stringify(badPayload)).toString("base64url");
			const key = await crypto.subtle.importKey(
				"raw",
				new TextEncoder().encode(process.env.JWT_SECRET),
				{ name: "HMAC", hash: { name: "SHA-256" } },
				false,
				["sign"],
			);
			const sig = await crypto.subtle.sign(
				"HMAC",
				key,
				new TextEncoder().encode(`${h}.${p}`),
			);
			const tok = `${h}.${p}.${Buffer.from(sig).toString("base64url")}`;
			await expect(verifyToken(tok)).rejects.toThrow("Invalid token payload");
		}

		// Non-string aud elements -> clean Error ("Invalid token audience")
		const badAudTok = signHs256Jwt(
			{ sub: "alice", aud: [123, null], exp: future },
			process.env.JWT_SECRET,
		);
		await expect(verifyToken(badAudTok)).rejects.toThrow(
			"Invalid token audience",
		);
		const numAudTok = signHs256Jwt(
			{ sub: "alice", aud: 42, exp: future },
			process.env.JWT_SECRET,
		);
		await expect(verifyToken(numAudTok)).rejects.toThrow(
			"Invalid token audience",
		);
	});

	test("C8: hasRequiredScope uses configured read/write scopes, base64urlDecode handles UTF-8 without Buffer, and empty env vars fall back cleanly", async () => {
		process.env.AUTH_REQUIRED_READ_SCOPE = "mcp:read";
		process.env.AUTH_REQUIRED_WRITE_SCOPE = "mcp:write";
		expect(hasRequiredScope({ scope: "mcp:write" }, "mcp:read")).toBe(true);
		expect(hasRequiredScope({ scope: "mcp:read" }, "mcp:write")).toBe(false);

		// UTF-8 multi-byte base64urlDecode without Buffer
		const origBuffer = globalThis.Buffer;
		const encodedUtf8 = origBuffer
			.from("héllo-🚀-世界", "utf8")
			.toString("base64url");
		try {
			(globalThis as any).Buffer = undefined;
			expect(base64urlDecode(encodedUtf8)).toBe("héllo-🚀-世界");
		} finally {
			globalThis.Buffer = origBuffer;
		}

		// Empty string on fallback env vars does not block fallback
		const { config } = await import("~/config/index.js");
		process.env.PROXY_SESSION_SECRET = "";
		process.env.JWT_SECRET = "fallback-jwt-secret";
		expect(config.auth.sessionSecret).toBe("fallback-jwt-secret");

		process.env.JWT_AUDIENCE = "";
		process.env.OAUTH_CLIENT_ID = "fallback-client-id";
		expect(config.auth.audience).toBe("fallback-client-id");

		// Invalid/negative MAX_WORKSPACES_PER_USER and numeric server/k8s/cors env vars fall back cleanly (never NaN)
		const savedEnv = {
			MAX_WORKSPACES_PER_USER: process.env.MAX_WORKSPACES_PER_USER,
			PORT: process.env.PORT,
			PROXY_KEEP_ALIVE: process.env.PROXY_KEEP_ALIVE,
			DEFAULT_WORKSPACE_PORT: process.env.DEFAULT_WORKSPACE_PORT,
			CORS_MAX_AGE: process.env.CORS_MAX_AGE,
		};
		try {
			process.env.MAX_WORKSPACES_PER_USER = "not-a-number";
			expect(config.auth.maxWorkspacesPerUser).toBe(0);
			expect(Number.isNaN(config.auth.maxWorkspacesPerUser)).toBe(false);

			process.env.MAX_WORKSPACES_PER_USER = "-3";
			expect(config.auth.maxWorkspacesPerUser).toBe(0);

			process.env.MAX_WORKSPACES_PER_USER = "5";
			expect(config.auth.maxWorkspacesPerUser).toBe(5);

			process.env.PORT = "";
			expect(config.server.port).toBe(3000);
			process.env.PORT = "99999";
			expect(config.server.port).toBe(3000);

			process.env.PROXY_KEEP_ALIVE = "";
			expect(config.server.proxyKeepAlive).toBe(true);
			process.env.PROXY_KEEP_ALIVE = "false";
			expect(config.server.proxyKeepAlive).toBe(false);

			process.env.DEFAULT_WORKSPACE_PORT = "bad";
			expect(config.k8s.defaultWorkspacePort).toBeUndefined();
			process.env.CORS_MAX_AGE = "-1";
			expect(config.cors.maxAge).toBeUndefined();
		} finally {
			for (const [k, v] of Object.entries(savedEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	});

	test("extractAdminRole splits whitespace/comma strings and isAdminUser/verifyAccessOrThrow propagate InvalidUserIdentityError", () => {
		expect(
			extractAdminRole({ roles: "viewer, admin user" }, "$.roles", "admin"),
		).toBe(true);
		expect(
			extractAdminRole({ custom_roles: "admin" }, "$.custom_roles", "admin"),
		).toBe(true);

		process.env.AUTH_ADMIN_USERS = "admin-1";
		const badPayload = {
			sub: "bad@email.com",
			scope: "nogoo9:admin",
			realm_access: { roles: ["admin"] },
		};
		expect(() => verifyAccessOrThrow(badPayload, "admin")).toThrow(
			InvalidUserIdentityError,
		);
		expect(() => isAdminUser(badPayload)).toThrow(InvalidUserIdentityError);
	});
});
