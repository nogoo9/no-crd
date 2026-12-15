import { randomBytes } from "node:crypto";
import { getLogger } from "@logtape/logtape";
import { toDns1123Label, WORKSPACE_ID_REGEX } from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	applySpawnerAnnotations,
	assertNoReservedPodLabels,
	assertSafeNonAdminPodSpec,
	createPodFromArgs,
	isNotFound,
	type K8sContext,
	type PodCreateArgs,
	verifyTemplateAccessOrThrow,
} from "~/k8s/index.js";
import {
	sanitizeStringRecord,
	sanitizeTemplatePodLabels,
} from "~/mcp/shared.js";
import {
	deletePodIgnoringNotFound,
	inspectPodFailure,
	isPodReady,
	recordUpgradeErrorOnPod,
	resolveTemplateSpec,
} from "~/mcp/spawner/helpers.js";

const logger = getLogger(["nogoo9", "mcp-spawner"]);

const LAST_UPGRADE_ERROR_ANNOTATION = "nogoo9/last-upgrade-error";
const inFlightUpgradesByApi = new WeakMap<object, Set<string>>();

function getInFlightSet(coreApi: object): Set<string> {
	let set = inFlightUpgradesByApi.get(coreApi);
	if (!set) {
		set = new Set<string>();
		inFlightUpgradesByApi.set(coreApi, set);
	}
	return set;
}

