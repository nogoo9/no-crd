import { describe, expect, test } from "bun:test";
import * as k8s from "@kubernetes/client-node";
import { createFakeK8s } from "~/test-utils/index.js";
import { getAccessibleNamespaces, resolveNamespace } from "./config.js";

describe("resolveNamespace", () => {
	test("namespaced mode always returns default namespace", () => {
		expect(resolveNamespace("user-ns", "namespaced", "default")).toBe(
			"default",
		);
		expect(resolveNamespace(undefined, "namespaced", "default")).toBe(
			"default",
		);
	});

	test("cluster mode returns requested namespace if provided, else default namespace", () => {
		expect(resolveNamespace("user-ns", "cluster", "default")).toBe("user-ns");
		expect(resolveNamespace(undefined, "cluster", "default")).toBe("default");
	});
});

describe("getAccessibleNamespaces", () => {
	test("namespaced mode immediately returns default namespace without API calls", async () => {
		const fake = createFakeK8s({ namespaces: ["default", "other"] });

		const result = await getAccessibleNamespaces(
			fake.coreApi,
			"namespaced",
			"default",
		);
		expect(result).toEqual(["default"]);
		expect(fake.operations).toHaveLength(0);
	});

	test("cluster mode lists namespaces and excludes namespaces where pod listing fails with 403, 401, or 500", async () => {
		const fake = createFakeK8s({
			namespaces: [
				"ns-allow",
				"ns-deny-403",
				"ns-deny-401",
				"ns-err-500",
				{ metadata: { name: "" } },
			],
		});
		fake.injectFault("listNamespacedPod", {
			namespace: "ns-deny-403",
			statusCode: 403,
			message: "Forbidden",
		});
		fake.injectFault("listNamespacedPod", {
			namespace: "ns-deny-401",
			error: new k8s.ApiException(401, "Unauthorized", undefined, {}),
		});
		fake.injectFault("listNamespacedPod", {
			namespace: "ns-err-500",
			statusCode: 500,
			message: "Internal Server Error",
		});

		const result = await getAccessibleNamespaces(
			fake.coreApi,
			"cluster",
			"default",
		);
		expect(result).toEqual(["ns-allow"]);
		expect(
			fake.operations
				.filter((op) => op.op === "listNamespacedPod")
				.map((op) => (op.args as { namespace: string }).namespace),
		).toEqual(["ns-allow", "ns-deny-403", "ns-deny-401", "ns-err-500"]);
	});

	test("cluster mode falls back to default namespace if listNamespace returns 403 Forbidden (FakeK8sApiError or v1.4 ApiException)", async () => {
		const fake = createFakeK8s();
		fake.injectFault("listNamespace", {
			statusCode: 403,
			message: "Forbidden",
			times: 1,
		});

		expect(
			await getAccessibleNamespaces(fake.coreApi, "cluster", "default"),
		).toEqual(["default"]);

		fake.injectFault("listNamespace", {
			error: new k8s.ApiException(403, "Forbidden", undefined, {}),
			times: 1,
		});
		expect(
			await getAccessibleNamespaces(fake.coreApi, "cluster", "nogoo9"),
		).toEqual(["nogoo9"]);
	});

	test("cluster mode throws non-403 listNamespace errors", async () => {
		const fake = createFakeK8s();
		fake.injectFault("listNamespace", {
			statusCode: 500,
			message: "Internal Server Error",
			times: 1,
		});

		await expect(
			getAccessibleNamespaces(fake.coreApi, "cluster", "default"),
		).rejects.toThrow("Internal Server Error");
	});
});
