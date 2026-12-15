import { getLogger } from "@logtape/logtape";
import {
	toDns1123Label,
	validateK8sLabelSub,
	WORKSPACE_ID_REGEX,
} from "~/auth/index.js";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	applySpawnerAnnotations,
	assertNoReservedPodLabels,
	assertSafeNonAdminPodSpec,
	createPodFromArgs,
	errorResult,
	getAccessibleNamespaces,
	isNotFound,
	type K8sContext,
	mergeContainersByName,
	mergeTopLevel,
	type PodCreateArgs,
	PodSpecSchema,
	parseSpecString,
	provisionServiceAccount,
	resolveNamespace,
	verifyTemplateAccessOrThrow,
} from "~/k8s/index.js";
import {
	assertSafeNonAdminTemplateAnnotations,
	resolveActiveJwt,
	sanitizeStringRecord,
	sanitizeTemplatePodLabels,
} from "~/mcp/shared.js";
import {
	buildWorkspaceDetails,
	getTemplateLatestVersion,
	reconcileUpgradeTransition,
	resolveTemplateSpec,
	verifyAuthAndGetContext,
} from "~/mcp/spawner/helpers.js";
import { upgradeWorkspaceInner } from "~/mcp/spawner/upgrade.js";

const logger = getLogger(["nogoo9", "mcp-spawner"]);

const userSpawnLocksByApi = new WeakMap<object, Map<string, Promise<void>>>();

async function withUserSpawnLock<T>(
	lockScope: object,
	userSub: string,
	fn: () => Promise<T>,
): Promise<T> {
	let locks = userSpawnLocksByApi.get(lockScope);
	if (!locks) {
		locks = new Map<string, Promise<void>>();
		userSpawnLocksByApi.set(lockScope, locks);
	}
	const prev = locks.get(userSub) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const queued = prev.then(() => current);
	locks.set(userSub, queued);
	try {
		await prev;
		return await fn();
	} finally {
		release();
		if (locks.get(userSub) === queued) {
			locks.delete(userSub);
		}
	}
}

function toIsoString(val: unknown): string {
	if (!val) return "";
	if (val instanceof Date) {
		return Number.isNaN(val.getTime()) ? "" : val.toISOString();
	}
	if (typeof val === "string") {
		const d = new Date(val);
		return Number.isNaN(d.getTime()) ? val : d.toISOString();
	}
	return String(val);
}

function assertValidWorkspaceId(id: string): void {
	if (!WORKSPACE_ID_REGEX.test(id)) {
		throw new Error(
			`Invalid workspace ID "${id}". Must match ^[a-zA-Z0-9_-]{1,63}$.`,
		);
	}
}

export function listWorkspacesHandler(k8sContext: K8sContext) {
	return async ({
		namespace,
		jwtPayload,
	}: {
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool list_workspaces called in namespace {namespace} (authEnabled: {authEnabled})",
			{ namespace: ns, authEnabled: config.auth.enabled },
		);
		try {
			const authCtx = verifyAuthAndGetContext(activeJwtPayload, "read");
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			// Group pods by workspace ID
			const podsByWorkspace = new Map<string, any[]>();
			for (const pod of res.items) {
				const wsId = pod.metadata?.labels?.[ANNOTATION_KEYS.WORKSPACE_ID];
				if (wsId) {
					if (!podsByWorkspace.has(wsId)) {
						podsByWorkspace.set(wsId, []);
					}
					podsByWorkspace.get(wsId)!.push(pod);
				}
			}

			const workspaces = await Promise.all(
				Array.from(podsByWorkspace.entries()).map(async ([wsId, pods]) => {
					const { activePod, isTransitioning } =
						await reconcileUpgradeTransition(k8sContext, ns, pods);
					return buildWorkspaceDetails(
						k8sContext,
						wsId,
						activePod,
						isTransitioning,
					);
				}),
			);

			logger.debug("Successfully listed {count} workspaces", {
				count: workspaces.length,
			});
			if (!workspaces.length) {
				return {
					content: [{ type: "text" as const, text: "(no workspaces)" }],
					structuredContent: { workspaces: [] },
				};
			}

			const rows = workspaces.map((w) => `${w.id}\t${w.name}\t${w.status}`);
			return {
				content: [
					{
						type: "text" as const,
						text: ["ID\tNAME\tSTATUS", ...rows].join("\n"),
					},
				],
				structuredContent: { workspaces },
			};
		} catch (err: any) {
			logger.error("Failed to list workspaces: {error}", { error: err });
			return errorResult(k8sContext.kc, err, { workspaces: [] });
		}
	};
}