export async function upgradeWorkspaceInner(
	k8sContext: K8sContext,
	id: string,
	ns: string,
	userSub: string,
	isAdmin: boolean,
	activeJwtPayload?: Record<string, unknown>,
): Promise<{ podName: string }> {
	if (!WORKSPACE_ID_REGEX.test(id)) {
		throw new Error(
			`Invalid workspace ID "${id}". Must match ^[a-zA-Z0-9_-]{1,63}$.`,
		);
	}

	const upgradeKey = `${ns}/${id}`;
	const inFlightSet = getInFlightSet(k8sContext.coreApi);
	if (inFlightSet.has(upgradeKey)) {
		throw new Error(
			`Conflict: Workspace "${id}" already has an upgrade in progress`,
		);
	}
	inFlightSet.add(upgradeKey);

	try {
		// Find the old workspace pod(s)
		let labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}`;
		if (config.auth.enabled && !isAdmin) {
			labelSelector += `,${ANNOTATION_KEYS.USER_SUB}=${userSub}`;
		}
		const res = await k8sContext.coreApi.listNamespacedPod({
			namespace: ns,
			labelSelector,
		});
		if (!res.items || res.items.length === 0) {
			throw new Error(`Workspace ${id} not found or access denied`);
		}

		const activePods = res.items.filter(
			(p) =>
				!p.metadata?.deletionTimestamp &&
				p.status?.phase !== "Failed" &&
				p.status?.phase !== "Succeeded",
		);
		if (
			res.items.length > 1 &&
			(activePods.length > 1 ||
				activePods.some((p) => p.metadata?.name?.includes("-up-")))
		) {
			throw new Error(
				`Conflict: Workspace "${id}" already has an upgrade in progress`,
			);
		}

		const oldPod = activePods[0] ?? res.items[0];
		const oldPodName = oldPod.metadata?.name;
		if (!oldPodName) {
			throw new Error(`Workspace pod for ${id} has no name`);
		}
		const oldPodSpec = oldPod.spec;
		if (!oldPodSpec) {
			throw new Error(`Workspace pod for ${id} has no spec`);
		}
		const oldPodAnnotations = oldPod.metadata?.annotations ?? {};
		const oldPodLabels = oldPod.metadata?.labels ?? {};
		const oldPodOwner =
			oldPodLabels[ANNOTATION_KEYS.USER_SUB] ||
			oldPodAnnotations[ANNOTATION_KEYS.USER_SUB] ||
			userSub;
		const templateRef = oldPodAnnotations[ANNOTATION_KEYS.TEMPLATE_REF];
		if (!templateRef) {
			throw new Error(
				`Workspace ${id} does not have an associated templateRef annotation`,
			);
		}

		const templateUser = oldPodOwner || "guest";
		const resolvedTemplate = await resolveTemplateSpec(
			k8sContext,
			templateRef,
			templateUser,
			id,
		);
		const {
			version: newTemplateVersion,
			annotations: newTemplateAnnotations,
			labels: newTemplateLabels,
		} = resolvedTemplate;
		let parsedSpec = resolvedTemplate.spec as PodCreateArgs;

		// Enforce template RBAC against caller's credentials before deleting or spawning pods
		verifyTemplateAccessOrThrow(
			newTemplateAnnotations,
			activeJwtPayload,
			isAdmin,
			templateRef,
		);

		assertNoReservedPodLabels(parsedSpec.labels);
		const safeTemplateLabels = sanitizeTemplatePodLabels(newTemplateLabels);
		if (config.auth.enabled && !isAdmin) {
			assertSafeNonAdminPodSpec(parsedSpec);
		}

		// Preserve non-nogoo9 user custom annotations + safe user metadata, letting v2 template annotations win
		const preservedUserAnnotations: Record<string, string> = {};
		for (const [k, v] of Object.entries(
			sanitizeStringRecord(oldPodAnnotations),
		)) {
			if (!k.startsWith("nogoo9/")) {
				preservedUserAnnotations[k] = v;
			}
		}

		const mergedAnnotations: Record<string, string> = {
			...preservedUserAnnotations,
			...newTemplateAnnotations,
			[ANNOTATION_KEYS.TEMPLATE_REF]: templateRef,
			[ANNOTATION_KEYS.TEMPLATE_VERSION]: newTemplateVersion,
			[ANNOTATION_KEYS.USER_SUB]: oldPodOwner,
		};
		if (oldPodAnnotations[ANNOTATION_KEYS.WORKSPACE_NAME]) {
			mergedAnnotations[ANNOTATION_KEYS.WORKSPACE_NAME] =
				oldPodAnnotations[ANNOTATION_KEYS.WORKSPACE_NAME];
		}
		delete mergedAnnotations[LAST_UPGRADE_ERROR_ANNOTATION];

		// Capture v2 template env names on main container so v2 defaults are not overwritten by stale v1 defaults
		const v2MainContainerName = parsedSpec.containers[0]?.name;
		const v2MainEnvNames = new Set(
			(parsedSpec.containers[0]?.env ?? []).map((e) => e.name),
		);
		const requiredContextRaw =
			mergedAnnotations[ANNOTATION_KEYS.REQUIRED_CONTEXT] ?? "";
		const requiredContextKeys = new Set(
			requiredContextRaw
				.split(",")
				.map((k) => k.trim())
				.filter(Boolean),
		);

		const oldMainContainer =
			oldPodSpec.containers?.find((c) => c.name === v2MainContainerName) ??
			oldPodSpec.containers?.[0];
		const oldContext: Record<string, string> = {};
		if (oldMainContainer?.env) {
			for (const ev of oldMainContainer.env) {
				if (
					ev.name &&
					ev.value !== undefined &&
					(!v2MainEnvNames.has(ev.name) || requiredContextKeys.has(ev.name))
				) {
					oldContext[ev.name] = ev.value;
				}
			}
		}

		try {
			parsedSpec = applySpawnerAnnotations(
				parsedSpec,
				mergedAnnotations,
				oldContext,
			);
		} catch (err) {
			throw new Error(
				`Failed to apply annotations: ${err instanceof Error ? err.message : String(err)}`,
			);
		}

		// Merge volumes from old pod to preserve PVCs and dynamic configurations
		const mergedVolumes = [...(parsedSpec.volumes || [])];
		if (oldPodSpec.volumes) {
			for (const oldVol of oldPodSpec.volumes) {
				const idx = mergedVolumes.findIndex((v) => v.name === oldVol.name);
				if (idx !== -1) {
					mergedVolumes[idx] = oldVol as any;
				} else {
					mergedVolumes.push(oldVol as any);
				}
			}
		}
		parsedSpec.volumes = mergedVolumes;

		// Merge volumeMounts and non-template env vars across matching container names
		if (oldPodSpec.containers && parsedSpec.containers.length > 0) {
			for (const newContainer of parsedSpec.containers) {
				if (newContainer.name === "spawner-sidecar") continue;
				const oldContainer = oldPodSpec.containers.find(
					(c) => c.name === newContainer.name,
				);
				if (!oldContainer) continue;

				const mergedMounts = [...(newContainer.volumeMounts || [])];
				if (oldContainer.volumeMounts) {
					for (const oldMount of oldContainer.volumeMounts) {
						if (
							!mergedMounts.some(
								(m) =>
									m.name === oldMount.name ||
									m.mountPath === oldMount.mountPath,
							)
						) {
							mergedMounts.push(oldMount as any);
						}
					}
				}
				newContainer.volumeMounts = mergedMounts;

				const mergedEnv = [...(newContainer.env || [])];
				if (oldContainer.env) {
					for (const oldEnvVar of oldContainer.env) {
						if (!mergedEnv.some((e) => e.name === oldEnvVar.name)) {
							mergedEnv.push(oldEnvVar as any);
						}
					}
				}
				newContainer.env = mergedEnv;
			}
		}

		// Re-apply labels, annotations, and serviceAccountName
		parsedSpec.serviceAccountName =
			oldPodSpec.serviceAccountName || parsedSpec.serviceAccountName;
		parsedSpec.labels = {
			...sanitizeStringRecord(oldPodLabels),
			...safeTemplateLabels,
			...(parsedSpec.labels || {}),
			[ANNOTATION_KEYS.TYPE]: "workspace",
			[ANNOTATION_KEYS.WORKSPACE_ID]: id,
			[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
			[ANNOTATION_KEYS.USER_SUB]: oldPodOwner,
		};
		const finalAnnotations: Record<string, string> = {
			...sanitizeStringRecord(parsedSpec.annotations),
			...mergedAnnotations,
			[ANNOTATION_KEYS.USER_SUB]: oldPodOwner,
		};
		delete finalAnnotations[LAST_UPGRADE_ERROR_ANNOTATION];
		parsedSpec.annotations = finalAnnotations;

		// Detect RWO PVCs across BOTH old pod and new template spec
		const hasPvc = Boolean(
			oldPodSpec.volumes?.some((v) => v.persistentVolumeClaim) ||
				parsedSpec.volumes?.some((v) => v.persistentVolumeClaim),
		);

		// Generate a unique DNS-1123 compliant pod name for the upgraded pod
		const suffix = `-up-${randomBytes(3).toString("hex")}`;
		const basePrefix = toDns1123Label(`ws-${oldPodOwner.slice(0, 10)}-${id}`)
			.slice(0, 63 - suffix.length)
			.replace(/-+$/, "");
		const newPodName = toDns1123Label(`${basePrefix || "ws"}${suffix}`);

		logger.info(
			"Upgrading workspace {workspaceId}: hasPvc={hasPvc}, oldPod={oldPodName}, newPod={newPodName}",
			{ workspaceId: id, hasPvc, oldPodName, newPodName },
		);

		const pollInterval = process.env.NODE_ENV === "test" ? 1 : 5000;

		if (hasPvc) {
			// Recreate-style for RWO PVCs: delete old pod FIRST, wait for 404, then spawn new pod
			Promise.resolve().then(async () => {
				try {
					logger.info(
						"Upgrading workspace (recreate): Deleting old pod {podName} before spawning {newPodName}",
						{ podName: oldPodName, newPodName },
					);
					try {
						await k8sContext.coreApi.deleteNamespacedPod({
							name: oldPodName,
							namespace: ns,
						});
					} catch (delErr) {
						if (!isNotFound(delErr)) {
							throw delErr;
						}
					}

					// Poll until old pod is fully removed (404 NotFound) so RWO PVC detaches cleanly
					let deleted = false;
					for (let i = 0; i < 120; i++) {
						try {
							await k8sContext.coreApi.readNamespacedPod({
								name: oldPodName,
								namespace: ns,
							});
						} catch (readErr) {
							if (isNotFound(readErr)) {
								deleted = true;
								break;
							}
							throw readErr;
						}
						await new Promise((resolve) => setTimeout(resolve, pollInterval));
					}

					if (!deleted) {
						throw new Error(
							`Timed out waiting for old pod "${oldPodName}" to terminate before RWO PVC recreate`,
						);
					}

					logger.info(
						"Upgrading workspace (recreate): Spawning new pod {podName}",
						{ podName: newPodName },
					);
					await createPodFromArgs(
						k8sContext.coreApi,
						ns,
						newPodName,
						parsedSpec,
					);
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					logger.error("Failed background recreate-style upgrade: {error}", {
						error: errMsg,
					});
					await recordUpgradeErrorOnPod(k8sContext, ns, oldPodName, errMsg);
				} finally {
					inFlightSet.delete(upgradeKey);
				}
			});
		} else {
			// Side-by-side: Spawn new pod, wait for ready (fast-failing on terminal error), then delete old pod
			Promise.resolve().then(async () => {
				try {
					logger.info(
						"Upgrading workspace (side-by-side): Spawning new pod {podName}",
						{ podName: newPodName },
					);
					await createPodFromArgs(
						k8sContext.coreApi,
						ns,
						newPodName,
						parsedSpec,
					);

					let ready = false;
					let lastErrorDetails = "Upgrade timed out waiting for pod readiness";
					for (let i = 0; i < 120; i++) {
						try {
							const podStatus = await k8sContext.coreApi.readNamespacedPod({
								name: newPodName,
								namespace: ns,
							});
							if (isPodReady(podStatus)) {
								ready = true;
								break;
							}
							const failureReason = inspectPodFailure(podStatus);
							if (failureReason) {
								lastErrorDetails = failureReason;
								break;
							}
							const containerStatuses = podStatus.status?.containerStatuses;
							if (containerStatuses && containerStatuses.length > 0) {
								const state = containerStatuses[0].state;
								if (state?.waiting) {
									lastErrorDetails = `${state.waiting.reason}: ${state.waiting.message}`;
								} else if (state?.terminated) {
									lastErrorDetails = `${state.terminated.reason}: ${state.terminated.message}`;
								}
							}
						} catch (e) {
							if (isNotFound(e)) {
								lastErrorDetails =
									"Upgraded pod was deleted before becoming ready";
								break;
							}
							lastErrorDetails = e instanceof Error ? e.message : String(e);
						}
						await new Promise((resolve) => setTimeout(resolve, pollInterval));
					}

					if (!ready) {
						logger.error(
							"Failed background upgrade: new pod did not become ready. Details: {details}",
							{ details: lastErrorDetails },
						);
						await recordUpgradeErrorOnPod(
							k8sContext,
							ns,
							oldPodName,
							lastErrorDetails,
						);
						logger.info(
							"Upgrading workspace (side-by-side): Deleting failed new pod {podName}",
							{ podName: newPodName },
						);
						await deletePodIgnoringNotFound(k8sContext, ns, newPodName);
					} else {
						logger.info(
							"Upgrading workspace (side-by-side): New pod ready. Deleting old pod {podName}",
							{ podName: oldPodName },
						);
						await deletePodIgnoringNotFound(k8sContext, ns, oldPodName);
					}
				} catch (err) {
					const errMsg = err instanceof Error ? err.message : String(err);
					logger.error("Error during side-by-side upgrade loop: {error}", {
						error: errMsg,
					});
					await recordUpgradeErrorOnPod(k8sContext, ns, oldPodName, errMsg);
				} finally {
					inFlightSet.delete(upgradeKey);
				}
			});
		}

		return { podName: newPodName };
	} catch (err) {
		inFlightSet.delete(upgradeKey);
		throw err;
	}
}

export {
	reconcileStartupWorkspaces,
	reconcileUpgradingWorkspaces,
} from "./upgrade-reconciler.js";
