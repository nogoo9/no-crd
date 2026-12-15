import { describe, expect, test } from "bun:test";
import { ANNOTATION_KEYS } from "~/config/index.js";
import { applySpawnerAnnotations } from "./annotations.js";
import type { PodCreateArgs } from "./schemas.js";

describe("applySpawnerAnnotations - init container volume mounts", () => {
	const baseSpec: PodCreateArgs = {
		containers: [
			{
				name: "main",
				image: "node:20",
				volumeMounts: [
					{
						name: "shared-vol",
						mountPath: "/data",
					},
				],
			},
		],
		initContainers: [],
	};

	test("auto-applies main container volume mounts by default (no annotation)", () => {
		const annotations = {
			[ANNOTATION_KEYS.INIT_IMAGE]: "alpine",
			[ANNOTATION_KEYS.INIT_COMMAND]: "echo init",
		};

		const result = applySpawnerAnnotations(baseSpec, annotations);

		expect(result.initContainers).toBeDefined();
		expect(result.initContainers!.length).toBe(1);
		expect(result.initContainers![0].name).toBe("spawner-init");
		expect(result.initContainers![0].volumeMounts).toEqual([
			{
				name: "shared-vol",
				mountPath: "/data",
			},
		]);
	});

	test("auto-applies main container volume mounts when sharing flag is explicitly true", () => {
		const annotations = {
			[ANNOTATION_KEYS.INIT_IMAGE]: "alpine",
			[ANNOTATION_KEYS.INIT_COMMAND]: "echo init",
			[ANNOTATION_KEYS.INIT_SHARE_VOLUMES]: "true",
		};

		const result = applySpawnerAnnotations(baseSpec, annotations);

		expect(result.initContainers).toBeDefined();
		expect(result.initContainers!.length).toBe(1);
		expect(result.initContainers![0].volumeMounts).toEqual([
			{
				name: "shared-vol",
				mountPath: "/data",
			},
		]);
	});

	test("does NOT apply main container volume mounts when sharing flag is false", () => {
		const annotations = {
			[ANNOTATION_KEYS.INIT_IMAGE]: "alpine",
			[ANNOTATION_KEYS.INIT_COMMAND]: "echo init",
			[ANNOTATION_KEYS.INIT_SHARE_VOLUMES]: "false",
		};

		const result = applySpawnerAnnotations(baseSpec, annotations);

		expect(result.initContainers).toBeDefined();
		expect(result.initContainers!.length).toBe(1);
		expect(result.initContainers![0].volumeMounts).toBeUndefined();
	});

	test("validateRequiredContext ignores trailing/empty comma entries", () => {
		expect(() =>
			applySpawnerAnnotations(
				baseSpec,
				{ [ANNOTATION_KEYS.REQUIRED_CONTEXT]: "FOO, , BAR, " },
				{ FOO: "1", BAR: "2" },
			),
		).not.toThrow();

		expect(() =>
			applySpawnerAnnotations(
				baseSpec,
				{ [ANNOTATION_KEYS.REQUIRED_CONTEXT]: "FOO, MISSING" },
				{ FOO: "1" },
			),
		).toThrow("Missing required context variables: MISSING");
	});

	test("deep-clones spec without mutating caller objects and avoids duplicate env/init/sidecar", () => {
		const specWithExisting: PodCreateArgs = {
			containers: [
				{
					name: "main",
					image: "node:20",
					env: [
						{ name: "USER_ID", value: "old" },
						{ name: "KEEP", value: "yes" },
					],
					volumeMounts: [{ name: "shared-vol", mountPath: "/data" }],
				},
				{ name: "spawner-sidecar", image: "busybox" },
			],
			initContainers: [{ name: "spawner-init", image: "alpine" }],
			terminationGracePeriodSeconds: 120,
		};

		const result = applySpawnerAnnotations(
			specWithExisting,
			{
				[ANNOTATION_KEYS.INIT_IMAGE]: "alpine:new",
				[ANNOTATION_KEYS.INIT_COMMAND]: "echo init",
				[ANNOTATION_KEYS.PRE_STOP_COMMAND]: "echo bye",
				[ANNOTATION_KEYS.PRE_STOP_SIDECAR_IMAGE]: "alpine",
			},
			{ USER_ID: "new" },
		);

		// No duplicate spawner-init or spawner-sidecar
		expect(result.initContainers).toHaveLength(1);
		expect(result.containers).toHaveLength(2);
		// Matching env name overridden instead of duplicated
		expect(result.containers[0].env).toEqual([
			{ name: "USER_ID", value: "new" },
			{ name: "KEEP", value: "yes" },
		]);
		// Does not shrink higher existing terminationGracePeriodSeconds (120 > default 60)
		expect(result.terminationGracePeriodSeconds).toBe(120);
		// Caller object remains unmutated
		expect(specWithExisting.containers[0].env).toEqual([
			{ name: "USER_ID", value: "old" },
			{ name: "KEEP", value: "yes" },
		]);
	});

	test("validates nogoo9/default-grace-period and clones shared volumeMounts", () => {
		expect(() =>
			applySpawnerAnnotations(baseSpec, {
				[ANNOTATION_KEYS.PRE_STOP_COMMAND]: "echo stop",
				[ANNOTATION_KEYS.DEFAULT_GRACE_PERIOD]: "invalid",
			}),
		).toThrow(/Invalid nogoo9\/default-grace-period/);

		expect(() =>
			applySpawnerAnnotations(baseSpec, {
				[ANNOTATION_KEYS.PRE_STOP_COMMAND]: "echo stop",
				[ANNOTATION_KEYS.DEFAULT_GRACE_PERIOD]: "-5",
			}),
		).toThrow(/Invalid nogoo9\/default-grace-period/);

		const result = applySpawnerAnnotations(baseSpec, {
			[ANNOTATION_KEYS.INIT_IMAGE]: "alpine",
			[ANNOTATION_KEYS.INIT_COMMAND]: "echo init",
			[ANNOTATION_KEYS.PRE_STOP_COMMAND]: "echo stop",
			[ANNOTATION_KEYS.DEFAULT_GRACE_PERIOD]: "0",
		});
		expect(result.terminationGracePeriodSeconds).toBe(0);
		expect(result.initContainers![0].volumeMounts).not.toBe(
			result.containers[0].volumeMounts,
		);
		expect(result.containers[0].lifecycle?.preStop?.exec?.command).toEqual([
			"/bin/sh",
			"-c",
			"echo stop",
		]);
	});
});
