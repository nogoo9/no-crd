import * as k8s from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import { config } from "~/config/index.js";
import { type K8sContext, makeApiClient } from "./client.js";
import { getK8sError } from "./errors.js";

const logger = getLogger(["nogoo9", "permissions"]);

export interface RbacPermission {
	verb: string;
	resource: string;
	subresource?: string;
}

export const REQUIRED_PERMISSIONS: Record<string, RbacPermission[]> = {
	list_pods: [{ verb: "list", resource: "pods" }],
	get_pod: [{ verb: "get", resource: "pods" }],
	create_pod: [{ verb: "create", resource: "pods" }],
	delete_pod: [
		{ verb: "get", resource: "pods" },
		{ verb: "delete", resource: "pods" },
	],
	patch_pod: [
		{ verb: "get", resource: "pods" },
		{ verb: "patch", resource: "pods" },
	],
	get_pod_logs: [
		{ verb: "get", resource: "pods" },
		{ verb: "get", resource: "pods", subresource: "log" },
	],
	list_namespaces: [{ verb: "list", resource: "namespaces" }],
	create_template: [{ verb: "create", resource: "configmaps" }],
	update_template: [{ verb: "update", resource: "configmaps" }],
	delete_template: [{ verb: "delete", resource: "configmaps" }],
	create_pod_from_template: [
		{ verb: "get", resource: "configmaps" },
		{ verb: "create", resource: "pods" },
	],
	list_workspaces: [{ verb: "list", resource: "pods" }],
	spawn_workspace: [
		{ verb: "list", resource: "pods" },
		{ verb: "create", resource: "pods" },
	],
	stop_workspace: [
		{ verb: "list", resource: "pods" },
		{ verb: "delete", resource: "pods" },
	],
	get_workspace: [{ verb: "list", resource: "pods" }],
	get_workspace_events: [
		{ verb: "list", resource: "pods" },
		{ verb: "list", resource: "events" },
	],
	upgrade_workspace: [
		{ verb: "list", resource: "pods" },
		{ verb: "get", resource: "pods" },
		{ verb: "patch", resource: "pods" },
		{ verb: "delete", resource: "pods" },
		{ verb: "create", resource: "pods" },
	],
	upgrade_all_workspaces: [
		{ verb: "list", resource: "pods" },
		{ verb: "get", resource: "pods" },
		{ verb: "patch", resource: "pods" },
		{ verb: "delete", resource: "pods" },
		{ verb: "create", resource: "pods" },
	],
};

export interface PermissionReport {
	configuredFlags: {
		mode: string;
		namespace: string;
	};
	permissions: Record<string, Record<string, boolean>>;
	enabledTools: string[];
	disabledTools: string[];
}

export const PERMISSION_CACHE_TTL_MS = 300_000; // 5 minutes

interface CachedPermissionEntry {
	report: PermissionReport;
	expiresAt: number;
}

const permissionCache = new Map<string, CachedPermissionEntry>();
const inflightEvaluations = new Map<string, Promise<PermissionReport>>();

function getCacheKey(namespace: string, mode: string): string {
	return JSON.stringify([namespace, mode]);
}

function getPermissionResourceKey(p: RbacPermission): string {
	return p.subresource ? `${p.resource}/${p.subresource}` : p.resource;
}

/**
 * Clears the cached permission reports and in-flight evaluations.
 * Intended for use in tests and explicit cache invalidation.
 */
export function clearPermissionCache(): void {
	permissionCache.clear();
	inflightEvaluations.clear();
}

interface CheckPermissionOutcome {
	allowed: boolean;
	transientError: boolean;
}