export function spawnWorkspaceHandler(k8sContext: K8sContext) {
	return async ({
		id,
		name: displayName,
		templateRef,
		namespace,
		context,
		containerOverrides,
		topLevelOverrides,
		labels,
		annotations,
		spec,
		jwtPayload,
		userSub: targetUserSub,
	}: {
		id: string;
		name?: string;
		templateRef?: string;
		namespace?: string;
		context?: Record<string, string>;
		containerOverrides?: any[];
		topLevelOverrides?: any;
		labels?: Record<string, string>;
		annotations?: Record<string, string>;
		spec?: any;
		jwtPayload?: Record<string, unknown>;
		userSub?: string;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool spawn_workspace called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);

		try {
			const authCtx = verifyAuthAndGetContext(
				activeJwtPayload,
				"workspace:write",
			);
			assertValidWorkspaceId(id);
			if (targetUserSub !== undefined) {
				validateK8sLabelSub(targetUserSub);
			}
			assertNoReservedPodLabels(labels);
			assertNoReservedPodLabels(
				(spec as { labels?: Record<string, unknown> } | undefined)?.labels,
			);
			assertNoReservedPodLabels(
				(topLevelOverrides as { labels?: Record<string, unknown> } | undefined)
					?.labels,
			);

			let userSub = authCtx.userSub;
			if (targetUserSub && targetUserSub !== userSub) {
				if (config.auth.enabled && !authCtx.isAdmin) {
					throw new Error(
						"Forbidden: Non-admin users cannot specify a different userSub",
					);
				}
				userSub = targetUserSub;
			}

			const createdPod = await withUserSpawnLock(
				k8sContext.coreApi,
				userSub,
				async () => {
					// Check workspace ID uniqueness
					const existingPods = await k8sContext.coreApi.listNamespacedPod({
						namespace: ns,
						labelSelector: `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}`,
					});
					if (existingPods.items && existingPods.items.length > 0) {
						throw new Error(`Workspace with ID "${id}" already exists`);
					}

					// Check concurrent workspace quota for non-admin users (across all accessible namespaces in cluster mode)
					const maxWorkspaces = config.auth.maxWorkspacesPerUser;
					if (maxWorkspaces > 0 && !authCtx.isAdmin) {
						let namespacesToCheck: string[];
						if (config.k8s.mode === "cluster") {
							namespacesToCheck = await getAccessibleNamespaces(
								k8sContext.coreApi,
								config.k8s.mode,
								config.k8s.namespace,
							);
							if (!namespacesToCheck.includes(ns)) {
								namespacesToCheck = [ns, ...namespacesToCheck];
							}
						} else {
							namespacesToCheck = [ns];
						}

						const activeWorkspaceIds = new Set<string>();
						for (const checkNs of namespacesToCheck) {
							try {
								const userPods = await k8sContext.coreApi.listNamespacedPod({
									namespace: checkNs,
									labelSelector: `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.USER_SUB}=${userSub}`,
								});
								for (const pod of userPods.items || []) {
									const phase = pod.status?.phase;
									if (phase !== "Succeeded" && phase !== "Failed") {
										const wsId =
											pod.metadata?.labels?.[ANNOTATION_KEYS.WORKSPACE_ID];
										if (wsId) {
											activeWorkspaceIds.add(`${checkNs}/${wsId}`);
										}
									}
								}
							} catch (err) {
								if (checkNs === ns) {
									throw err;
								}
							}
						}
						if (activeWorkspaceIds.size >= maxWorkspaces) {
							throw new Error(
								`Forbidden: User "${userSub}" has reached the maximum allowed concurrent workspace limit (${maxWorkspaces}).`,
							);
						}
					}

					let resolvedSpec: PodCreateArgs;
					let resolvedAnnotations: Record<string, string> = {};
					let resolvedLabels: Record<string, string> = {};

					if (templateRef) {
						if (config.auth.enabled && !authCtx.isAdmin) {
							assertSafeNonAdminTemplateAnnotations(annotations, {
								allowWorkspaceName: true,
							});
							assertSafeNonAdminTemplateAnnotations(
								(
									topLevelOverrides as
										| { annotations?: Record<string, unknown> }
										| undefined
								)?.annotations,
								{ allowWorkspaceName: true },
							);
						}
						const resolved = await resolveTemplateSpec(
							k8sContext,
							templateRef,
							userSub,
							id,
						);
						resolvedSpec = resolved.spec as PodCreateArgs;
						assertNoReservedPodLabels(resolvedSpec.labels);
						resolvedAnnotations = {
							...resolved.annotations,
							[ANNOTATION_KEYS.TEMPLATE_REF]: templateRef,
							[ANNOTATION_KEYS.TEMPLATE_VERSION]: resolved.version,
						};
						resolvedLabels = sanitizeTemplatePodLabels(resolved.labels);
					} else if (spec) {
						if (config.auth.enabled && !authCtx.isAdmin) {
							assertSafeNonAdminTemplateAnnotations(annotations, {
								allowWorkspaceName: true,
							});
							assertSafeNonAdminTemplateAnnotations(
								(spec as { annotations?: Record<string, unknown> } | undefined)
									?.annotations,
								{ allowWorkspaceName: true },
							);
							assertSafeNonAdminTemplateAnnotations(
								(
									topLevelOverrides as
										| { annotations?: Record<string, unknown> }
										| undefined
								)?.annotations,
								{ allowWorkspaceName: true },
							);
						}
						const raw = JSON.stringify(spec);
						// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
						const VAR_USER = "${{user}}";
						// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
						const VAR_WORKSPACE_ID = "${{workspace_id}}";
						// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
						const VAR_WORKSPACE = "${{workspace}}";
						const interpolated = raw
							.replaceAll(VAR_USER, userSub)
							.replaceAll(VAR_WORKSPACE_ID, id)
							.replaceAll(VAR_WORKSPACE, id);
						resolvedSpec = PodSpecSchema.parse(
							parseSpecString(interpolated),
						) as PodCreateArgs;
						assertNoReservedPodLabels(resolvedSpec.labels);
						if (config.auth.enabled && !authCtx.isAdmin) {
							assertSafeNonAdminTemplateAnnotations(resolvedSpec.annotations, {
								allowWorkspaceName: true,
							});
						}

						if (annotations) {
							for (const [k, v] of Object.entries(
								sanitizeStringRecord(annotations),
							)) {
								resolvedAnnotations[k] = v
									.replaceAll(VAR_USER, userSub)
									.replaceAll(VAR_WORKSPACE_ID, id)
									.replaceAll(VAR_WORKSPACE, id);
							}
						}
						if (config.auth.enabled && !authCtx.isAdmin) {
							assertSafeNonAdminTemplateAnnotations(resolvedAnnotations, {
								allowWorkspaceName: true,
							});
						}
						if (labels) {
							for (const [k, v] of Object.entries(
								sanitizeStringRecord(labels),
							)) {
								resolvedLabels[k] = v
									.replaceAll(VAR_USER, userSub)
									.replaceAll(VAR_WORKSPACE_ID, id)
									.replaceAll(VAR_WORKSPACE, id);
							}
						}
					} else {
						throw new Error("Either templateRef or spec must be provided");
					}

					// Verify template role/scope authorization
					verifyTemplateAccessOrThrow(
						resolvedAnnotations,
						activeJwtPayload,
						authCtx.isAdmin,
						templateRef || "inline",
					);

					const mergedSpec = topLevelOverrides
						? (mergeTopLevel(resolvedSpec, topLevelOverrides) as PodCreateArgs)
						: resolvedSpec;

					if (
						containerOverrides &&
						containerOverrides.length > 0 &&
						mergedSpec.containers
					) {
						mergedSpec.containers = mergeContainersByName(
							mergedSpec.containers,
							containerOverrides,
						) as PodCreateArgs["containers"];
					}

					if (config.auth.enabled && !authCtx.isAdmin) {
						assertSafeNonAdminPodSpec(mergedSpec);
					}

					const mergedAnnotations: Record<string, string> = {
						...resolvedAnnotations,
						...sanitizeStringRecord(mergedSpec.annotations),
						...sanitizeStringRecord(annotations),
					};
					if (displayName) {
						mergedAnnotations[ANNOTATION_KEYS.WORKSPACE_NAME] = displayName;
					}
					const roleArn =
						mergedAnnotations[ANNOTATION_KEYS.IAM_ROLE_ARN]?.trim();

					let serviceAccountName = mergedSpec.serviceAccountName;
					if (!serviceAccountName && roleArn) {
						serviceAccountName = await provisionServiceAccount(
							k8sContext.coreApi,
							ns,
							id,
							roleArn,
							userSub,
						);
						mergedSpec.serviceAccountName = serviceAccountName;
					}

					const podName = toDns1123Label(`ws-${userSub}-${id}`);
					const mergedLabels = {
						...resolvedLabels,
						...sanitizeStringRecord(mergedSpec.labels),
						...sanitizeStringRecord(labels),
						[ANNOTATION_KEYS.TYPE]: "workspace",
						[ANNOTATION_KEYS.WORKSPACE_ID]: id,
						[ANNOTATION_KEYS.MANAGED_BY]: "nogoo9-spawner",
						[ANNOTATION_KEYS.USER_SUB]: userSub,
					};

					const finalPodArgs = applySpawnerAnnotations(
						mergedSpec,
						mergedAnnotations,
						context,
					);
					finalPodArgs.labels = {
						...(finalPodArgs.labels || {}),
						...mergedLabels,
					};
					finalPodArgs.annotations = {
						...mergedAnnotations,
						...(finalPodArgs.annotations || {}),
						[ANNOTATION_KEYS.USER_SUB]: userSub,
					};

					return createPodFromArgs(
						k8sContext.coreApi,
						ns,
						podName,
						finalPodArgs,
					);
				},
			);

			logger.info(
				"Successfully spawned workspace {id} (Pod: {podName}) in namespace {namespace}",
				{
					id,
					podName: createdPod.name,
					namespace: ns,
				},
			);

			return {
				content: [
					{
						type: "text" as const,
						text: `Successfully spawned workspace ${id} (Pod: ${createdPod.name})`,
					},
				],
				structuredContent: {
					id,
					status: "spawned",
					podName: createdPod.name,
					namespace: ns,
				},
			};
		} catch (err: any) {
			logger.error(
				"Failed to spawn workspace {id} in namespace {namespace}: {error}",
				{
					id,
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, {
				id,
				status: "Failed",
				podName: "",
			});
		}
	};
}

export function stopWorkspaceHandler(k8sContext: K8sContext) {
	return async ({
		id,
		namespace,
		jwtPayload,
	}: {
		id: string;
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool stop_workspace called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);
		try {
			const authCtx = verifyAuthAndGetContext(
				activeJwtPayload,
				"workspace:write",
			);
			assertValidWorkspaceId(id);
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			if (!res.items || res.items.length === 0) {
				throw new Error(
					`Workspace ${id} not found or access denied in namespace ${ns}`,
				);
			}

			for (const pod of res.items) {
				const podName = pod.metadata?.name;
				if (podName) {
					logger.info(
						"Deleting workspace pod {podName} for workspace ID {id} in namespace {namespace}",
						{ podName, id, namespace: ns },
					);
					try {
						await k8sContext.coreApi.deleteNamespacedPod({
							name: podName,
							namespace: ns,
						});
					} catch (delErr) {
						if (!isNotFound(delErr)) {
							throw delErr;
						}
					}
				}
			}

			logger.info(
				"Successfully stopped workspace {id} in namespace {namespace}",
				{
					id,
					namespace: ns,
				},
			);

			return {
				content: [
					{
						type: "text" as const,
						text: `Stopped workspace ${id}`,
					},
				],
				structuredContent: {
					id,
					status: "stopped",
				},
			};
		} catch (err: any) {
			logger.error(
				"Failed to stop workspace {id} in namespace {namespace}: {error}",
				{
					id,
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, { id, status: "Failed" });
		}
	};
}

export function getWorkspaceHandler(k8sContext: K8sContext) {
	return async ({
		id,
		namespace,
		jwtPayload,
	}: {
		id: string;
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool get_workspace called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);
		try {
			const authCtx = verifyAuthAndGetContext(activeJwtPayload, "read");
			assertValidWorkspaceId(id);
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			if (!res.items || res.items.length === 0) {
				throw new Error(
					`Workspace ${id} not found or access denied in namespace ${ns}`,
				);
			}

			const { activePod, isTransitioning } = await reconcileUpgradeTransition(
				k8sContext,
				ns,
				res.items,
			);
			const details = await buildWorkspaceDetails(
				k8sContext,
				id,
				activePod,
				isTransitioning,
			);

			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(details, null, 2),
					},
				],
				structuredContent: details,
			};
		} catch (err: any) {
			logger.error(
				"Failed to get workspace {id} in namespace {namespace}: {error}",
				{
					id,
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, { id, status: "NotFound" });
		}
	};
}

