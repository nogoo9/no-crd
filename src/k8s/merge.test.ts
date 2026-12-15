import { describe, expect, test } from "bun:test";
import { mergeContainersByName, mergeTopLevel } from "./merge.js";

describe("mergeContainersByName", () => {
	test("no override returns base unchanged", () => {
		const base = [{ name: "app", image: "nginx" }];
		expect(mergeContainersByName(base, [])).toEqual(base);
	});

	test("override merges fields and keeps rest of base", () => {
		const base = [
			{
				name: "app",
				image: "nginx:1",
				command: ["run"],
				env: [{ name: "PORT", value: "80" }],
			},
		];
		const overrides = [{ name: "app", image: "nginx:2" }];
		const result = mergeContainersByName(base, overrides);
		expect(result[0].image).toBe("nginx:2");
		expect(result[0].command).toEqual(["run"]);
		expect(result[0].env).toEqual([{ name: "PORT", value: "80" }]);
	});

	test("env vars are merged by name; override wins", () => {
		const base = [
			{
				name: "app",
				image: "nginx",
				env: [
					{ name: "A", value: "1" },
					{ name: "B", value: "2" },
				],
			},
		];
		const overrides = [
			{
				name: "app",
				env: [
					{ name: "B", value: "99" },
					{ name: "C", value: "3" },
				],
			},
		];
		const result = mergeContainersByName(base, overrides);
		expect(result[0].env).toEqual([
			{ name: "A", value: "1" },
			{ name: "B", value: "99" },
			{ name: "C", value: "3" },
		]);
	});

	test("container not in overrides is untouched", () => {
		const base = [
			{ name: "a", image: "a" },
			{ name: "b", image: "b" },
		];
		const result = mergeContainersByName(base, [{ name: "a", image: "A" }]);
		expect(result[1].image).toBe("b");
	});

	test("deep-merges volumeMounts, envFrom, and resources sub-keys without clobbering base entries", () => {
		const base = [
			{
				name: "app",
				image: "node:20",
				volumeMounts: [
					{ name: "data", mountPath: "/data", readOnly: false },
					{ name: "config", mountPath: "/etc/app", readOnly: true },
				],
				envFrom: [
					{ configMapRef: { name: "base-cm" } },
					{ secretRef: { name: "base-secret" } },
				],
				resources: {
					requests: { cpu: "100m", memory: "256Mi" },
					limits: { cpu: "500m", memory: "512Mi" },
				},
			},
		];
		const overrides = [
			{
				name: "app",
				volumeMounts: [
					{ name: "data", mountPath: "/data", readOnly: true },
					{ name: "cache", mountPath: "/cache" },
				],
				envFrom: [{ configMapRef: { name: "extra-cm" } }],
				resources: {
					requests: { memory: "1Gi" },
					limits: { cpu: "2" },
				},
			},
		];

		const result = mergeContainersByName(base, overrides);
		expect(result[0].volumeMounts).toEqual([
			{ name: "data", mountPath: "/data", readOnly: true },
			{ name: "config", mountPath: "/etc/app", readOnly: true },
			{ name: "cache", mountPath: "/cache" },
		]);
		expect(result[0].envFrom).toEqual([
			{ configMapRef: { name: "base-cm" } },
			{ secretRef: { name: "base-secret" } },
			{ configMapRef: { name: "extra-cm" } },
		]);
		expect(result[0].resources).toEqual({
			requests: { cpu: "100m", memory: "1Gi" },
			limits: { cpu: "2", memory: "512Mi" },
		});
	});

	test("appends unmatched override containers and strips prototype-pollution keys", () => {
		const pollutedOverride = JSON.parse(
			'[{"name":"app","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"},{"name":"sidecar","image":"busybox","__proto__":{"x":1}}]',
		);
		const result = mergeContainersByName(
			[{ name: "app", image: "nginx" }],
			pollutedOverride,
		);
		expect(result).toHaveLength(2);
		expect(result[1]).toEqual({ name: "sidecar", image: "busybox" });
		expect(Object.hasOwn(result[0], "__proto__")).toBe(false);
		expect(Object.hasOwn(result[0], "constructor")).toBe(false);
		expect(Object.hasOwn(result[0], "prototype")).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});

describe("mergeTopLevel", () => {
	test("labels and annotations are deep-merged", () => {
		const base = {
			labels: { x: "1", y: "base-y" },
			annotations: { a: "1" },
			restartPolicy: "Always",
		};
		const overrides = {
			labels: { y: "override-y", z: "3" },
			annotations: { b: "2" },
			restartPolicy: "Never",
		};
		const result = mergeTopLevel(base, overrides);
		expect(result.labels).toEqual({ x: "1", y: "override-y", z: "3" });
		expect(result.annotations).toEqual({ a: "1", b: "2" });
		expect(result.restartPolicy).toBe("Never");
	});

	test("handles missing labels/annotations gracefully", () => {
		const base = { restartPolicy: "Always" };
		const overrides = { labels: { k: "v" } };
		const result = mergeTopLevel(base, overrides);
		expect(result.labels).toEqual({ k: "v" });
		expect(result.annotations).toEqual({});
	});

	test("strips __proto__, constructor, and prototype keys in mergeTopLevel", () => {
		const malicious = JSON.parse(
			'{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","labels":{"__proto__":"bad","ok":"1"},"annotations":{"constructor":"bad","note":"hi"}}',
		);
		const result = mergeTopLevel({}, malicious);
		expect(Object.hasOwn(result, "__proto__")).toBe(false);
		expect(Object.hasOwn(result, "constructor")).toBe(false);
		expect(Object.hasOwn(result, "prototype")).toBe(false);
		expect(Object.hasOwn(result.labels ?? {}, "__proto__")).toBe(false);
		expect(Object.hasOwn(result.annotations ?? {}, "constructor")).toBe(false);
		expect(result.labels).toEqual({ ok: "1" });
		expect(result.annotations).toEqual({ note: "hi" });
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});
});
