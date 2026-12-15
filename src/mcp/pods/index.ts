import type * as k8s from "@kubernetes/client-node";
import { Observable } from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	assertNoReservedPodLabels,
	assertSafeNonAdminPodSpec,
	createPodFromArgs,
	DEFAULT_NAMESPACE,
	errorResult,
	extractUserIdentity,
	getAccessibleNamespaces,
	isAdminUser,
	type K8sContext,
	MODE,
	type PodCreateArgs,
	PodSpecSchema,
	podToSummary,
	resolveNamespace,
	verifyAccessOrThrow,
} from "~/k8s/index.js";
import {
	assertNoReservedPodAnnotations,
	assertSafeNonAdminPodPatch,
	resolveActiveJwt,
} from "~/mcp/shared.js";

const logger = getLogger(["nogoo9", "mcp-pods"]);

export const ListPodsOutputSchema = z.object({
	pods: z.array(
		z.object({
			name: z.string(),
			namespace: z.string(),
			phase: z.string(),
			ready: z.number().int(),
			total: z.number().int(),
			restarts: z.number().int(),
			podIP: z.string(),
			node: z.string(),
			labels: z.record(z.string(), z.string()),
			annotations: z.record(z.string(), z.string()),
		}),
	),
	unmanagedCount: z.number().int().optional(),
});

export const GetPodOutputSchema = z.object({
	pod: z.record(z.string(), z.unknown()),
});

export const CreatePodOutputSchema = z.object({
	name: z.string(),
	namespace: z.string(),
});

export const DeletePodOutputSchema = z.object({
	name: z.string(),
	namespace: z.string(),
});

export const PatchPodOutputSchema = z.object({
	name: z.string(),
	namespace: z.string(),
	resourceVersion: z.string(),
});

export const GetPodLogsOutputSchema = z.object({
	logs: z.string(),
});

export const ListNamespacesOutputSchema = z.object({
	namespaces: z.array(z.string()),
});

export const ListRegistryImagesOutputSchema = z.object({
	images: z.array(z.string()),
	registry: z.string(),
});

// ─── Tool registration ────────────────────────────────────────────────────────

const APP_URI = "ui://nogoo9/app";
const UI_META = { ui: { resourceUri: APP_URI } } as const;
const MANAGED_BY_VALUE = "nogoo9-spawner";

const nsParam = z
	.string()
	.optional()
	.describe(
		`Namespace (defaults to "${DEFAULT_NAMESPACE}"${MODE === "namespaced" ? "; locked — namespaced mode ignores this" : ""})`,
	);

/**
 * Checks whether a pod is managed by this server (has the managed-by label).
 * Returns true if managed-only mode is off, or if the pod has the label.
 */
function isManagedPod(pod: {
	metadata?: { labels?: Record<string, string> };
}): boolean {
	if (!config.k8s.managedOnly) return true;
	return (
		pod.metadata?.labels?.[ANNOTATION_KEYS.MANAGED_BY] === MANAGED_BY_VALUE
	);
}

/**
 * Registers core Kubernetes pod management tools with the MCP server.
 * Registered tools:
 * - `list_pods`: Lists pods with optional label/field selectors.
 * - `get_pod`: Retrieves full JSON configuration details for a specific pod.
 * - `create_pod`: Provisions and launches a pod from raw parameters.
 * - `delete_pod`: Terminates a pod with optional grace period.
 * - `patch_pod`: Applies a strategic merge patch to a pod.
 * - `get_pod_logs`: Retrieves container logs.
 * - `list_namespaces`: Lists accessible namespaces.
 * - `list_registry_images`: Lists images in the configured local registry.
 *
 * @param server The MCP Server instance to register the tools on.
 * @param k8sContext Active Kubernetes API client context.
 * @param enabledTools List of tool names that are allowed/enabled to be registered.
 */
