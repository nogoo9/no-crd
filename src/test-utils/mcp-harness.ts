import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clearPermissionCache, requestContextStore } from "~/k8s/index.js";
import { createMcpServer } from "~/mcp/server.js";
import {
	createFakeK8s,
	type FakeK8s,
	type FakeK8sSeed,
} from "~/test-utils/fake-k8s.js";

export type McpToolCallResult = Awaited<ReturnType<Client["callTool"]>> & {
	text: string;
	structuredContent?: Record<string, unknown>;
};

export interface McpTestHarness {
	fake: FakeK8s;
	server: McpServer;
	client: Client;
	callToolAs: (
		jwtPayload: Record<string, unknown> | undefined,
		name: string,
		args?: Record<string, unknown>,
	) => Promise<McpToolCallResult>;
	listToolsAs: (
		jwtPayload?: Record<string, unknown>,
	) => ReturnType<Client["listTools"]>;
	listResourcesAs: (
		jwtPayload?: Record<string, unknown>,
	) => ReturnType<Client["listResources"]>;
	readResourceAs: (
		jwtPayload: Record<string, unknown> | undefined,
		uri: string,
	) => ReturnType<Client["readResource"]>;
	clearPermissionCache: () => void;
	close: () => Promise<void>;
}

function runWithOptionalAuth<T>(
	jwtPayload: Record<string, unknown> | undefined,
	fn: () => Promise<T>,
): Promise<T> {
	if (jwtPayload === undefined) {
		return fn();
	}
	return requestContextStore.run({ jwtPayload }, fn);
}

/**
 * Creates a full in-process MCP test harness backed by `FakeK8s`, `createMcpServer`,
 * `InMemoryTransport`, and `Client`, exercising real Zod input/output validation
 * and `requestContextStore` AsyncLocalStorage propagation.
 */
export async function createMcpTestHarness(
	seed?: FakeK8sSeed,
): Promise<McpTestHarness> {
	clearPermissionCache();
	const fake = createFakeK8s(seed);
	const server = await createMcpServer(fake.context);
	const client = new Client(
		{ name: "nogoo9-test-client", version: "1.0.0" },
		{ capabilities: {} },
	);
	const [clientTransport, serverTransport] =
		InMemoryTransport.createLinkedPair();
	await Promise.all([
		server.connect(serverTransport),
		client.connect(clientTransport),
	]);

	return {
		fake,
		server,
		client,
		async callToolAs(jwtPayload, name, args = {}) {
			const res = await runWithOptionalAuth(jwtPayload, () =>
				client.callTool({ name, arguments: args }),
			);
			const contentArr = Array.isArray(res.content) ? res.content : [];
			const firstText = contentArr.find(
				(c): c is { type: "text"; text: string } =>
					typeof c === "object" &&
					c !== null &&
					"type" in c &&
					c.type === "text" &&
					"text" in c &&
					typeof c.text === "string",
			);
			return {
				...res,
				text: firstText?.text ?? "",
				structuredContent: res.structuredContent as
					| Record<string, unknown>
					| undefined,
			};
		},
		listToolsAs(jwtPayload) {
			return runWithOptionalAuth(jwtPayload, () => client.listTools());
		},
		listResourcesAs(jwtPayload) {
			return runWithOptionalAuth(jwtPayload, () => client.listResources());
		},
		readResourceAs(jwtPayload, uri) {
			return runWithOptionalAuth(jwtPayload, () =>
				client.readResource({ uri }),
			);
		},
		clearPermissionCache,
		async close() {
			await Promise.allSettled([client.close(), server.close()]);
			clearPermissionCache();
		},
	};
}
