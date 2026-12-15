import { getLogger } from "@logtape/logtape";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { config } from "~/config/index.js";
import { evaluatePermissions, type K8sContext } from "~/k8s/index.js";
import { registerNamespaceTools } from "~/mcp/namespace.js";
import { registerPodTools } from "~/mcp/pods/index.js";
import { registerSpawnerTools } from "~/mcp/spawner/index.js";
import { registerTemplateResources } from "~/mcp/templates/index.js";
import { APP_VERSION } from "~/version.js";

const logger = getLogger(["nogoo9", "mcp-server"]);

/**
 * Creates and configures a fresh instance of the Model Context Protocol (MCP) server.
 * Instantiates the SDK server, runs RBAC diagnostics on Kubernetes, and conditionally
 * registers pod tools, template resources, namespace tools, and workspace spawner tools.
 *
 * @param k8sContext Active K8sContext containing API clients.
 * @returns Instantiated and registered McpServer instance.
 */
export async function createMcpServer(
	k8sContext: K8sContext,
): Promise<McpServer> {
	logger.info("Initializing MCP Server...");
	const server = new McpServer({ name: "nogoo9", version: APP_VERSION });

	const mode = config.k8s.mode;
	const defaultNs = config.k8s.namespace;
	let report: Awaited<ReturnType<typeof evaluatePermissions>>;
	try {
		report = await evaluatePermissions(k8sContext, defaultNs, mode);
	} catch (err) {
		logger.error(
			"Failed to evaluate RBAC permissions at startup. Server will boot with diagnostic tools only. Error: {error}",
			{ error: err },
		);
		report = {
			configuredFlags: { mode, namespace: defaultNs },
			permissions: {},
			enabledTools: [
				"list_registry_images",
				"current_namespace",
				"check_permissions",
				"get_capabilities",
				"list_templates",
				"get_template",
			],
			disabledTools: [],
		};
	}

	logger.info("Registering MCP tools and resources...");
	registerPodTools(server, k8sContext, report.enabledTools);
	registerTemplateResources(server, k8sContext, report.enabledTools);
	registerNamespaceTools(server, k8sContext, defaultNs, mode);
	registerSpawnerTools(server, k8sContext, report.enabledTools);

	logger.info("MCP Server created and configured successfully.");
	return server;
}
