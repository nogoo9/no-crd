import { describe, expect, test } from "bun:test";
import * as k8s from "@kubernetes/client-node";
import { InvalidUserIdentityError } from "~/auth/index.js";
import {
	errorResult,
	getK8sError,
	isForbidden,
	isNotFound,
} from "~/k8s/index.js";
import { createFakeK8s, FakeK8sApiError } from "~/test-utils/index.js";

describe("K8s Errors Module", () => {
	const fake = createFakeK8s({ serverUrl: "https://my-k8s-cluster:6443" });

	describe("getK8sError", () => {
		test("extracts statusCode and body from @kubernetes/client-node v1.4 ApiException", () => {
			const apiErr = new k8s.ApiException(
				404,
				"Not Found",
				{ kind: "Status", status: "Failure", message: 'pods "x" not found' },
				{ authorization: "Bearer super-secret-token" },
			);
			expect(getK8sError(apiErr)).toEqual({
				statusCode: 404,
				body: {
					kind: "Status",
					status: "Failure",
					message: 'pods "x" not found',
				},
			});
		});

		test("extracts statusCode and body from FakeK8sApiError and legacy response errors", () => {
			const fakeErr = new FakeK8sApiError(
				409,
				"already exists",
				"AlreadyExists",
			);
			expect(getK8sError(fakeErr).statusCode).toBe(409);

			expect(
				getK8sError({
					response: { statusCode: 403, body: { reason: "Forbidden" } },
				}),
			).toEqual({
				statusCode: 403,
				body: { reason: "Forbidden" },
			});

			expect(
				getK8sError({ response: { status: 401, body: "Unauthorized" } }),
			).toEqual({
				statusCode: 401,
				body: "Unauthorized",
			});
		});

		test("returns empty object for InvalidUserIdentityError, non-HTTP codes, and plain Errors", () => {
			expect(getK8sError(new InvalidUserIdentityError("bad sub"))).toEqual({});
			expect(getK8sError(new Error("boom"))).toEqual({});
			expect(
				getK8sError(Object.assign(new Error("errno"), { code: 1 })),
			).toEqual({});
			expect(getK8sError("string error")).toEqual({});
			expect(getK8sError(null)).toEqual({});
		});
	});

	describe("errorResult", () => {
		test("formats standard Error and unknown primitives", () => {
			expect(errorResult(fake.kc, new Error("something went wrong"))).toEqual({
				content: [{ type: "text", text: "Error: something went wrong" }],
				isError: true,
				code: 500,
				message: "something went wrong",
			});

			expect(errorResult(fake.kc, "unknown fatal error")).toEqual({
				content: [{ type: "text", text: "Error: unknown fatal error" }],
				isError: true,
				code: 500,
				message: "unknown fatal error",
			});
		});

		test("formats legacy Kubernetes HTTP error", () => {
			const err = {
				response: { statusCode: 404, body: { message: "Not Found" } },
			};
			expect(errorResult(fake.kc, err)).toEqual({
				content: [
					{ type: "text", text: 'Error: HTTP 404: {"message":"Not Found"}' },
				],
				isError: true,
				code: 404,
				message: 'HTTP 404: {"message":"Not Found"}',
			});
		});

		test("formats v1.4 ApiException cleanly without leaking Headers or undefined body", () => {
			const withBody = new k8s.ApiException(
				403,
				"Forbidden",
				{ kind: "Status", message: "pods is forbidden" },
				{ authorization: "Bearer top-secret-jwt" },
			);
			const resWithBody = errorResult(fake.kc, withBody);
			expect(resWithBody.code).toBe(403);
			expect(resWithBody.message).toBe(
				'HTTP 403: {"kind":"Status","message":"pods is forbidden"}',
			);
			expect(resWithBody.message).not.toContain("Headers:");
			expect(resWithBody.message).not.toContain("top-secret-jwt");

			const withoutBody = new k8s.ApiException(
				401,
				"Unauthorized",
				undefined as unknown as string,
				{ authorization: "Bearer another-secret" },
			);
			const resWithoutBody = errorResult(fake.kc, withoutBody);
			expect(resWithoutBody.code).toBe(401);
			expect(resWithoutBody.message).toBe("HTTP 401: Unauthorized");
			expect(resWithoutBody.message).not.toContain("undefined");
			expect(resWithoutBody.message).not.toContain("Headers:");
			expect(resWithoutBody.message).not.toContain("another-secret");

			const emptyMessageNoBody = new k8s.ApiException(
				403,
				"",
				undefined as unknown as string,
				{ cookie: "secret=1" },
			);
			const resFallbackStatus = errorResult(fake.kc, emptyMessageNoBody);
			expect(resFallbackStatus.code).toBe(403);
			expect(resFallbackStatus.message).toBe("HTTP 403: Forbidden");
			expect(resFallbackStatus.message).not.toContain("Headers:");
		});

		test("detects network/connectivity errors across err.code, err.cause, AggregateError, and message", () => {
			const expectedMsg =
				"Cannot reach Kubernetes API server at https://my-k8s-cluster:6443. Is your cluster running? Run: kubectl cluster-info";

			const byMsg = new Error("connect ECONNREFUSED 127.0.0.1:6443");
			expect(errorResult(fake.kc, byMsg)).toEqual({
				content: [{ type: "text", text: `Error: ${expectedMsg}` }],
				isError: true,
				code: 503,
				message: expectedMsg,
			});

			for (const netCode of [
				"ECONNREFUSED",
				"ENOTFOUND",
				"ETIMEDOUT",
				"ECONNRESET",
				"ConnectionRefused",
			]) {
				const byCode = Object.assign(new Error("Unable to connect"), {
					code: netCode,
				});
				const res = errorResult(fake.kc, byCode);
				expect(res.code).toBe(503);
				expect(res.message).toBe(expectedMsg);
			}

			const fetchCauseErr = new TypeError("fetch failed", {
				cause: Object.assign(new Error("connect ECONNREFUSED"), {
					code: "ECONNREFUSED",
				}),
			});
			const resCause = errorResult(fake.kc, fetchCauseErr);
			expect(resCause.code).toBe(503);
			expect(resCause.message).toBe(expectedMsg);

			const aggErr = new AggregateError(
				[Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })],
				"All connection attempts failed",
			);
			const resAgg = errorResult(fake.kc, aggErr);
			expect(resAgg.code).toBe(503);
			expect(resAgg.message).toBe(expectedMsg);
		});

		test("includes structuredContent when provided", () => {
			const res = errorResult(fake.kc, new Error("boom"), { pods: [] });
			expect(res.structuredContent).toEqual({ pods: [] });
		});
	});

	describe("isNotFound & isForbidden", () => {
		test("correctly identifies 404 and 403 errors across v1.4 ApiException, FakeK8sApiError, and response shapes", () => {
			expect(isNotFound(new FakeK8sApiError(404, "missing"))).toBe(true);
			expect(
				isNotFound(new k8s.ApiException(404, "Not Found", undefined, {})),
			).toBe(true);
			expect(isNotFound({ response: { statusCode: 404 } })).toBe(true);
			expect(isNotFound(new FakeK8sApiError(403, "denied"))).toBe(false);
			expect(isNotFound(new Error("not found"))).toBe(false);

			expect(isForbidden(new FakeK8sApiError(403, "denied"))).toBe(true);
			expect(
				isForbidden(new k8s.ApiException(403, "Forbidden", undefined, {})),
			).toBe(true);
			expect(isForbidden({ response: { status: 403 } })).toBe(true);
			expect(isForbidden(new FakeK8sApiError(404, "missing"))).toBe(false);
			expect(isForbidden(new Error("forbidden"))).toBe(false);
		});
	});
});
