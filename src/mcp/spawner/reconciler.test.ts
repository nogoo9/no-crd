import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ANNOTATION_KEYS } from "~/config/index.js";
import { clearPermissionCache } from "~/k8s/index.js";
import { reconcileUpgradeTransition } from "~/mcp/spawner/helpers.js";
import {
	reconcileStartupWorkspaces,
	reconcileUpgradingWorkspaces,
} from "~/mcp/spawner/index.js";
import { createFakeK8s } from "~/test-utils/index.js";

const ENV_KEYS = ["MODE", "NAMESPACE"];

describe("Spawner Upgrade Reconciler", () => {
	const savedEnv: Record<string, string | undefined> = {};

	beforeEach(() => {
		for (const k of ENV_KEYS) {
			savedEnv[k] = process.env[k];
		}
		clearPermissionCache();
		delete process.env.MODE;
		delete process.env.NAMESPACE;
	});

	afterEach(() => {
		for (const k of ENV_KEYS) {
			if (savedEnv[k] === undefined) {
				delete process.env[k];
			} else {
				process.env[k] = savedEnv[k];
			}
		}
		clearPermissionCache();
	});

	test("reconcileUpgradeTransition deletes ALL >2 old pods, awaits deletion, and does not mutate input array", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-p1-oldest",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-1",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "ws-p2-middle",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-1",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.2" },
				},
				{
					metadata: {
						name: "ws-p3-newest",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T10:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-1",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.3" },
				},
			],
		});

		const listed = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
		});
		const inputOrder = listed.items.map((p) => p.metadata?.name);

		const result = await reconcileUpgradeTransition(
			fake.context,
			"nogoo9",
			listed.items,
		);

		expect(result.isTransitioning).toBe(false);
		expect(result.activePod.metadata?.name).toBe("ws-p3-newest");
		// Input array order was NOT mutated
		expect(listed.items.map((p) => p.metadata?.name)).toEqual(inputOrder);

		// Deletion was awaited -> immediate check sees ONLY ws-p3-newest
		expect(fake.listPods("nogoo9").map((p) => p.metadata?.name)).toEqual([
			"ws-p3-newest",
		]);
	});

	test("treats pod with deletionTimestamp as NOT ready and missing creationTimestamp as NOT timed out", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-old",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-del",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "ws-new-terminating",
						namespace: "nogoo9",
						// No creationTimestamp AND deletionTimestamp is set!
						deletionTimestamp: new Date() as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-del",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.2" },
				},
			],
		});

		const listed = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
		});
		// Strip creationTimestamp on the terminating new pod to simulate an un-timestamped apiserver object
		const podsWithMissingTs = listed.items.map((p) =>
			p.metadata?.name === "ws-new-terminating"
				? {
						...p,
						metadata: { ...p.metadata, creationTimestamp: undefined },
					}
				: p,
		);
		const result = await reconcileUpgradeTransition(
			fake.context,
			"nogoo9",
			podsWithMissingTs,
		);

		// Must NOT sort un-timestamped new pod behind oldPod, must NOT promote terminating pod, and must NOT timeout
		expect(result.isTransitioning).toBe(true);
		expect(result.activePod.metadata?.name).toBe("ws-old");
		expect(fake.listPods("nogoo9")).toHaveLength(2);
	});

	test("reconcileUpgradingWorkspaces preserves pending un-timestamped new pod instead of sorting oldPod first and deleting new pod", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-old-ready",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-nots",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "ws-alice-ws-nots-up-abc123",
						namespace: "nogoo9",
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-nots",
						},
					},
					status: { phase: "Pending" },
				},
			],
		});

		const wrappedContext = {
			...fake.context,
			coreApi: {
				...fake.coreApi,
				listNamespacedPod: async (param: any) => {
					const res = await fake.coreApi.listNamespacedPod(param);
					return {
						...res,
						items: (res.items ?? []).map((p) =>
							p.metadata?.name?.includes("-up-")
								? {
										...p,
										metadata: { ...p.metadata, creationTimestamp: undefined },
									}
								: p,
						),
					};
				},
			} as typeof fake.coreApi,
		};

		await reconcileUpgradingWorkspaces(wrappedContext, "nogoo9");

		// Both pods must still exist (new un-timestamped pod was NOT deleted as "old")
		expect(fake.getPod("ws-old-ready", "nogoo9")).toBeDefined();
		expect(fake.getPod("ws-alice-ws-nots-up-abc123", "nogoo9")).toBeDefined();
	});

	test("fast-fails on Failed/ImagePullBackOff new pod, annotates old pod non-mutatingly, and cleans up failed pod", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-old-healthy",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-fail",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "ws-new-errimg",
						namespace: "nogoo9",
						creationTimestamp: new Date() as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-fail",
						},
					},
					status: {
						phase: "Pending",
						containerStatuses: [
							{
								name: "agent",
								ready: false,
								restartCount: 0,
								image: "bad:tag",
								imageID: "",
								state: {
									waiting: {
										reason: "ErrImagePull",
										message: "manifest unknown",
									},
								},
							},
						],
					},
				},
			],
		});

		await reconcileUpgradingWorkspaces(fake.context, "nogoo9");

		expect(fake.getPod("ws-new-errimg", "nogoo9")).toBeUndefined();
		const oldPod = fake.getPod("ws-old-healthy", "nogoo9");
		expect(
			oldPod?.metadata?.annotations?.["nogoo9/last-upgrade-error"],
		).toContain("ErrImagePull");
	});

	test("reconcileStartupWorkspaces scans default and all accessible namespaces in cluster mode", async () => {
		process.env.MODE = "cluster";
		const fake = createFakeK8s({
			// Intentionally omit default namespace "nogoo9" from seeded namespaces list to verify defaultNs is always included
			namespaces: ["team-a"],
			pods: [
				{
					metadata: {
						name: "ws-def-old",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-def",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "ws-def-new",
						namespace: "nogoo9",
						creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-def",
						},
					},
					status: { phase: "Running", podIP: "10.0.0.2" },
				},
				{
					metadata: {
						name: "ws-ta-old",
						namespace: "team-a",
						creationTimestamp: new Date("2026-06-08T08:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-ta",
						},
					},
					status: { phase: "Running", podIP: "10.0.1.1" },
				},
				{
					metadata: {
						name: "ws-ta-new",
						namespace: "team-a",
						creationTimestamp: new Date("2026-06-08T09:00:00Z") as any,
						labels: {
							[ANNOTATION_KEYS.TYPE]: "workspace",
							[ANNOTATION_KEYS.WORKSPACE_ID]: "ws-ta",
						},
					},
					status: { phase: "Running", podIP: "10.0.1.2" },
				},
			],
		});

		await reconcileStartupWorkspaces(fake.context);

		expect(fake.getPod("ws-def-old", "nogoo9")).toBeUndefined();
		expect(fake.getPod("ws-def-new", "nogoo9")).toBeDefined();
		expect(fake.getPod("ws-ta-old", "team-a")).toBeUndefined();
		expect(fake.getPod("ws-ta-new", "team-a")).toBeDefined();
	});
});