async function checkPermissionInternal(
	authApi: k8s.AuthorizationV1Api,
	verb: string,
	resource: string,
	namespace?: string,
	subresource?: string,
): Promise<CheckPermissionOutcome> {
	if (config.k8s.disablePermissionChecks) {
		logger.debug("Bypassing permission check (DISABLE_PERMISSION_CHECKS=true)");
		return { allowed: true, transientError: false };
	}
	const scopedNamespace =
		namespace && resource !== "namespaces" ? namespace : undefined;
	logger.debug(
		"Checking RBAC authorization: verb={verb}, resource={resource}, subresource={subresource}, namespace={namespace}",
		{
			verb,
			resource,
			subresource: subresource ?? "",
			namespace: scopedNamespace ?? "<cluster>",
		},
	);
	try {
		const resourceAttributes: k8s.V1ResourceAttributes = {
			verb,
			resource,
			...(scopedNamespace ? { namespace: scopedNamespace } : {}),
			...(subresource ? { subresource } : {}),
		};
		const review = await authApi.createSelfSubjectAccessReview({
			body: {
				apiVersion: "authorization.k8s.io/v1",
				kind: "SelfSubjectAccessReview",
				spec: {
					resourceAttributes,
				},
			},
		});
		const allowed = review.status?.allowed ?? false;
		logger.debug(
			"Permission result: verb={verb}, resource={resource} -> allowed={allowed}",
			{
				verb,
				resource,
				allowed,
			},
		);
		return { allowed, transientError: false };
	} catch (err) {
		const k8sErr = getK8sError(err);
		const isTransient =
			k8sErr.statusCode === undefined ||
			k8sErr.statusCode >= 500 ||
			k8sErr.statusCode === 429;
		logger.warn("Access review failed for {verb} on {resource}: {error}", {
			verb,
			resource,
			error: err,
		});
		return { allowed: false, transientError: isTransient };
	}
}

/**
 * Checks a specific Kubernetes RBAC permission using the SelfSubjectAccessReview API.
 * Always returns true if `DISABLE_PERMISSION_CHECKS` environment variable is active.
 *
 * @param authApi AuthorizationV1Api client dependency.
 * @param verb The API verb to check (e.g. "list", "create").
 * @param resource The Kubernetes resource name (e.g. "pods", "configmaps").
 * @param namespace The target namespace (omitted automatically for cluster-scoped resources).
 * @param subresource Optional Kubernetes subresource (e.g. "log").
 * @returns Promise resolving to true if authorization is granted.
 */
export async function checkPermission(
	authApi: k8s.AuthorizationV1Api,
	verb: string,
	resource: string,
	namespace?: string,
	subresource?: string,
): Promise<boolean> {
	const result = await checkPermissionInternal(
		authApi,
		verb,
		resource,
		namespace,
		subresource,
	);
	return result.allowed;
}

/**
 * Evaluates the required permissions for all registered MCP tools and constructs a PermissionReport.
 * Under `"namespaced"` mode, some checks (such as namespace listing) are adjusted/bypassed.
 * Caches valid RBAC reports per `(namespace, mode)` with a 5-minute TTL and coalesces concurrent evaluations.
 *
 * @param k8sContext Active K8sContext containing API clients.
 * @param namespace The default namespace parameter.
 * @param mode The active mode (cluster or namespaced).
 * @param forceRefresh Force reloading permissions even if cached report exists.
 * @returns Structured PermissionReport containing permitted verbs and enabled/disabled lists.
 */