export function registerPodTools(
	server: McpServer,
	k8sContext: K8sContext,
	enabledTools: string[],
): void {
	if (enabledTools.includes("list_pods")) {
		registerAppTool(
			server,
			"list_pods",
			{
				description:
					"List pods in a namespace with optional label/field selectors",
				inputSchema: {
					namespace: nsParam,
					labelSelector: z
						.string()
						.optional()
						.describe('e.g. "app=my-app,env=prod"'),
					fieldSelector: z
						.string()
						.optional()
						.describe('e.g. "status.phase=Running"'),
					limit: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("Maximum results"),
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: ListPodsOutputSchema.shape,
				_meta: UI_META,
			},
			async ({
				namespace,
				labelSelector,
				fieldSelector,
				limit,
				jwtPayload,
			}) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ pods: [] },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "read");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, { pods: [] });
					}
				}
				logger.info(
					"Tool list_pods called for namespace {namespace} (labelSelector: {labelSelector}, fieldSelector: {fieldSelector})",
					{
						namespace: ns,
						labelSelector,
						fieldSelector,
						limit,
					},
				);
				let actualLabelSelector = labelSelector || "";
				// Managed-only mode: filter to pods managed by this server (no bypass, not even admin)
				if (config.k8s.managedOnly) {
					const managedFilter = `${ANNOTATION_KEYS.MANAGED_BY}=${MANAGED_BY_VALUE}`;
					actualLabelSelector = actualLabelSelector
						? `${actualLabelSelector},${managedFilter}`
						: managedFilter;
				}
				if (authEnabled && !isAdmin) {
					if (actualLabelSelector) {
						actualLabelSelector += `,nogoo9/user-sub=${sub}`;
					} else {
						actualLabelSelector = `nogoo9/user-sub=${sub}`;
					}
				}
				try {
					// Fetch managed pods
					const res = await k8sContext.coreApi.listNamespacedPod({
						namespace: ns,
						fieldSelector,
						labelSelector: actualLabelSelector || undefined,
						limit,
					});
					const summaries = res.items.map(podToSummary);

					// Count unmanaged pods when managed-only mode is active
					let unmanagedCount: number | undefined;
					if (config.k8s.managedOnly) {
						try {
							const allRes = await k8sContext.coreApi.listNamespacedPod({
								namespace: ns,
							});
							unmanagedCount = (allRes.items ?? []).filter(
								(p) =>
									p.metadata?.labels?.[ANNOTATION_KEYS.MANAGED_BY] !==
									MANAGED_BY_VALUE,
							).length;
						} catch {
							// If we can't count, that's fine — just omit
						}
					}

					logger.debug("Successfully listed {count} pods", {
						count: summaries.length,
					});
					if (!summaries.length)
						return {
							content: [
								{
									type: "text" as const,
									text: unmanagedCount
										? `(no managed pods; ${unmanagedCount} unmanaged pods in namespace)`
										: "(no pods)",
								},
							],
							structuredContent: { pods: [], unmanagedCount },
						};
					const rows = summaries.map(
						(p) =>
							`${p.name}\t${p.phase}\t${p.ready}/${p.total}\t${p.restarts}\t${p.podIP || "-"}\t${p.node || "-"}`,
					);
					const footer = unmanagedCount
						? `\n(${unmanagedCount} unmanaged pods not shown)`
						: "";
					return {
						content: [
							{
								type: "text" as const,
								text:
									["NAME\tPHASE\tREADY\tRESTARTS\tPOD-IP\tNODE", ...rows].join(
										"\n",
									) + footer,
							},
						],
						structuredContent: { pods: summaries, unmanagedCount },
					};
				} catch (err) {
					logger.error(
						"Failed to list pods in namespace {namespace}: {error}",
						{
							namespace: ns,
							error: err,
						},
					);
					return errorResult(k8sContext.kc, err, { pods: [] });
				}
			},
		);
	}

	if (enabledTools.includes("get_pod")) {
		registerAppTool(
			server,
			"get_pod",
			{
				description: "Get full details of a specific pod as JSON",
				inputSchema: {
					name: z.string().describe("Pod name"),
					namespace: nsParam,
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: GetPodOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ name, namespace, jwtPayload }) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ pod: {} },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "read");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, { pod: {} });
					}
				}
				logger.info(
					"Tool get_pod called for pod {name} in namespace {namespace}",
					{
						name,
						namespace: ns,
					},
				);
				try {
					const body = await k8sContext.coreApi.readNamespacedPod({
						name,
						namespace: ns,
					});
					if (!isManagedPod(body)) {
						throw new Error(`Pod ${name} not found or access denied`);
					}
					if (authEnabled && !isAdmin) {
						const podSub = body.metadata?.labels?.["nogoo9/user-sub"];
						if (podSub !== sub) {
							throw new Error(`Pod ${name} not found or access denied`);
						}
					}
					logger.debug("Successfully retrieved details for pod {name}", {
						name,
					});
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify(body, null, 2),
							},
						],
						structuredContent: {
							pod: JSON.parse(JSON.stringify(body)) as Record<string, unknown>,
						},
					};
				} catch (err) {
					logger.error("Failed to get pod {name} details: {error}", {
						name,
						error: err,
					});
					return errorResult(k8sContext.kc, err, { pod: {} });
				}
			},
		);
	}

	if (enabledTools.includes("create_pod")) {
		registerAppTool(
			server,
			"create_pod",
			{
				description: "Create a new pod with a comprehensive spec",
				inputSchema: {
					name: z.string().describe("Pod name"),
					namespace: nsParam,
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
					...PodSpecSchema.shape,
				},
				outputSchema: CreatePodOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ name, namespace, jwtPayload, ...specArgs }) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ name: "", namespace: "" },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "workspace:write");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, { name: "", namespace: "" });
					}
				}
				logger.info(
					"Tool create_pod called for pod {name} in namespace {namespace}",
					{
						name,
						namespace: ns,
					},
				);
				try {
					assertNoReservedPodLabels(specArgs.labels);
					assertNoReservedPodAnnotations(specArgs.annotations, {
						allowWorkspaceName: true,
					});
					if (authEnabled && !isAdmin) {
						assertSafeNonAdminPodSpec(specArgs as PodCreateArgs);
					}
					const finalSpecArgs = {
						...specArgs,
						labels: {
							...(specArgs.labels || {}),
							[ANNOTATION_KEYS.MANAGED_BY]: MANAGED_BY_VALUE,
							...(authEnabled ? { "nogoo9/user-sub": sub } : {}),
						},
						annotations: {
							...(specArgs.annotations || {}),
							...(authEnabled ? { "nogoo9/user-sub": sub } : {}),
						},
					};
					const result = await createPodFromArgs(
						k8sContext.coreApi,
						ns,
						name,
						finalSpecArgs as PodCreateArgs,
					);
					logger.info(
						"Successfully created pod {name} in namespace {namespace}",
						{
							name: result.name,
							namespace: result.namespace,
						},
					);
					return {
						content: [{ type: "text" as const, text: result.text }],
						structuredContent: {
							name: result.name,
							namespace: result.namespace,
						},
					};
				} catch (err) {
					logger.error(
						"Failed to create pod {name} in namespace {namespace}: {error}",
						{
							name,
							namespace: ns,
							error: err,
						},
					);
					return errorResult(k8sContext.kc, err, { name: "", namespace: "" });
				}
			},
		);
	}

	if (enabledTools.includes("delete_pod")) {
		registerAppTool(
			server,
			"delete_pod",
			{
				description: "Delete a pod",
				inputSchema: {
					name: z.string().describe("Pod name"),
					namespace: nsParam,
					gracePeriodSeconds: z
						.number()
						.int()
						.nonnegative()
						.optional()
						.describe("0 for immediate"),
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: DeletePodOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ name, namespace, gracePeriodSeconds, jwtPayload }) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ name: "", namespace: "" },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "workspace:write");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, { name: "", namespace: "" });
					}
				}
				logger.info(
					"Tool delete_pod called for pod {name} in namespace {namespace} (gracePeriodSeconds: {gracePeriodSeconds})",
					{
						name,
						namespace: ns,
						gracePeriodSeconds,
					},
				);
				try {
					// Only fetch pod when access checks are needed
					if (config.k8s.managedOnly || (authEnabled && !isAdmin)) {
						const pod = await k8sContext.coreApi.readNamespacedPod({
							name,
							namespace: ns,
						});
						if (!isManagedPod(pod)) {
							throw new Error(`Pod ${name} not found or access denied`);
						}
						if (authEnabled && !isAdmin) {
							if (pod.metadata?.labels?.["nogoo9/user-sub"] !== sub) {
								throw new Error(`Pod ${name} not found or access denied`);
							}
						}
					}
					await k8sContext.coreApi.deleteNamespacedPod({
						name,
						namespace: ns,
						gracePeriodSeconds,
					});
					logger.info(
						"Successfully deleted pod {name} from namespace {namespace}",
						{
							name,
							namespace: ns,
						},
					);
					return {
						content: [
							{
								type: "text" as const,
								text: `Deleted pod ${name} from namespace ${ns}`,
							},
						],
						structuredContent: { name, namespace: ns },
					};
				} catch (err) {
					logger.error(
						"Failed to delete pod {name} from namespace {namespace}: {error}",
						{
							name,
							namespace: ns,
							error: err,
						},
					);
					return errorResult(k8sContext.kc, err, { name: "", namespace: "" });
				}
			},
		);
	}

	if (enabledTools.includes("patch_pod")) {
		registerAppTool(
			server,
			"patch_pod",
			{
				description:
					"Patch a pod using strategic merge patch. Labels, annotations, and container resource limits/requests can be changed.",
				inputSchema: {
					name: z.string().describe("Pod name"),
					namespace: nsParam,
					patch: z
						.record(z.string(), z.unknown())
						.describe("Strategic merge patch body"),
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: PatchPodOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ name, namespace, patch, jwtPayload }) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{
								name: "",
								namespace: "",
								resourceVersion: "",
							},
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "workspace:write");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, {
							name: "",
							namespace: "",
							resourceVersion: "",
						});
					}
				}
				logger.info(
					"Tool patch_pod called for pod {name} in namespace {namespace}",
					{
						name,
						namespace: ns,
					},
				);
				try {
					const patchMetadata = (
						patch as
							| {
									metadata?: {
										labels?: Record<string, unknown>;
										annotations?: Record<string, unknown>;
									};
							  }
							| undefined
					)?.metadata;
					assertNoReservedPodLabels(patchMetadata?.labels);
					assertNoReservedPodAnnotations(patchMetadata?.annotations, {
						allowWorkspaceName: true,
					});
					if (authEnabled && !isAdmin) {
						assertSafeNonAdminPodPatch(patch);
					}
					// Only fetch pod when access checks are needed
					if (config.k8s.managedOnly || (authEnabled && !isAdmin)) {
						const podForCheck = await k8sContext.coreApi.readNamespacedPod({
							name,
							namespace: ns,
						});
						if (!isManagedPod(podForCheck)) {
							throw new Error(`Pod ${name} not found or access denied`);
						}
						if (authEnabled && !isAdmin) {
							if (podForCheck.metadata?.labels?.["nogoo9/user-sub"] !== sub) {
								throw new Error(`Pod ${name} not found or access denied`);
							}
						}
					}
					const options = {
						middleware: [
							{
								pre: (context: k8s.RequestContext) => {
									context.setHeaderParam(
										"Content-Type",
										"application/strategic-merge-patch+json",
									);
									return new Observable(Promise.resolve(context));
								},
								post: (context: k8s.ResponseContext) => {
									return new Observable(Promise.resolve(context));
								},
							},
						],
					};
					const body = await k8sContext.coreApi.patchNamespacedPod(
						{
							name,
							namespace: ns,
							body: patch,
						},
						options,
					);
					const podName = body.metadata?.name ?? name;
					const rv = body.metadata?.resourceVersion ?? "";
					logger.info(
						"Successfully patched pod {name} (resourceVersion: {resourceVersion})",
						{
							name: podName,
							resourceVersion: rv,
						},
					);
					return {
						content: [
							{
								type: "text" as const,
								text: `Patched pod ${podName} (resourceVersion: ${rv})`,
							},
						],
						structuredContent: {
							name: podName,
							namespace: ns,
							resourceVersion: rv,
						},
					};
				} catch (err) {
					logger.error(
						"Failed to patch pod {name} in namespace {namespace}: {error}",
						{
							name,
							namespace: ns,
							error: err,
						},
					);
					return errorResult(k8sContext.kc, err, {
						name: "",
						namespace: "",
						resourceVersion: "",
					});
				}
			},
		);
	}

	if (enabledTools.includes("get_pod_logs")) {
		registerAppTool(
			server,
			"get_pod_logs",
			{
				description: "Retrieve logs from a pod container",
				inputSchema: {
					name: z.string().describe("Pod name"),
					namespace: nsParam,
					container: z
						.string()
						.optional()
						.describe("Container name (required for multi-container pods)"),
					tailLines: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("Last N lines"),
					sinceSeconds: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("Logs from last N seconds"),
					limitBytes: z
						.number()
						.int()
						.positive()
						.optional()
						.describe("Limit bytes"),
					timestamps: z
						.boolean()
						.optional()
						.describe("Prefix with RFC3339 timestamp"),
					previous: z
						.boolean()
						.optional()
						.describe("Logs from previous container instance"),
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: GetPodLogsOutputSchema.shape,
				_meta: UI_META,
			},
			async ({
				name,
				namespace,
				container,
				tailLines,
				sinceSeconds,
				limitBytes,
				timestamps,
				previous,
				jwtPayload,
			}) => {
				const ns = resolveNamespace(
					namespace,
					config.k8s.mode,
					config.k8s.namespace,
				);
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				let sub = "";
				let isAdmin = false;
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ logs: "" },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "read");
						sub = extractUserIdentity(
							activeJwtPayload,
							config.auth.subJsonPath,
						);
						isAdmin = isAdminUser(activeJwtPayload);
					} catch (err) {
						return errorResult(k8sContext.kc, err, { logs: "" });
					}
				}
				logger.info(
					"Tool get_pod_logs called for pod {name} (container: {container}) in namespace {namespace}",
					{
						name,
						container,
						namespace: ns,
					},
				);
				try {
					let resolvedContainer = container;
					let pod: any = null;

					// Always fetch pod for managed-by check (and optionally user-sub)
					if (config.k8s.managedOnly || (authEnabled && !isAdmin)) {
						pod = await k8sContext.coreApi.readNamespacedPod({
							name,
							namespace: ns,
						});
						if (!isManagedPod(pod)) {
							throw new Error(`Pod ${name} not found or access denied`);
						}
						if (authEnabled && !isAdmin) {
							if (pod.metadata?.labels?.["nogoo9/user-sub"] !== sub) {
								throw new Error(`Pod ${name} not found or access denied`);
							}
						}
					}

					if (!resolvedContainer) {
						if (!pod) {
							pod = await k8sContext.coreApi.readNamespacedPod({
								name,
								namespace: ns,
							});
						}
						const containersList = pod.spec?.containers || [];
						const containerNames = containersList.map((c: any) => c.name);
						if (containerNames.includes("agent")) {
							resolvedContainer = "agent";
						} else if (containerNames.length > 0) {
							resolvedContainer = containerNames[0];
						}
					}

					const logs = await k8sContext.coreApi.readNamespacedPodLog({
						name,
						namespace: ns,
						container: resolvedContainer,
						follow: false,
						limitBytes,
						previous: previous ?? false,
						sinceSeconds,
						tailLines,
						timestamps: timestamps ?? false,
					});
					logger.debug(
						"Successfully retrieved logs for pod {name} (container: {container})",
						{ name, container: resolvedContainer },
					);
					return {
						content: [
							{
								type: "text" as const,
								text: logs || "(no logs)",
							},
						],
						structuredContent: { logs: logs || "" },
					};
				} catch (err) {
					logger.error("Failed to get logs for pod {name}: {error}", {
						name,
						error: err,
					});
					return errorResult(k8sContext.kc, err, { logs: "" });
				}
			},
		);
	}

	if (enabledTools.includes("list_namespaces")) {
		registerAppTool(
			server,
			"list_namespaces",
			{
				description: "List namespaces this server has pod access to",
				inputSchema: {
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: ListNamespacesOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ jwtPayload }) => {
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ namespaces: [] },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "read");
					} catch (err) {
						return errorResult(k8sContext.kc, err, { namespaces: [] });
					}
				}
				logger.info("Tool list_namespaces called");
				try {
					const namespaces = await getAccessibleNamespaces(
						k8sContext.coreApi,
						config.k8s.mode,
						config.k8s.namespace,
					);
					logger.debug("Found {count} accessible namespaces", {
						count: namespaces.length,
					});
					if (!namespaces.length)
						return {
							content: [
								{
									type: "text" as const,
									text: "(no accessible namespaces)",
								},
							],
							structuredContent: { namespaces: [] },
						};
					return {
						content: [
							{
								type: "text" as const,
								text: ["NAME", ...namespaces].join("\n"),
							},
						],
						structuredContent: { namespaces },
					};
				} catch (err) {
					logger.error("Failed to list accessible namespaces: {error}", {
						error: err,
					});
					return errorResult(k8sContext.kc, err, { namespaces: [] });
				}
			},
		);
	}

	const initialRegistryUrl = config.k8s.registryUrl;
	if (enabledTools.includes("list_registry_images")) {
		registerAppTool(
			server,
			"list_registry_images",
			{
				description: initialRegistryUrl
					? `List images available in the configured registry (${initialRegistryUrl})`
					: "List images available in the registry (set REGISTRY_URL env var to configure)",
				inputSchema: {
					repository: z
						.string()
						.optional()
						.describe("Filter by repository name prefix"),
					jwtPayload: z.record(z.string(), z.unknown()).optional(),
				},
				outputSchema: ListRegistryImagesOutputSchema.shape,
				_meta: UI_META,
			},
			async ({ repository, jwtPayload }) => {
				const registryUrl = config.k8s.registryUrl;
				const authEnabled = config.auth.enabled;
				const activeJwtPayload = resolveActiveJwt(jwtPayload);
				if (authEnabled) {
					if (!activeJwtPayload) {
						return errorResult(
							k8sContext.kc,
							new Error("Unauthorized: jwtPayload required"),
							{ images: [], registry: "" },
						);
					}
					try {
						verifyAccessOrThrow(activeJwtPayload, "read");
					} catch (err) {
						return errorResult(k8sContext.kc, err, {
							images: [],
							registry: "",
						});
					}
				}
				logger.info(
					"Tool list_registry_images called (repository filter: {repository}, registryUrl: {registryUrl})",
					{
						repository,
						registryUrl,
					},
				);
				if (!registryUrl) {
					logger.warn(
						"No registry URL configured; returning empty list of images",
					);
					return {
						content: [
							{
								type: "text" as const,
								text: "No registry configured. Set REGISTRY_URL env var (e.g. http://nogoo9-registry.localhost:5001).",
							},
						],
						structuredContent: { images: [], registry: "" },
					};
				}
				try {
					const catRes = await fetch(`${registryUrl}/v2/_catalog`);
					if (!catRes.ok)
						throw new Error(`Registry catalog returned ${catRes.status}`);
					const { repositories } = (await catRes.json()) as {
						repositories: string[];
					};
					const repos = repository
						? repositories.filter((r) => r.startsWith(repository))
						: repositories;
					const images: string[] = [];
					const registryHost = registryUrl.replace(/^https?:\/\//, "");
					await Promise.all(
						repos.map(async (repo) => {
							try {
								const tagsRes = await fetch(
									`${registryUrl}/v2/${repo}/tags/list`,
								);
								if (!tagsRes.ok) return;
								const { tags } = (await tagsRes.json()) as {
									tags: string[] | null;
								};
								if (tags) {
									for (const tag of tags)
										images.push(`${registryHost}/${repo}:${tag}`);
								}
							} catch {
								/* skip repos that fail */
							}
						}),
					);
					images.sort();
					logger.debug(
						"Successfully retrieved {count} registry images from {registryHost}",
						{
							count: images.length,
							registryHost,
						},
					);
					const text = images.length
						? images.join("\n")
						: `(no images found in ${registryHost})`;
					return {
						content: [{ type: "text" as const, text }],
						structuredContent: { images, registry: registryHost },
					};
				} catch (err) {
					logger.error(
						"Failed to list registry images from {registryUrl}: {error}",
						{
							registryUrl,
							error: err,
						},
					);
					return errorResult(k8sContext.kc, err, { images: [], registry: "" });
				}
			},
		);
	}
}
