import { createHmac } from "node:crypto";
import http from "node:http";
import * as k8s from "@kubernetes/client-node";
import type { TrustProxyConfig } from "~/config/server.js";
import {
	_resetSessionKeyForTesting,
	initK8sContext,
	type K8sContext,
	resolveSessionSecret,
} from "~/k8s/index.js";
import { createFastifyApp, resetMcpServer } from "./index.js";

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

	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;

	return {
		port,
		url: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}

/**
 * Signs an HS256 JWT payload for integration tests without external OIDC fixtures.
 */
export function signHs256Jwt(
	payload: Record<string, unknown>,
	secret: string,
	headerExtra: Record<string, unknown> = {},
): string {
	const header = Buffer.from(
		JSON.stringify({ alg: "HS256", typ: "JWT", ...headerExtra }),
	).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = createHmac("sha256", secret)
		.update(`${header}.${body}`)
		.digest("base64url");
	return `${header}.${body}.${sig}`;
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
 * Builds a `K8sContext` backed by configurable mock CoreV1Api/AuthorizationV1Api handlers.
 */
export function createMockK8sContext(
	handlers: MockK8sHandlers = {},
): K8sContext {
	const kc = new k8s.KubeConfig();
	kc.loadFromString(`
apiVersion: v1
clusters:
- cluster:
    server: https://localhost:8443
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-context
current-context: test-context
kind: Config
preferences: {}
users:
- name: test-user
  user:
    token: test-token
`);

	const mockCoreApi = {
		listNamespacedPod:
			handlers.listNamespacedPod ?? (async () => ({ items: [] })),
		readNamespacedPod:
			handlers.readNamespacedPod ?? (async () => ({ metadata: {} })),
		listNamespacedConfigMap: async () => ({ items: [] }),
		readNamespacedConfigMap:
			handlers.readNamespacedConfigMap ?? (async () => ({})),
		readNamespacedSecret:
			handlers.readNamespacedSecret ??
			(async () => {
				throw { response: { statusCode: 404 } };
			}),
		createNamespacedSecret:
			handlers.createNamespacedSecret ?? (async () => ({})),
		listNamespace: async () => ({ items: [] }),
	};

	const mockAuthApi = {
		createSelfSubjectAccessReview:
			handlers.createSelfSubjectAccessReview ??
			(async () => ({ status: { allowed: true } })),
	};

	const originalMakeApiClient = kc.makeApiClient;
	kc.makeApiClient = ((apiClass: any) => {
		if (apiClass === k8s.CoreV1Api) return mockCoreApi;
		if (apiClass === k8s.AuthorizationV1Api) return mockAuthApi;
		return originalMakeApiClient.call(kc, apiClass);
	}) as any;

	return initK8sContext(kc);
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