export async function evaluatePermissions(
	k8sContext: K8sContext,
	namespace: string,
	mode: string,
	forceRefresh = false,
): Promise<PermissionReport> {
	logger.info(
		"Evaluating permissions report for namespace: '{namespace}', mode: '{mode}'",
		{
			namespace,
			mode,
		},
	);
	if (config.k8s.disablePermissionChecks) {
		logger.info(
			"Permission checks are disabled via environment variable. Granting full access.",
		);
		const permissions: Record<string, Record<string, boolean>> = {};
		for (const reqs of Object.values(REQUIRED_PERMISSIONS)) {
			for (const p of reqs) {
				const resKey = getPermissionResourceKey(p);
				if (!permissions[resKey]) {
					permissions[resKey] = {};
				}
				permissions[resKey][p.verb] = true;
			}
		}
		const enabledTools: string[] = [
			"list_registry_images",
			"current_namespace",
			"check_permissions",
			"get_capabilities",
			"list_templates",
			"get_template",
			...Object.keys(REQUIRED_PERMISSIONS),
		];
		return {
			configuredFlags: { mode, namespace },
			permissions,
			enabledTools,
			disabledTools: [],
		};
	}

	const cacheKey = getCacheKey(namespace, mode);
	if (!forceRefresh) {
		const cached = permissionCache.get(cacheKey);
		if (cached && Date.now() < cached.expiresAt) {
			logger.debug("Returning cached permissions report.");
			return cached.report;
		}
		if (cached) {
			permissionCache.delete(cacheKey);
		}
		const inflight = inflightEvaluations.get(cacheKey);
		if (inflight) {
			return inflight;
		}
	}

	const authApi = makeApiClient(k8sContext.kc, k8s.AuthorizationV1Api);

	const evaluationPromise = (async (): Promise<PermissionReport> => {
		// Collect unique verb+resource+subresource checks to test
		const uniqueChecks = new Map<string, RbacPermission>();
		for (const perms of Object.values(REQUIRED_PERMISSIONS)) {
			for (const p of perms) {
				if (mode === "namespaced" && p.resource === "namespaces") {
					continue;
				}
				const key = `${p.verb}:${p.resource}:${p.subresource ?? ""}`;
				uniqueChecks.set(key, p);
			}
		}

		// Always check list namespaces unless in namespaced mode
		if (mode !== "namespaced") {
			uniqueChecks.set("list:namespaces:", {
				verb: "list",
				resource: "namespaces",
			});
		}

		const permissions: Record<string, Record<string, boolean>> = {};
		let hasTransientError = false;

		// Run checks
		await Promise.all(
			Array.from(uniqueChecks.values()).map(async (perm) => {
				const checkNs = perm.resource === "namespaces" ? undefined : namespace;
				const outcome = await checkPermissionInternal(
					authApi,
					perm.verb,
					perm.resource,
					checkNs,
					perm.subresource,
				);
				if (outcome.transientError) {
					hasTransientError = true;
				}
				const resKey = getPermissionResourceKey(perm);
				if (!permissions[resKey]) {
					permissions[resKey] = {};
				}
				permissions[resKey][perm.verb] = outcome.allowed;
			}),
		);

		// Evaluate each tool
		const enabledTools: string[] = [
			"list_registry_images",
			"current_namespace",
			"check_permissions",
			"get_capabilities",
			"list_templates",
			"get_template",
		];
		const disabledTools: string[] = [];

		for (const [toolName, reqs] of Object.entries(REQUIRED_PERMISSIONS)) {
			let meetsAll = true;
			for (const req of reqs) {
				const resKey = getPermissionResourceKey(req);
				const allowed = permissions[resKey]?.[req.verb] ?? false;
				if (!allowed) {
					// Special check: in namespace mode, list_namespaces does not need cluster-level namespaces list
					if (toolName === "list_namespaces" && mode === "namespaced") {
						continue;
					}
					meetsAll = false;
					break;
				}
			}
			if (meetsAll) {
				enabledTools.push(toolName);
			} else {
				disabledTools.push(toolName);
				logger.warn(
					"Tool {tool} is disabled due to missing Kubernetes permissions.",
					{ tool: toolName },
				);
			}
		}

		const report: PermissionReport = {
			configuredFlags: { mode, namespace },
			permissions,
			enabledTools,
			disabledTools,
		};

		if (!hasTransientError) {
			permissionCache.set(cacheKey, {
				report,
				expiresAt: Date.now() + PERMISSION_CACHE_TTL_MS,
			});
		} else {
			permissionCache.delete(cacheKey);
			logger.warn(
				"Skipping permission cache update due to transient SSAR failure.",
			);
		}

		logger.info(
			"Permissions check completed. Enabled tools: {enabledCount}, Disabled tools: {disabledCount}",
			{
				enabledCount: enabledTools.length,
				disabledCount: disabledTools.length,
			},
		);

		return report;
	})();

	if (!forceRefresh) {
		inflightEvaluations.set(cacheKey, evaluationPromise);
	}
	try {
		return await evaluationPromise;
	} finally {
		if (inflightEvaluations.get(cacheKey) === evaluationPromise) {
			inflightEvaluations.delete(cacheKey);
		}
	}
}
