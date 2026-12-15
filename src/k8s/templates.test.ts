import { describe, expect, test } from "bun:test";
import * as k8s from "@kubernetes/client-node";
import { createFakeK8s } from "~/test-utils/index.js";
import { isNotFound } from "./errors.js";
import {
	listTemplateMaps,
	parseTemplateRef,
	readTemplateMap,
	TEMPLATE_LABEL_KEY,
} from "./templates.js";

describe("parseTemplateRef", () => {
	test("parses full reference with namespace and name", () => {
		expect(
			parseTemplateRef("pod-template://custom-ns/gpu-node", "default-ns"),
		).toEqual({
			ns: "custom-ns",
			name: "gpu-node",
		});
		expect(parseTemplateRef("custom-ns/gpu-node", "default-ns")).toEqual({
			ns: "custom-ns",
			name: "gpu-node",
		});
	});

	test("parses bare reference using default namespace", () => {
		expect(parseTemplateRef("pod-template://cpu-only", "default-ns")).toEqual({
			ns: "default-ns",
			name: "cpu-only",
		});
		expect(parseTemplateRef("cpu-only", "default-ns")).toEqual({
			ns: "default-ns",
			name: "cpu-only",
		});
	});

	test("rejects empty namespace, empty name, empty prefix, and extra slashes", () => {
		expect(() => parseTemplateRef("/foo", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("ns/", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("pod-template://", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("pod-template://ns/", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("pod-template:///foo", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("ns/a/b", "default-ns")).toThrow(
			/Invalid template reference/,
		);
		expect(() => parseTemplateRef("   ", "default-ns")).toThrow(
			/Invalid template reference/,
		);
	});
});

describe("listTemplateMaps", () => {
	test("lists only ConfigMaps labeled nogoo9/pod-template=true in target namespace", async () => {
		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: {
						name: "t1",
						namespace: "test-ns",
						labels: { [TEMPLATE_LABEL_KEY]: "true" },
					},
					data: { spec: "{}" },
				},
				{
					metadata: {
						name: "t2",
						namespace: "test-ns",
						labels: { [TEMPLATE_LABEL_KEY]: "true" },
					},
					data: { spec: "{}" },
				},
				{
					metadata: {
						name: "kube-root-ca.crt",
						namespace: "test-ns",
					},
					data: { "ca.crt": "cert" },
				},
				{
					metadata: {
						name: "other-ns-template",
						namespace: "other-ns",
						labels: { [TEMPLATE_LABEL_KEY]: "true" },
					},
					data: { spec: "{}" },
				},
			],
		});

		const result = await listTemplateMaps(fake.coreApi, "test-ns");
		expect(result.map((cm) => cm.metadata?.name)).toEqual(["t1", "t2"]);
	});
});

describe("readTemplateMap", () => {
	test("reads template ConfigMap labeled nogoo9/pod-template=true", async () => {
		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: {
						name: "t1",
						namespace: "test-ns",
						labels: { [TEMPLATE_LABEL_KEY]: "true" },
					},
					data: { spec: '{"containers":[]}' },
				},
			],
		});

		const result = await readTemplateMap(fake.coreApi, "test-ns", "t1");
		expect(result.metadata?.name).toBe("t1");
		expect(result.data?.spec).toBe('{"containers":[]}');
	});

	test("rejects arbitrary ConfigMaps missing nogoo9/pod-template=true label", async () => {
		const fake = createFakeK8s({
			configMaps: [
				{
					metadata: { name: "kube-root-ca.crt", namespace: "test-ns" },
					data: { "ca.crt": "secret-or-ca" },
				},
				{
					metadata: {
						name: "disabled-tmpl",
						namespace: "test-ns",
						labels: { [TEMPLATE_LABEL_KEY]: "false" },
					},
					data: { spec: "{}" },
				},
			],
		});

		await expect(
			readTemplateMap(fake.coreApi, "test-ns", "kube-root-ca.crt"),
		).rejects.toThrow(/not a pod template/);

		await expect(
			readTemplateMap(fake.coreApi, "test-ns", "disabled-tmpl"),
		).rejects.toThrow(/not a pod template/);
	});

	test("propagates 404 NotFound from FakeK8s and v1.4 ApiException", async () => {
		const fake = createFakeK8s();

		let caught: unknown;
		try {
			await readTemplateMap(fake.coreApi, "test-ns", "missing");
		} catch (err) {
			caught = err;
		}
		expect(isNotFound(caught)).toBe(true);

		fake.injectFault("readNamespacedConfigMap", {
			error: new k8s.ApiException(404, "Not Found", undefined, {}),
			times: 1,
		});
		await expect(
			readTemplateMap(fake.coreApi, "test-ns", "missing"),
		).rejects.toThrow("HTTP-Code: 404");
	});
});
