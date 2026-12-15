import { getLogger } from "@logtape/logtape";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import { getAccessibleNamespaces, type K8sContext } from "~/k8s/index.js";
import { reconcileUpgradeTransition } from "~/mcp/spawner/helpers.js";

const logger = getLogger(["nogoo9", "mcp-spawner-reconciler"]);

/**
 * Scans a namespace for workspaces with multiple pods (e.g. interrupted upgrades)
 * and reconciles completed, failed, or timed-out upgrade transitions.
 */
export async function reconcileUpgradingWorkspaces(
	k8sContext: K8sContext,
	ns: string,
): Promise<void> {
	logger.info(
		"Running workspace upgrade reconciliation scan in namespace {namespace}...",
		{ namespace: ns },
	);
	try {
		const labelSelector = `${ANNOTATION_KEYS.TYPE}=workspace`;
		const res = await k8sContext.coreApi.listNamespacedPod({
			namespace: ns,
			labelSelector,
		});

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

		for (const [_wsId, pods] of podsByWorkspace.entries()) {
			if (pods.length <= 1) continue;
			await reconcileUpgradeTransition(k8sContext, ns, pods);
		}
		logger.info("Workspace upgrade reconciliation scan completed.");
	} catch (err) {
		logger.error("Failed to run workspace upgrade reconciliation: {error}", {
			error: err,
		});
	}
}

/**
 * Runs startup upgrade reconciliation across the configured default namespace and,
 * in cluster mode, all accessible namespaces.
 */
export async function reconcileStartupWorkspaces(
	k8sContext: K8sContext,
): Promise<void> {
	const namespaces =
		config.k8s.mode === "cluster"
			? Array.from(
					new Set([
						config.k8s.namespace,
						...(await getAccessibleNamespaces(
							k8sContext.coreApi,
							config.k8s.mode,
							config.k8s.namespace,
						)),
					]),
				)
			: [config.k8s.namespace];

	await Promise.all(
		namespaces.map((ns) => reconcileUpgradingWorkspaces(k8sContext, ns)),
	);
}
