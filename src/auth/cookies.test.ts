import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { config } from "~/config/index.js";
import { parseTrustProxy } from "~/config/server.js";
import {
	appendSetCookie,
	computeRefreshCookieTtl,
	computeTokenCookieTtl,
	formatClearCookie,
	formatCookie,
	resolveCookieSecure,
} from "./cookies.js";

describe("auth cookie TTL clamping (Issue #33) and formatting", () => {
	const envKeys = [
		"PROXY_TOKEN_COOKIE_TTL",
		"PROXY_REFRESH_COOKIE_TTL",
		"PROXY_SESSION_TTL",
		"AUTH_COOKIE_SECURE",
		"TRUST_PROXY",
	];
	let savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		savedEnv = {};
		for (const k of envKeys) {
			savedEnv[k] = process.env[k];
			delete process.env[k];
		}
	});

	afterEach(() => {
		for (const k of envKeys) {
			if (savedEnv[k] !== undefined) {
				process.env[k] = savedEnv[k];
			} else {
				delete process.env[k];
			}
		}
	});

	describe("computeTokenCookieTtl", () => {
		test("clamps positive JWT exp remaining seconds by configured PROXY_TOKEN_COOKIE_TTL via min()", () => {
			process.env.PROXY_TOKEN_COOKIE_TTL = "120";
			const now = Math.floor(Date.now() / 1000);
			// Remaining ~30s < 120s cap -> ~30s
			const shortTtl = computeTokenCookieTtl({ exp: now + 30 });
			expect(shortTtl).toBeGreaterThanOrEqual(28);
			expect(shortTtl).toBeLessThanOrEqual(30);

			// Remaining ~600s > 120s cap -> 120s
			expect(computeTokenCookieTtl({ exp: now + 600 })).toBe(120);
		});

		test("returns 0 when exp is now or already expired (including exp === 0)", () => {
			process.env.PROXY_TOKEN_COOKIE_TTL = "120";
			const now = Math.floor(Date.now() / 1000);
			expect(computeTokenCookieTtl({ exp: now })).toBe(0);
			expect(computeTokenCookieTtl({ exp: now - 50 })).toBe(0);
			expect(computeTokenCookieTtl({ exp: 0 })).toBe(0);
		});

		test("falls back to configured PROXY_TOKEN_COOKIE_TTL when exp is missing or non-finite", () => {
			process.env.PROXY_TOKEN_COOKIE_TTL = "300";
			expect(computeTokenCookieTtl({})).toBe(300);
			expect(computeTokenCookieTtl({ exp: "123" })).toBe(300);
			expect(computeTokenCookieTtl({ exp: Number.NaN })).toBe(300);
		});
	});

	describe("computeRefreshCookieTtl", () => {
		test("clamps positive refresh_expires_in by PROXY_REFRESH_COOKIE_TTL via min()", () => {
			process.env.PROXY_REFRESH_COOKIE_TTL = "3600";
			expect(computeRefreshCookieTtl(1200)).toBe(1200);
			expect(computeRefreshCookieTtl(7200)).toBe(3600);
		});

		test("falls back to configured PROXY_REFRESH_COOKIE_TTL on undefined, 0 (offline_access), negative, or NaN", () => {
			process.env.PROXY_REFRESH_COOKIE_TTL = "3600";
			expect(computeRefreshCookieTtl(undefined)).toBe(3600);
			expect(computeRefreshCookieTtl(0)).toBe(3600);
			expect(computeRefreshCookieTtl(-10)).toBe(3600);
			expect(computeRefreshCookieTtl(Number.NaN)).toBe(3600);
		});
	});

	describe("config validation for TTLs, AUTH_COOKIE_SECURE, and TRUST_PROXY", () => {
		test("falls back to defaults on NaN or <= 0 numeric TTLs", () => {
			process.env.PROXY_SESSION_TTL = "not-a-number";
			process.env.PROXY_TOKEN_COOKIE_TTL = "0";
			process.env.PROXY_REFRESH_COOKIE_TTL = "-5";
			expect(config.auth.sessionTtlSeconds).toBe(1800);
			expect(config.auth.tokenCookieTtlSeconds).toBe(86400);
			expect(config.auth.refreshCookieTtlSeconds).toBe(604800);
		});

		test("throws on invalid AUTH_COOKIE_SECURE value", () => {
			process.env.AUTH_COOKIE_SECURE = "sometimes";
			expect(() => config.auth.cookieSecure).toThrow(
				"Invalid AUTH_COOKIE_SECURE",
			);
		});

		test("parses TRUST_PROXY values accurately", () => {
			expect(parseTrustProxy(undefined)).toBe(false);
			expect(parseTrustProxy("false")).toBe(false);
			expect(parseTrustProxy("true")).toBe(true);
			expect(parseTrustProxy("1")).toBe(1);
			expect(parseTrustProxy("loopback")).toBe("loopback");
			expect(parseTrustProxy("10.0.0.0/8, 172.16.0.0/12")).toEqual([
				"10.0.0.0/8",
				"172.16.0.0/12",
			]);
			process.env.TRUST_PROXY = "loopback";
			expect(config.server.trustProxy).toBe("loopback");
		});
	});

	describe("resolveCookieSecure", () => {
		test("respects explicit true and false modes", () => {
			process.env.AUTH_COOKIE_SECURE = "true";
			expect(resolveCookieSecure({ protocol: "http" })).toBe(true);

			process.env.AUTH_COOKIE_SECURE = "false";
			expect(resolveCookieSecure({ protocol: "https" })).toBe(false);
		});

		test("in auto mode trusts x-forwarded-proto only when Fastify instance trustProxy is active", () => {
			process.env.AUTH_COOKIE_SECURE = "auto";
			expect(
				resolveCookieSecure({
					protocol: "https",
					headers: {},
					server: { initialConfig: { trustProxy: false } },
				}),
			).toBe(true);

			// Untrusted x-forwarded-proto is ignored
			expect(
				resolveCookieSecure({
					protocol: "http",
					headers: { "x-forwarded-proto": "https" },
					server: { initialConfig: { trustProxy: false } },
				}),
			).toBe(false);

			// Trusted multi-hop x-forwarded-proto resolves first value
			expect(
				resolveCookieSecure({
					protocol: "http",
					headers: { "x-forwarded-proto": "https, http" },
					server: { initialConfig: { trustProxy: true } },
				}),
			).toBe(true);
		});
	});

	describe("formatCookie, formatClearCookie, and appendSetCookie", () => {
		test("formats and clears cookies with matching Secure and Path attributes", () => {
			expect(
				formatCookie(
					"nocr_sess",
					"abc",
					{ path: "/", maxAge: 1800, httpOnly: true, sameSite: "Lax" },
					true,
				),
			).toBe(
				"nocr_sess=abc; Path=/; SameSite=Lax; HttpOnly; Max-Age=1800; Secure",
			);

			expect(formatClearCookie("nocr_token", "/nocr/route/ws1/", false)).toBe(
				"nocr_token=; Path=/nocr/route/ws1/; SameSite=Lax; HttpOnly; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
			);
		});

		test("appendSetCookie preserves distinct gateway and upstream cookies without overwriting", () => {
			let headerVal: unknown;
			const mockReply = {
				getHeader: () => headerVal,
				header: (_k: string, v: string | string[]) => {
					headerVal = v;
				},
			};

			appendSetCookie(mockReply, "upstream_sid=u1; Path=/; HttpOnly");
			appendSetCookie(mockReply, [
				"nocr_sess=s1; Path=/; HttpOnly",
				"nocr_refresh=r1; Path=/; HttpOnly",
			]);
			// Updating nocr_sess replaces prior nocr_sess at same path while keeping upstream_sid and nocr_refresh
			appendSetCookie(mockReply, "nocr_sess=s2; Path=/; HttpOnly");

			expect(Array.isArray(headerVal)).toBe(true);
			const list = headerVal as string[];
			expect(list).toHaveLength(3);
			expect(list).toContain("upstream_sid=u1; Path=/; HttpOnly");
			expect(list).toContain("nocr_refresh=r1; Path=/; HttpOnly");
			expect(list).toContain("nocr_sess=s2; Path=/; HttpOnly");
		});
	});
});
