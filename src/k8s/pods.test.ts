import { beforeEach, describe, expect, test } from "bun:test";
import * as k8s from "@kubernetes/client-node";
import { createFakeK8s, type FakeK8s } from "~/test-utils/index.js";
import {
	assertNoReservedPodLabels,
	createPodFromArgs,
	parseWorkspaceApis,
	podToSummary,
	provisionServiceAccount,
} from "./pods.js";
import type { PodCreateArgs } from "./schemas.js";

describe("podToSummary", () => {
	test("correctly maps a full V1Pod structure", () => {
		const mockPod: k8s.V1Pod = {
			metadata: {
				name: "my-pod",
				namespace: "my-ns",
				labels: { app: "test" },
				annotations: { desc: "hello" },
			},
			spec: {
				containers: [
					{ name: "c1", image: "nginx" },
					{ name: "c2", image: "busybox" },
				],
				nodeName: "node-1",
			},
			status: {
				phase: "Running",
				podIP: "10.0.0.1",
				containerStatuses: [
					{
						name: "c1",
						ready: true,
						restartCount: 1,
						image: "nginx",
						imageID: "id1",
					},
					{
						name: "c2",
						ready: false,
						restartCount: 2,
						image: "busybox",
						imageID: "id2",
					},
				],
			},
		};

		expect(podToSummary(mockPod)).toEqual({
			name: "my-pod",
			namespace: "my-ns",
			phase: "Running",
			ready: 1,
			total: 2,
			restarts: 3,
			podIP: "10.0.0.1",
			node: "node-1",
			labels: { app: "test" },
			annotations: { desc: "hello" },
		});
	});

	test("handles missing statuses and lists gracefully", () => {
		expect(podToSummary({})).toEqual({
			name: "",
			namespace: "",
			phase: "",
			ready: 0,
			total: 0,
			restarts: 0,
			podIP: "",
			node: "",
			labels: {},
			annotations: {},
		});
	});
});

describe("provisionServiceAccount", () => {
	let fake: FakeK8s;

	beforeEach(() => {
		fake = createFakeK8s();
	});

	test("creates service account with EKS IAM role annotation in FakeK8s", async () => {
		const result = await provisionServiceAccount(
			fake.coreApi,
			"default",
			"user-123",
			"arn:aws:iam::111122223333:role/my-role",
		);

		expect(result).toBe("ws-sa-user-123");
		const sa = fake.getServiceAccount("ws-sa-user-123", "default");
		expect(sa).toBeDefined();
		expect(sa?.metadata?.annotations).toEqual({
			"eks.amazonaws.com/role-arn": "arn:aws:iam::111122223333:role/my-role",
		});
		expect(sa?.metadata?.labels).toEqual({
			"nogoo9/workspace-id": "user-123",
			"nogoo9/managed-by": "nogoo9-spawner",
		});
	});

	test("creates service account with userSub label and annotation", async () => {
		const result = await provisionServiceAccount(
			fake.coreApi,
			"default",
			"user-123",
			"arn:aws:iam::111122223333:role/my-role",
			"my-user-sub",
		);

		expect(result).toBe("ws-sa-user-123");
		const sa = fake.getServiceAccount("ws-sa-user-123", "default");
		expect(sa?.metadata?.annotations).toEqual({
			"eks.amazonaws.com/role-arn": "arn:aws:iam::111122223333:role/my-role",
			"nogoo9/user-sub": "my-user-sub",
		});
		expect(sa?.metadata?.labels).toEqual({
			"nogoo9/workspace-id": "user-123",
			"nogoo9/managed-by": "nogoo9-spawner",
			"nogoo9/user-sub": "my-user-sub",
		});
	});

	test("ignores 409 AlreadyExists from existing SA and from v1.4 ApiException", async () => {
		fake.putServiceAccount(
			{ metadata: { name: "ws-sa-user-123", namespace: "default" } },
			"default",
		);

		const existingRes = await provisionServiceAccount(
			fake.coreApi,
			"default",
			"user-123",
			"arn:aws:iam::111122223333:role/my-role",
		);
		expect(existingRes).toBe("ws-sa-user-123");

		fake.injectFault("createNamespacedServiceAccount", {
			error: new k8s.ApiException(
				409,
				"Conflict",
				{ kind: "Status", reason: "AlreadyExists" },
				{},
			),
			times: 1,
		});
		const apiExRes = await provisionServiceAccount(
			fake.coreApi,
			"default",
			"user-456",
		);
		expect(apiExRes).toBe("ws-sa-user-456");
	});

	test("throws non-409 errors including v1.4 ApiException 500", async () => {
		const apiErr = new k8s.ApiException(
			500,
			"Internal Server Error",
			{ kind: "Status", message: "boom" },
			{},
		);
		fake.injectFault("createNamespacedServiceAccount", {
			error: apiErr,
			times: 1,
		});

		await expect(
			provisionServiceAccount(
				fake.coreApi,
				"default",
				"user-123",
				"arn:aws:iam::111122223333:role/my-role",
			),
		).rejects.toThrow("HTTP-Code: 500");
	});

	test("omits EKS annotation when roleArn is omitted and normalizes long workspaceId", async () => {
		const longId = `Upper_${"a".repeat(70)}`;
		const result = await provisionServiceAccount(
			fake.coreApi,
			"nogoo9",
			longId,
			undefined,
			"alice",
		);

		expect(result.length).toBeLessThanOrEqual(63);
		expect(result).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
		const sa = fake.getServiceAccount(result, "nogoo9");
		expect(
			sa?.metadata?.annotations?.["eks.amazonaws.com/role-arn"],
		).toBeUndefined();
		expect(sa?.metadata?.annotations?.["nogoo9/user-sub"]).toBe("alice");
	});
});

