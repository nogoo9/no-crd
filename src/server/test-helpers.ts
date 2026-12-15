import { Buffer } from "node:buffer";
import http from "node:http";
import type net from "node:net";
import type { TrustProxyConfig } from "~/config/server.js";
import {
	_resetSessionKeyForTesting,
	type K8sContext,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { createFakeK8s } from "~/test-utils/fake-k8s.js";
import { signHs256Jwt } from "~/test-utils/fake-oidc.js";
import { createFastifyApp, resetMcpServer } from "./index.js";

export { signHs256Jwt };

export interface RecordedUpstreamRequest {
	method: string;
	url: string;
	headers: http.IncomingHttpHeaders;
	body: string;
}

export interface UpstreamTestServer {
	port: number;
	url: string;
	requests: RecordedUpstreamRequest[];
	close: () => Promise<void>;
}

/**
 * Starts a real local HTTP server on `127.0.0.1:0` for end-to-end `@fastify/http-proxy`
 * testing without `mock.module("fastify")`.
 */
export async function startUpstreamHttpServer(
	handler?: (
		req: http.IncomingMessage,
		res: http.ServerResponse,
		body: string,
	) => void,
): Promise<UpstreamTestServer> {
	const requests: RecordedUpstreamRequest[] = [];
	const activeSockets = new Set<net.Socket>();
	let closePromise: Promise<void> | null = null;
	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const body = Buffer.concat(chunks).toString("utf8");
			requests.push({
				method: req.method || "GET",
				url: req.url || "/",
				headers: req.headers,
				body,
			});
			if (handler) {
				handler(req, res, body);
				return;
			}
			res.writeHead(200, { "content-type": "text/plain" });
			res.end(`upstream:${req.method}:${req.url}`);
		});
	});

	server.on("connection", (socket: net.Socket) => {
		activeSockets.add(socket);
		socket.once("close", () => {
			activeSockets.delete(socket);
		});
	});

	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	return {
		port,
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () => {
			if (!closePromise) {
				closePromise = new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections?.();
					for (const socket of activeSockets) {
						socket.destroy();
					}
					activeSockets.clear();
				});
			}
			return closePromise;
		},
	};
}

/**
 * Normalizes Fastify `inject()` `set-cookie` response headers to `string[]`.
 */
export function getSetCookies(resp: {
	headers: Record<string, string | string[] | undefined>;
}): string[] {
	const raw = resp.headers["set-cookie"];
	if (!raw) return [];
	return Array.isArray(raw) ? raw : [raw];
}

export interface MockK8sHandlers {
	listNamespacedPod?: (args: any) => Promise<any>;
	readNamespacedPod?: (args: any) => Promise<any>;
	readNamespacedConfigMap?: (args: any) => Promise<any>;
	readNamespacedSecret?: (args: any) => Promise<any>;
	createNamespacedSecret?: (args: any) => Promise<any>;
	createSelfSubjectAccessReview?: (args: any) => Promise<any>;
}

/**
 * Builds a `K8sContext` backed by `createFakeK8s()` with optional handler overrides
 * for backward compatibility with existing server tests.
 */
export function createMockK8sContext(
	handlers: MockK8sHandlers = {},
): K8sContext {
	const fake = createFakeK8s();

	if (handlers.listNamespacedPod) {
		fake.coreApi.listNamespacedPod = handlers.listNamespacedPod as any;
	}
	if (handlers.readNamespacedPod) {
		fake.coreApi.readNamespacedPod = handlers.readNamespacedPod as any;
	}
	if (handlers.readNamespacedConfigMap) {
		fake.coreApi.readNamespacedConfigMap =
			handlers.readNamespacedConfigMap as any;
	}
	if (handlers.readNamespacedSecret) {
		fake.coreApi.readNamespacedSecret = handlers.readNamespacedSecret as any;
	}
	if (handlers.createNamespacedSecret) {
		fake.coreApi.createNamespacedSecret =
			handlers.createNamespacedSecret as any;
	}
	if (handlers.createSelfSubjectAccessReview) {
		fake.authApi.createSelfSubjectAccessReview =
			handlers.createSelfSubjectAccessReview as any;
	}

	return fake.context;
}

/**
 * Snapshots a list of environment variables so a test can restore them cleanly in `afterEach`.
 */
export function saveEnv(keys: string[]): Record<string, string | undefined> {
	const saved: Record<string, string | undefined> = {};
	for (const k of keys) {
		saved[k] = process.env[k];
	}
	return saved;
}

/**
 * Restores environment variables captured by `saveEnv`.
 */
export function restoreEnv(saved: Record<string, string | undefined>): void {
	for (const [k, v] of Object.entries(saved)) {
		if (v === undefined) {
			delete process.env[k];
		} else {
			process.env[k] = v;
		}
	}
}

/**
 * Creates an isolated real `FastifyInstance` without global listeners for `app.inject()`.
 */
export async function createTestApp(
	k8sContext: K8sContext,
	options?: {
		isStateless?: boolean;
		trustProxy?: TrustProxyConfig;
		sessionSecret?: string;
	},
) {
	_resetSessionKeyForTesting();
	await resetMcpServer(undefined, options?.isStateless ?? false, k8sContext);
	if (options?.sessionSecret) {
		process.env.PROXY_SESSION_SECRET = options.sessionSecret;
		await resolveSessionSecret(null, "nogoo9");
	}
	return createFastifyApp({
		trustProxy: options?.trustProxy,
		skipSessionKeyResolution: Boolean(options?.sessionSecret),
	});
}