export function getWorkspaceEventsHandler(k8sContext: K8sContext) {
	return async ({
		id,
		namespace,
		jwtPayload,
	}: {
		id: string;
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool get_workspace_events called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);
		try {
			const authCtx = verifyAuthAndGetContext(activeJwtPayload, "read");
			assertValidWorkspaceId(id);
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			if (!res.items || res.items.length === 0) {
				throw new Error(
					`Workspace ${id} not found or access denied in namespace ${ns}`,
				);
			}

			const podNames = res.items
				.map((p) => p.metadata?.name)
				.filter(Boolean) as string[];

			const fieldSelector =
				podNames.length === 1
					? `involvedObject.name=${podNames[0]}`
					: undefined;

			const eventsRes = await k8sContext.coreApi.listNamespacedEvent({
				namespace: ns,
				fieldSelector,
			});

			const events = (eventsRes.items || [])
				.filter((e) =>
					Boolean(
						e.involvedObject?.name && podNames.includes(e.involvedObject.name),
					),
				)
				.map((e) => ({
					type: e.type || "Normal",
					reason: e.reason || "",
					message: e.message || "",
					timestamp: toIsoString(
						e.lastTimestamp || e.eventTime || e.firstTimestamp,
					),
					podName: e.involvedObject?.name,
				}))
				.sort((a, b) => {
					const tA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
					const tB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
					return tB - tA;
				});

			return {
				content: [
					{
						type: "text" as const,
						text: JSON.stringify(events, null, 2),
					},
				],
				structuredContent: { events },
			};
		} catch (err: any) {
			logger.error(
				"Failed to get workspace events for {id} in namespace {namespace}: {error}",
				{
					id,
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, { events: [] });
		}
	};
}

export function upgradeWorkspaceHandler(k8sContext: K8sContext) {
	return async ({
		id,
		namespace,
		jwtPayload,
	}: {
		id: string;
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool upgrade_workspace called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);
		try {
			const authCtx = verifyAuthAndGetContext(
				activeJwtPayload,
				"workspace:write",
			);
			assertValidWorkspaceId(id);
			const result = await upgradeWorkspaceInner(
				k8sContext,
				id,
				ns,
				authCtx.userSub,
				authCtx.isAdmin,
				activeJwtPayload,
			);
			return {
				content: [
					{
						type: "text" as const,
						text: `Successfully upgraded workspace ${id} (Pod: ${result.podName})`,
					},
				],
				structuredContent: {
					id,
					status: "upgrading",
					podName: result.podName,
				},
			};
		} catch (err: any) {
			logger.error(
				"Failed to upgrade workspace {id} in namespace {namespace}: {error}",
				{
					id,
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, { id, status: "Failed" });
		}
	};
}

export function upgradeAllWorkspacesHandler(k8sContext: K8sContext) {
	return async ({
		namespace,
		jwtPayload,
	}: {
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info("Tool upgrade_all_workspaces called in namespace {namespace}", {
			namespace: ns,
		});
		try {
			const authCtx = verifyAuthAndGetContext(
				activeJwtPayload,
				"workspace:write",
			);
			if (config.auth.enabled && !authCtx.isAdmin) {
				throw new Error(
					"Forbidden: Only admin users can upgrade all workspaces",
				);
			}
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			// Group pods by workspace ID first so multi-pod workspaces trigger once cleanly
			const podsByWorkspace = new Map<string, any[]>();
			for (const pod of res.items ?? []) {
				const wsId = pod.metadata?.labels?.[ANNOTATION_KEYS.WORKSPACE_ID];
				if (wsId) {
					if (!podsByWorkspace.has(wsId)) {
						podsByWorkspace.set(wsId, []);
					}
					podsByWorkspace.get(wsId)!.push(pod);
				}
			}

			const outdated: Array<{ id: string }> = [];
			for (const [wsId, pods] of podsByWorkspace.entries()) {
				const { activePod } = await reconcileUpgradeTransition(
					k8sContext,
					ns,
					pods,
				);
				const ann = activePod?.metadata?.annotations ?? {};
				const templateRef = ann[ANNOTATION_KEYS.TEMPLATE_REF];
				if (!templateRef) continue;
				const templateVersion =
					ann[ANNOTATION_KEYS.TEMPLATE_VERSION] || "1.0.0";
				const latestTemplateVersion = await getTemplateLatestVersion(
					k8sContext,
					templateRef,
				);
				if (
					latestTemplateVersion &&
					templateVersion !== latestTemplateVersion
				) {
					outdated.push({ id: wsId });
				}
			}

			logger.info("Found {count} outdated workspaces to upgrade", {
				count: outdated.length,
			});

			const upgradedList: string[] = [];
			const upgradedPodsList: Array<{ id: string; podName: string }> = [];
			const failedList: Array<{ id: string; error: string }> = [];

			for (const ws of outdated) {
				try {
					const result = await upgradeWorkspaceInner(
						k8sContext,
						ws.id,
						ns,
						authCtx.userSub,
						authCtx.isAdmin,
						activeJwtPayload,
					);
					upgradedList.push(ws.id);
					upgradedPodsList.push({ id: ws.id, podName: result.podName });
				} catch (err: any) {
					failedList.push({ id: ws.id, error: err.message || String(err) });
				}
			}

			return {
				content: [
					{
						type: "text" as const,
						text: `Upgraded ${upgradedList.length} workspaces. Failed ${failedList.length} upgrades.`,
					},
				],
				structuredContent: {
					upgraded: upgradedList,
					failed: failedList,
					upgradedPods: upgradedPodsList,
				},
			};
		} catch (err: any) {
			logger.error(
				"Failed to upgrade all workspaces in namespace {namespace}: {error}",
				{
					namespace: ns,
					error: err,
				},
			);
			return errorResult(k8sContext.kc, err, { upgraded: [], failed: [] });
		}
	};
}

export function runAgentInWorkspaceHandler(k8sContext: K8sContext) {
	return async ({
		id,
		command,
		namespace,
		jwtPayload,
	}: {
		id: string;
		command: string[];
		namespace?: string;
		jwtPayload?: Record<string, unknown>;
	}) => {
		const ns = resolveNamespace(
			namespace,
			config.k8s.mode,
			config.k8s.namespace,
		);
		const activeJwtPayload = resolveActiveJwt(jwtPayload);
		logger.info(
			"Tool run_agent_in_workspace called for workspace ID {id} in namespace {namespace}",
			{
				id,
				namespace: ns,
			},
		);

		try {
			const authCtx = verifyAuthAndGetContext(
				activeJwtPayload,
				"workspace:write",
			);
			assertValidWorkspaceId(id);
			const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace,${ANNOTATION_KEYS.WORKSPACE_ID}=${id}${authCtx.subFilter}`;

			const res = await k8sContext.coreApi.listNamespacedPod({
				namespace: ns,
				labelSelector,
			});

			if (!res.items || res.items.length === 0) {
				throw new Error(
					`Workspace ${id} not found or access denied in namespace ${ns}`,
				);
			}

			const pod = res.items[0];
			const podName = pod.metadata?.name;
			if (!podName) {
				throw new Error(`Workspace pod for ${id} has no name`);
			}

			const exec = new (await import("@kubernetes/client-node")).Exec(
				k8sContext.kc,
			);
			const stdoutStream = new (await import("node:stream")).PassThrough();
			const stderrStream = new (await import("node:stream")).PassThrough();

			let stdoutText = "";
			let stderrText = "";

			stdoutStream.on("data", (chunk) => {
				stdoutText += chunk.toString();
			});
			stderrStream.on("data", (chunk) => {
				stderrText += chunk.toString();
			});

			await new Promise<void>((resolve, reject) => {
				exec
					.exec(
						ns,
						podName,
						"agent",
						command,
						stdoutStream,
						stderrStream,
						null,
						false,
					)
					.then((ws) => {
						ws.on("close", () => resolve());
						ws.on("error", (err: any) => reject(err));
					})
					.catch(reject);
			});

			logger.info("Successfully executed agent command in workspace {id}", {
				id,
			});

			return {
				content: [
					{
						type: "text" as const,
						text: stdoutText || stderrText || "Command executed successfully",
					},
				],
				structuredContent: {
					stdout: stdoutText,
					stderr: stderrText,
				},
			};
		} catch (err: any) {
			logger.error("Failed to run agent command in workspace {id}: {error}", {
				id,
				error: err,
			});
			return errorResult(k8sContext.kc, err, { stdout: "", stderr: "" });
		}
	};
}