describe("assertNoReservedPodLabels", () => {
	test("allows safe caller labels", () => {
		expect(() =>
			assertNoReservedPodLabels({
				team: "core",
				"app.kubernetes.io/part-of": "x",
			}),
		).not.toThrow();
		expect(() => assertNoReservedPodLabels(undefined)).not.toThrow();
	});

	test("rejects app and nogoo9/* labels including null patch deletions", () => {
		expect(() => assertNoReservedPodLabels({ app: "nogoo9-mcp" })).toThrow(
			/Reserved pod label 'app'/,
		);
		expect(() =>
			assertNoReservedPodLabels({ "nogoo9/type": "workspace" }),
		).toThrow(/Reserved pod label 'nogoo9\/type'/);
		expect(() =>
			assertNoReservedPodLabels({ "nogoo9/user-sub": null }),
		).toThrow(/Reserved pod label 'nogoo9\/user-sub'/);
	});
});

describe("createPodFromArgs", () => {
	test("submits constructed Pod to FakeK8s and returns success summary", async () => {
		const fake = createFakeK8s();
		const args: PodCreateArgs = {
			containers: [{ name: "app", image: "nginx:1.25" }],
			labels: { "session-id": "sess-1" },
			restartPolicy: "OnFailure",
		};

		const result = await createPodFromArgs(
			fake.coreApi,
			"target-ns",
			"test-pod",
			args,
		);

		expect(result).toEqual({
			text: "Created pod test-pod in namespace target-ns",
			name: "test-pod",
			namespace: "target-ns",
		});

		const created = fake.getPod("test-pod", "target-ns");
		expect(created).toBeDefined();
		expect(created?.metadata?.labels).toEqual({ "session-id": "sess-1" });
		expect(created?.spec?.containers).toEqual([
			{ name: "app", image: "nginx:1.25" },
		]);
		expect(created?.spec?.restartPolicy).toBe("OnFailure");
	});
});

describe("parseWorkspaceApis", () => {
	test("parses workspace API annotations with default visibility rules and skips unsafe keys", () => {
		const apis = parseWorkspaceApis({
			"nogoo9/api.stats.port": "8080",
			"nogoo9/api.last-activity.port": "8081",
			"nogoo9/api.preview.port": "3000",
			"nogoo9/api.preview.path": "/app",
			"nogoo9/api.preview.desc": "Web App",
			"nogoo9/api.preview.method": "GET",
			"nogoo9/api.noport.path": "/ignored",
			__proto__: "bad",
		});

		expect(apis).toContainEqual({
			name: "stats",
			port: "8080",
			path: "/",
			desc: undefined,
			method: undefined,
			refresh: undefined,
			visibility: "admin",
		});
		expect(apis).toContainEqual({
			name: "last-activity",
			port: "8081",
			path: "/",
			desc: undefined,
			method: undefined,
			refresh: undefined,
			visibility: "admin",
		});
		expect(apis).toContainEqual({
			name: "preview",
			port: "3000",
			path: "/app",
			desc: "Web App",
			method: "GET",
			refresh: undefined,
			visibility: "private",
		});
		expect(apis.find((a) => a.name === "noport")).toBeUndefined();
	});
});
