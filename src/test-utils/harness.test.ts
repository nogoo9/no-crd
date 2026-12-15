import { afterEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as k8s from "@kubernetes/client-node";
import {
	_resetJwksCacheForTesting,
	decodeJwtPayload,
	verifyToken,
} from "~/k8s/auth.js";
import { initK8sContext } from "~/k8s/client.js";
import {
	errorResult,
	getK8sError,
	isForbidden,
	isNotFound,
} from "~/k8s/errors.js";
import {
	createFakeK8s,
	createFakeOidc,
	FakeK8sApiError,
	type FakeOidc,
	matchesFieldSelector,
	matchesLabelSelector,
	signHs256Jwt,
} from "~/test-utils/index.js";

describe("FakeK8s Behavioral Harness", () => {
	test("enforces structuredClone isolation on creates, reads, and lists", async () => {
		const fake = createFakeK8s();
		const inputPod = {
			metadata: {
				name: "pod-iso",
				labels: { app: "web" },
				annotations: { note: "initial" },
			},
			spec: { containers: [{ name: "main", image: "nginx:1.25" }] },
		};

		const created = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: inputPod,
		});

		// Mutate caller input after create
		inputPod.metadata.labels.app = "mutated-input";
		// Mutate created return object
		created.metadata!.annotations!.note = "mutated-created";

		const read = await fake.coreApi.readNamespacedPod({
			name: "pod-iso",
			namespace: "nogoo9",
		});
		expect(read.metadata?.labels?.app).toBe("web");
		expect(read.metadata?.annotations?.note).toBe("initial");

		read.metadata!.labels!.app = "mutated-read";
		const listed = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
		});
		expect(listed.items[0].metadata?.labels?.app).toBe("web");
	});

	test("assigns monotonic creationTimestamp, uid, and resourceVersion on creates and updates", async () => {
		const fake = createFakeK8s();

		const p1 = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "pod-1" }, spec: { containers: [] } },
		});
		const p2 = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "pod-2" }, spec: { containers: [] } },
		});

		expect(p1.metadata?.uid).toBeTruthy();
		expect(p2.metadata?.uid).toBeTruthy();
		expect(p1.metadata?.uid).not.toBe(p2.metadata?.uid);

		const t1 = new Date(p1.metadata!.creationTimestamp!).getTime();
		const t2 = new Date(p2.metadata!.creationTimestamp!).getTime();
		expect(t2).toBeGreaterThan(t1);

		expect(Number(p2.metadata?.resourceVersion)).toBeGreaterThan(
			Number(p1.metadata?.resourceVersion),
		);

		const patched = await fake.coreApi.patchNamespacedPod({
			name: "pod-1",
			namespace: "nogoo9",
			body: { metadata: { labels: { patched: "true" } } },
		});
		expect(Number(patched.metadata?.resourceVersion)).toBeGreaterThan(
			Number(p2.metadata?.resourceVersion),
		);
	});

	test("throws FakeK8sApiError 409 AlreadyExists and 404 NotFound across resources", async () => {
		const fake = createFakeK8s();

		await fake.coreApi.createNamespacedSecret({
			namespace: "nogoo9",
			body: { metadata: { name: "s1" }, data: { key: "dmFs" } },
		});

		let conflictErr: unknown;
		try {
			await fake.coreApi.createNamespacedSecret({
				namespace: "nogoo9",
				body: { metadata: { name: "s1" }, data: { key: "dmFs" } },
			});
		} catch (err) {
			conflictErr = err;
		}
		expect(conflictErr).toBeInstanceOf(FakeK8sApiError);
		expect(getK8sError(conflictErr).statusCode).toBe(409);
		expect((conflictErr as FakeK8sApiError).code).toBe(409);
		expect((conflictErr as FakeK8sApiError).response.status).toBe(409);

		let notFoundErr: unknown;
		try {
			await fake.coreApi.readNamespacedPod({
				name: "missing",
				namespace: "nogoo9",
			});
		} catch (err) {
			notFoundErr = err;
		}
		expect(notFoundErr).toBeInstanceOf(FakeK8sApiError);
		expect(isNotFound(notFoundErr)).toBe(true);
		expect(getK8sError(notFoundErr).statusCode).toBe(404);

		// ConfigMap CRUD + 409/404
		await fake.coreApi.createNamespacedConfigMap({
			namespace: "nogoo9",
			body: { metadata: { name: "tpl-1" }, data: { spec: "{}" } },
		});
		const replaced = await fake.coreApi.replaceNamespacedConfigMap({
			name: "tpl-1",
			namespace: "nogoo9",
			body: { metadata: { name: "tpl-1" }, data: { spec: '{"v":2}' } },
		});
		expect(replaced.data?.spec).toBe('{"v":2}');
		await fake.coreApi.deleteNamespacedConfigMap({
			name: "tpl-1",
			namespace: "nogoo9",
		});
		expect(fake.getConfigMap("tpl-1", "nogoo9")).toBeUndefined();

		// ServiceAccount CRUD + 409
		await fake.coreApi.createNamespacedServiceAccount({
			namespace: "nogoo9",
			body: { metadata: { name: "sa-1" } },
		});
		expect(fake.getServiceAccount("sa-1", "nogoo9")?.metadata?.name).toBe(
			"sa-1",
		);
		await expect(
			fake.coreApi.createNamespacedServiceAccount({
				namespace: "nogoo9",
				body: { metadata: { name: "sa-1" } },
			}),
		).rejects.toThrow(FakeK8sApiError);
		await fake.coreApi.deleteNamespacedServiceAccount({
			name: "sa-1",
			namespace: "nogoo9",
		});
		expect(fake.getServiceAccount("sa-1", "nogoo9")).toBeUndefined();
	});

	test("applies strategic merge-patch semantics including null key deletion", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: {
						name: "ws-1",
						namespace: "nogoo9",
						labels: { app: "ws", env: "dev", removeMe: "yes" },
						annotations: { keep: "1", drop: "2" },
					},
					spec: {
						containers: [{ name: "code", image: "v1" }],
					},
				},
			],
		});

		const patched = await fake.coreApi.patchNamespacedPod({
			name: "ws-1",
			namespace: "nogoo9",
			body: {
				metadata: {
					labels: { removeMe: null, added: "ok" },
					annotations: { drop: null, extra: "val" },
				},
				spec: {
					containers: [{ name: "code", image: "v2" }],
				},
			},
		});

		expect(patched.metadata?.labels).toEqual({
			app: "ws",
			env: "dev",
			added: "ok",
		});
		expect(patched.metadata?.annotations).toEqual({
			keep: "1",
			extra: "val",
		});
		expect(patched.spec?.containers?.[0].image).toBe("v2");
	});

	test("evaluates Kubernetes label selectors, field selectors, and limit accurately", async () => {
		expect(
			matchesLabelSelector(
				{ app: "api", env: "prod", tier: "backend" },
				"app=api, env==prod, env!=staging, tier in (backend, worker), app notin (web, worker), tier, !canary",
			),
		).toBe(true);
		expect(matchesLabelSelector({ app: "web" }, "app in (api, worker)")).toBe(
			false,
		);
		expect(matchesLabelSelector({ app: "web", canary: "1" }, "!canary")).toBe(
			false,
		);

		expect(
			matchesFieldSelector(
				{
					metadata: { name: "pod-a", namespace: "nogoo9" },
					status: { phase: "Running" },
				},
				"metadata.name=pod-a,status.phase!=Failed",
			),
		).toBe(true);

		const fake = createFakeK8s({
			namespaces: ["nogoo9", "kube-system"],
			pods: [
				{
					metadata: {
						name: "p1",
						namespace: "nogoo9",
						labels: { app: "ws", tier: "gold" },
					},
					status: { phase: "Running", podIP: "10.0.0.1" },
				},
				{
					metadata: {
						name: "p2",
						namespace: "nogoo9",
						labels: { app: "ws", tier: "silver" },
					},
					status: { phase: "Pending" },
				},
				{
					metadata: {
						name: "p3",
						namespace: "nogoo9",
						labels: { app: "ctrl", tier: "gold" },
					},
					status: { phase: "Running", podIP: "10.0.0.2" },
				},
			],
			events: [
				{
					metadata: { name: "ev-1", namespace: "nogoo9" },
					involvedObject: { name: "p1" },
					reason: "Started",
				},
				{
					metadata: { name: "ev-2", namespace: "nogoo9" },
					involvedObject: { name: "p2" },
					reason: "Scheduled",
				},
			],
		});

		const filteredPods = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
			labelSelector: "app=ws,tier in (gold,silver)",
			fieldSelector: "status.phase=Running",
		});
		expect(filteredPods.items.map((p) => p.metadata?.name)).toEqual(["p1"]);

		const limitedPods = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
			limit: 2,
		});
		expect(limitedPods.items).toHaveLength(2);

		const p1Events = await fake.coreApi.listNamespacedEvent({
			namespace: "nogoo9",
			fieldSelector: "involvedObject.name=p1",
		});
		expect(p1Events.items).toHaveLength(1);
		expect(p1Events.items[0].reason).toBe("Started");

		const nsList = await fake.coreApi.listNamespace();
		expect(nsList.items.map((n) => n.metadata?.name)).toEqual([
			"nogoo9",
			"kube-system",
		]);
	});

	test("supports podTransitionRule, transitionPod, logs, and fault injection", async () => {
		const fake = createFakeK8s();
		fake.setPodTransitionRule({
			match: /^ws-/,
			afterReads: 2,
			phase: "Running",
			podIP: "10.1.0.5",
		});

		await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "ws-new" }, spec: { containers: [] } },
		});

		const read1 = await fake.coreApi.readNamespacedPod({
			name: "ws-new",
			namespace: "nogoo9",
		});
		expect(read1.status?.phase).toBe("Pending");

		const read2 = await fake.coreApi.readNamespacedPod({
			name: "ws-new",
			namespace: "nogoo9",
		});
		expect(read2.status?.phase).toBe("Running");
		expect(read2.status?.podIP).toBe("10.1.0.5");

		fake.transitionPod("ws-new", { status: { phase: "Succeeded" } }, "nogoo9");
		expect(fake.getPod("ws-new", "nogoo9")?.status?.phase).toBe("Succeeded");

		fake.setPodLog("ws-new", "line1\nline2\nline3", { namespace: "nogoo9" });
		const tail = await fake.coreApi.readNamespacedPodLog({
			name: "ws-new",
			namespace: "nogoo9",
			tailLines: 2,
		});
		expect(tail).toBe("line2\nline3");

		// Inject one-shot 403 fault and one-shot network fault
		fake.injectFault("readNamespacedSecret", {
			statusCode: 403,
			message: "secrets forbidden",
			times: 1,
		});
		let forbiddenErr: unknown;
		try {
			await fake.coreApi.readNamespacedSecret({
				name: "any",
				namespace: "nogoo9",
			});
		} catch (err) {
			forbiddenErr = err;
		}
		expect(isForbidden(forbiddenErr)).toBe(true);

		fake.injectFault("listNamespacedPod", {
			network: "ECONNREFUSED",
			times: 1,
		});
		let netErr: unknown;
		try {
			await fake.coreApi.listNamespacedPod({ namespace: "nogoo9" });
		} catch (err) {
			netErr = err;
		}
		expect(netErr).toBeInstanceOf(Error);
		expect(netErr).not.toBeInstanceOf(FakeK8sApiError);
		expect(errorResult(fake.kc, netErr).code).toBe(503);

		// Next call succeeds after one-shot fault expired
		const okList = await fake.coreApi.listNamespacedPod({
			namespace: "nogoo9",
		});
		expect(okList.items).toHaveLength(1);
		expect(fake.operations.length).toBeGreaterThan(0);

		fake.clearOperations();
		expect(fake.operations).toHaveLength(0);

		fake.reset();
		expect(fake.listPods()).toHaveLength(0);
	});

	test("evaluates RBAC SelfSubjectAccessReview rules", async () => {
		const fake = createFakeK8s();

		// Default permissive
		const defaultRes = await fake.authApi.createSelfSubjectAccessReview({
			body: {
				spec: {
					resourceAttributes: {
						namespace: "nogoo9",
						verb: "delete",
						resource: "pods",
					},
				},
			},
		});
		expect(defaultRes.status?.allowed).toBe(true);

		fake.setRbacRules([
			{ verb: "list", resource: "pods", namespace: "nogoo9" },
			{ verb: "get", resource: "pods/log" },
			{ verb: "delete", resource: "pods", allowed: false },
		]);

		const allowedList = await fake.authApi.createSelfSubjectAccessReview({
			body: {
				spec: {
					resourceAttributes: {
						namespace: "nogoo9",
						verb: "list",
						resource: "pods",
					},
				},
			},
		});
		expect(allowedList.status?.allowed).toBe(true);

		const allowedLogs = await fake.authApi.createSelfSubjectAccessReview({
			body: {
				spec: {
					resourceAttributes: {
						namespace: "other",
						verb: "get",
						resource: "pods/log",
					},
				},
			},
		});
		expect(allowedLogs.status?.allowed).toBe(true);

		const deniedDelete = await fake.authApi.createSelfSubjectAccessReview({
			body: {
				spec: {
					resourceAttributes: {
						namespace: "nogoo9",
						verb: "delete",
						resource: "pods",
					},
				},
			},
		});
		expect(deniedDelete.status?.allowed).toBe(false);
	});

	test("preserves function-based rbacRules and podTransitionRule across init and reset()", async () => {
		const fake = createFakeK8s({
			rbacRules: (attrs) => attrs.verb === "get" && attrs.resource === "pods",
			podTransitionRule: [
				(pod, ctx) => {
					if (ctx.event === "create" && pod.metadata?.name === "fn-pod") {
						return { metadata: { labels: { fromFn: "yes" } } };
					}
					return undefined;
				},
				{
					match: (pod) => pod.metadata?.name === "cb-pod",
					afterReads: 1,
					apply: (pod) => {
						pod.status = { ...pod.status, phase: "Running", podIP: "10.2.3.4" };
					},
				},
			],
		});

		const checkGet = await fake.authApi.createSelfSubjectAccessReview({
			body: {
				spec: { resourceAttributes: { verb: "get", resource: "pods" } },
			},
		});
		expect(checkGet.status?.allowed).toBe(true);

		const createdFn = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "fn-pod" }, spec: { containers: [] } },
		});
		expect(createdFn.metadata?.labels?.fromFn).toBe("yes");

		// Reset must not throw DataCloneError and must preserve callbacks
		expect(() => fake.reset()).not.toThrow();
		expect(fake.listPods()).toHaveLength(0);

		const checkDeleteAfterReset =
			await fake.authApi.createSelfSubjectAccessReview({
				body: {
					spec: { resourceAttributes: { verb: "delete", resource: "pods" } },
				},
			});
		expect(checkDeleteAfterReset.status?.allowed).toBe(false);

		await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "cb-pod" }, spec: { containers: [] } },
		});
		const readCb = await fake.coreApi.readNamespacedPod({
			name: "cb-pod",
			namespace: "nogoo9",
		});
		expect(readCb.status?.phase).toBe("Running");
		expect(readCb.status?.podIP).toBe("10.2.3.4");
	});

	test("integrates with kc.makeApiClient and initK8sContext(fake.kc)", async () => {
		const fake = createFakeK8s();

		expect(fake.kc.makeApiClient(k8s.CoreV1Api)).toBe(fake.coreApi);
		expect(fake.kc.makeApiClient(k8s.AuthorizationV1Api)).toBe(fake.authApi);

		const ctx = initK8sContext(fake.kc);
		expect(ctx.kc).toBe(fake.kc);
		expect(ctx.coreApi).toBe(fake.coreApi);

		await ctx.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "ctx-pod" }, spec: { containers: [] } },
		});
		const pods = await ctx.coreApi.listNamespacedPod({ namespace: "nogoo9" });
		expect(pods.items.map((p) => p.metadata?.name)).toEqual(["ctx-pod"]);
	});

	test("applies podTransitionRule with afterReads: 0 immediately on create and preserves empty phase", async () => {
		const fake = createFakeK8s();
		fake.setPodTransitionRule({
			match: "instant-pod",
			afterReads: 0,
			phase: "Running",
			podIP: "10.9.9.9",
		});

		const createdInstant = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: { metadata: { name: "instant-pod" }, spec: { containers: [] } },
		});
		expect(createdInstant.status?.phase).toBe("Running");
		expect(createdInstant.status?.podIP).toBe("10.9.9.9");

		const emptyPhasePod = await fake.coreApi.createNamespacedPod({
			namespace: "nogoo9",
			body: {
				metadata: { name: "empty-phase" },
				spec: { containers: [] },
				status: { phase: "" },
			},
		});
		expect(emptyPhasePod.status?.phase).toBe("");

		const putEmpty = fake.putPod({
			metadata: { name: "put-empty-phase" },
			status: { phase: "" },
		});
		expect(putEmpty.status?.phase).toBe("");
	});

	test("ignores __proto__, constructor, and prototype keys in strategicMergePatch", async () => {
		const fake = createFakeK8s({
			pods: [
				{
					metadata: { name: "proto-pod", namespace: "nogoo9" },
					spec: { containers: [] },
				},
			],
		});

		const maliciousPatch = JSON.parse(
			'{"__proto__":{"polluted":"yes"},"constructor":{"bad":1},"prototype":{"bad":2},"metadata":{"labels":{"__proto__":{"nestedPolluted":"yes"},"constructor":"bad","prototype":"bad","dropMe":null,"safe":"ok"}},"spec":{"containers":[{"name":"sidecar","image":"busybox","__proto__":{"itemPolluted":"yes"},"constructor":"bad","prototype":"bad","dropMe":null}]}}',
		) as Record<string, unknown>;

		const patched = await fake.coreApi.patchNamespacedPod({
			name: "proto-pod",
			namespace: "nogoo9",
			body: maliciousPatch,
		});

		const labels = patched.metadata?.labels;
		expect(labels).toBeDefined();
		expect(labels?.safe).toBe("ok");
		expect(labels).toEqual({ safe: "ok" });
		expect(Object.hasOwn(labels!, "__proto__")).toBe(false);
		expect(Object.hasOwn(labels!, "constructor")).toBe(false);
		expect(Object.hasOwn(labels!, "prototype")).toBe(false);
		expect(Object.hasOwn(labels!, "dropMe")).toBe(false);

		const sidecar = patched.spec?.containers?.[0];
		expect(sidecar).toEqual({ name: "sidecar", image: "busybox" });
		expect(Object.hasOwn(sidecar!, "__proto__")).toBe(false);
		expect(Object.hasOwn(sidecar!, "constructor")).toBe(false);
		expect(Object.hasOwn(sidecar!, "prototype")).toBe(false);
		expect(Object.hasOwn(sidecar!, "dropMe")).toBe(false);

		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
		expect(({} as Record<string, unknown>).nestedPolluted).toBeUndefined();
		expect(({} as Record<string, unknown>).itemPolluted).toBeUndefined();
		expect(Object.hasOwn(patched, "__proto__")).toBe(false);
		expect(Object.hasOwn(patched, "constructor")).toBe(false);
		expect(Object.hasOwn(patched, "prototype")).toBe(false);
	});
});

describe("FakeOidc Behavioral Harness", () => {
	let oidc: FakeOidc | null = null;
	const savedEnv: Record<string, string | undefined> = {};
	const envKeys = [
		"JWKS_URI",
		"JWT_ISSUER",
		"AUTH_ISSUER",
		"JWT_VERIFICATION_REQUIRED",
		"INTROSPECTION_ENDPOINT",
		"JWT_INTROSPECTION_ENDPOINT",
		"JWT_PUBLIC_KEY",
		"JWT_SECRET",
		"JWT_AUDIENCE",
		"OAUTH_CLIENT_ID",
	];

	function saveEnv(): void {
		for (const key of envKeys) {
			savedEnv[key] = process.env[key];
		}
	}

	afterEach(async () => {
		for (const key of Object.keys(savedEnv)) {
			if (savedEnv[key] === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = savedEnv[key];
			}
			delete savedEnv[key];
		}
		_resetJwksCacheForTesting();
		if (oidc) {
			await oidc.close();
			oidc = null;
		}
	});

	test("serves discovery and JWKS and supports key rotation", async () => {
		oidc = await createFakeOidc({ alg: "RS256" });

		const discRes = await fetch(oidc.discoveryUrl);
		expect(discRes.status).toBe(200);
		const disc = (await discRes.json()) as Record<string, unknown>;
		expect(disc.issuer).toBe(oidc.issuer);
		expect(disc.jwks_uri).toBe(oidc.jwksUrl);
		expect(disc.token_endpoint).toBe(oidc.tokenUrl);
		expect(disc.introspection_endpoint).toBe(oidc.introspectionUrl);

		const jwks1 = (await (await fetch(oidc.jwksUrl)).json()) as {
			keys: JsonWebKey[];
		};
		expect(jwks1.keys).toHaveLength(1);
		const firstKid = (jwks1.keys[0] as { kid?: string }).kid;
		expect(firstKid).toBe("key-1");

		const jwt1 = await oidc.signJwt({ sub: "alice", aud: "https://app.test" });
		const header1 = JSON.parse(
			Buffer.from(jwt1.split(".")[0], "base64url").toString("utf8"),
		);
		expect(header1.kid).toBe("key-1");

		const rotated = await oidc.rotateKey({ keepPrevious: true });
		expect(rotated.kid).toBe("key-2");

		const jwks2 = (await (await fetch(oidc.jwksUrl)).json()) as {
			keys: Array<{ kid?: string }>;
		};
		expect(jwks2.keys.map((k) => k.kid)).toEqual(["key-1", "key-2"]);

		const jwt2 = await oidc.signJwt({ sub: "alice" });
		const header2 = JSON.parse(
			Buffer.from(jwt2.split(".")[0], "base64url").toString("utf8"),
		);
		expect(header2.kid).toBe("key-2");
	});

	test("enforces single-use refresh token rotation with refresh_expires_in and replay rejection", async () => {
		oidc = await createFakeOidc({
			clientId: "nogoo9-client",
			clientSecret: "top-secret",
			refreshExpiresIn: 7200,
		});

		const session = await oidc.issueSession(
			{ sub: "bob", scope: "openid profile" },
			{ clientId: "nogoo9-client" },
		);

		const basicAuth = Buffer.from("nogoo9-client:top-secret").toString(
			"base64",
		);
		const refresh1 = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${basicAuth}`,
			},
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: session.refreshToken,
			}).toString(),
		});
		expect(refresh1.status).toBe(200);
		const body1 = (await refresh1.json()) as {
			access_token: string;
			refresh_token: string;
			refresh_expires_in: number;
		};
		expect(body1.access_token).toBeTruthy();
		expect(body1.refresh_token).toBeTruthy();
		expect(body1.refresh_token).not.toBe(session.refreshToken);
		expect(body1.refresh_expires_in).toBe(7200);

		// Replaying old refresh token is rejected AND invalidates the rotated child token
		const replay = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${basicAuth}`,
			},
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: session.refreshToken,
			}).toString(),
		});
		expect(replay.status).toBe(400);
		expect(((await replay.json()) as { error: string }).error).toBe(
			"invalid_grant",
		);

		const childAfterReplay = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: {
				"content-type": "application/x-www-form-urlencoded",
				authorization: `Basic ${basicAuth}`,
			},
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: body1.refresh_token,
			}).toString(),
		});
		expect(childAfterReplay.status).toBe(400);
	});

	test("exchanges authorization_code with PKCE S256 and client credentials", async () => {
		oidc = await createFakeOidc({
			clientId: "spa-client",
			clientSecret: "spa-secret",
		});

		const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
		const challenge = createHash("sha256").update(verifier).digest("base64url");

		const code = oidc.issueAuthCode({
			sub: "carol",
			clientId: "spa-client",
			redirectUri: "http://127.0.0.1/callback",
			codeChallenge: challenge,
			codeChallengeMethod: "S256",
			scope: "nogoo9:read",
		});

		// Wrong verifier fails
		const badPkce = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: "http://127.0.0.1/callback",
				client_id: "spa-client",
				client_secret: "spa-secret",
				code_verifier: "wrong-verifier",
			}).toString(),
		});
		expect(badPkce.status).toBe(400);

		// Valid verifier succeeds
		const okRes = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: "http://127.0.0.1/callback",
				client_id: "spa-client",
				client_secret: "spa-secret",
				code_verifier: verifier,
			}).toString(),
		});
		expect(okRes.status).toBe(200);
		const tokens = (await okRes.json()) as {
			access_token: string;
			refresh_token: string;
			scope: string;
		};
		expect(tokens.access_token).toBeTruthy();
		expect(tokens.refresh_token).toBeTruthy();
		expect(tokens.scope).toBe("nogoo9:read");

		// Reusing auth code fails
		const reuseRes = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				redirect_uri: "http://127.0.0.1/callback",
				client_id: "spa-client",
				client_secret: "spa-secret",
				code_verifier: verifier,
			}).toString(),
		});
		expect(reuseRes.status).toBe(400);
	});

	test("supports RFC 7662 token introspection, revocation, fault injection, and signHs256Jwt", async () => {
		oidc = await createFakeOidc();

		const session = await oidc.issueSession({
			sub: "dave",
			scope: "nogoo9:write",
		});

		const activeRes = await fetch(oidc.introspectionUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: session.accessToken }).toString(),
		});
		expect(activeRes.status).toBe(200);
		const activeJson = (await activeRes.json()) as {
			active: boolean;
			sub?: string;
		};
		expect(activeJson.active).toBe(true);
		expect(activeJson.sub).toBe("dave");

		oidc.revokeToken(session.accessToken);
		const revokedRes = await fetch(oidc.introspectionUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ token: session.accessToken }).toString(),
		});
		expect(((await revokedRes.json()) as { active: boolean }).active).toBe(
			false,
		);

		oidc.injectFault("token", {
			status: 503,
			body: { error: "unavailable" },
			times: 1,
		});
		const faultRes = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: session.refreshToken,
			}).toString(),
		});
		expect(faultRes.status).toBe(503);
		oidc.clearRequests();
		expect(oidc.requests).toHaveLength(0);

		const hsJwt = signHs256Jwt({ sub: "hs-user" }, "secret-key");
		expect(hsJwt.split(".")).toHaveLength(3);
	});

	test("supports ES256 signing and real verifyToken() JWKS interoperability across key rotation", async () => {
		saveEnv();
		delete process.env.INTROSPECTION_ENDPOINT;
		delete process.env.JWT_INTROSPECTION_ENDPOINT;
		delete process.env.JWT_PUBLIC_KEY;
		delete process.env.JWT_SECRET;
		delete process.env.JWT_AUDIENCE;
		delete process.env.OAUTH_CLIENT_ID;
		delete process.env.AUTH_ISSUER;

		for (const alg of ["RS256", "ES256"] as const) {
			oidc = await createFakeOidc({ alg });
			process.env.JWKS_URI = oidc.jwksUrl;
			process.env.JWT_ISSUER = oidc.issuer;
			process.env.JWT_VERIFICATION_REQUIRED = "true";
			_resetJwksCacheForTesting();

			const jwksRes = await fetch(oidc.jwksUrl);
			const jwks = (await jwksRes.json()) as {
				keys: Array<{ kty?: string; alg?: string; kid?: string }>;
			};
			expect(jwks.keys[0].alg).toBe(alg);
			expect(jwks.keys[0].kty).toBe(alg === "ES256" ? "EC" : "RSA");

			const token1 = await oidc.signJwt({ sub: `user-${alg}-1` });
			const verified1 = await verifyToken(token1);
			expect(verified1.sub).toBe(`user-${alg}-1`);

			await oidc.rotateKey({ keepPrevious: true });
			const token2 = await oidc.signJwt({ sub: `user-${alg}-2` });
			const verified2 = await verifyToken(token2);
			expect(verified2.sub).toBe(`user-${alg}-2`);
			// Previous key remains valid in JWKS
			const verified1Again = await verifyToken(token1);
			expect(verified1Again.sub).toBe(`user-${alg}-1`);

			await oidc.close();
			oidc = null;
		}
	});

	test("decouples refreshExpiresInSeconds from wire refresh_expires_in, honors null override, and mints fresh exp/iat on rotation", async () => {
		oidc = await createFakeOidc({ refreshExpiresIn: 7200 });

		// 1. refreshExpiresIn: null omits refresh_expires_in even when server default is 7200, and keeps omission across rotations
		const nullSession = await oidc.issueSession(
			{ sub: "null-user", iat: 100, exp: 200 },
			{ refreshExpiresIn: null, refreshExpiresInSeconds: 120 },
		);
		expect(nullSession.refreshExpiresIn).toBeUndefined();

		const beforeRefresh = Math.floor(Date.now() / 1000);
		const r1 = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: nullSession.refreshToken,
			}).toString(),
		});
		expect(r1.status).toBe(200);
		const b1 = (await r1.json()) as Record<string, unknown>;
		expect("refresh_expires_in" in b1).toBe(false);

		const payload1 = decodeJwtPayload(b1.access_token as string) as {
			sub: string;
			iat: number;
			exp: number;
		};
		expect(payload1.sub).toBe("null-user");
		expect(payload1.iat).toBeGreaterThanOrEqual(beforeRefresh);
		expect(payload1.exp).toBeGreaterThan(payload1.iat);

		const r2 = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: b1.refresh_token as string,
			}).toString(),
		});
		expect(r2.status).toBe(200);
		const b2 = (await r2.json()) as Record<string, unknown>;
		expect("refresh_expires_in" in b2).toBe(false);

		await oidc.close();

		// 2. Without server default refreshExpiresIn, refreshExpiresInSeconds enforces TTL without leaking refresh_expires_in on wire
		oidc = await createFakeOidc();
		const ttlSession = await oidc.issueSession(
			{ sub: "ttl-user" },
			{ refreshExpiresInSeconds: 60 },
		);
		expect(ttlSession.refreshExpiresIn).toBeUndefined();

		const r3 = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: ttlSession.refreshToken,
			}).toString(),
		});
		expect(r3.status).toBe(200);
		const b3 = (await r3.json()) as Record<string, unknown>;
		expect("refresh_expires_in" in b3).toBe(false);

		const expiredSession = await oidc.issueSession(
			{ sub: "expired-user" },
			{ refreshExpiresInSeconds: -1 },
		);
		expect(expiredSession.refreshExpiresIn).toBeUndefined();
		const rExpired = await fetch(oidc.tokenUrl, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: expiredSession.refreshToken,
			}).toString(),
		});
		expect(rExpired.status).toBe(400);
		expect(((await rExpired.json()) as { error: string }).error).toBe(
			"invalid_grant",
		);
	});

	test("simulates networkError fault and closes immediately after keep-alive fetch() requests", async () => {
		oidc = await createFakeOidc();

		oidc.injectFault("token", { networkError: true, times: 1 });
		let networkErr: unknown;
		try {
			await fetch(oidc.tokenUrl, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ grant_type: "refresh_token" }).toString(),
			});
		} catch (err) {
			networkErr = err;
		}
		expect(networkErr).toBeDefined();

		// Warm keep-alive sockets via fetch()
		const d1 = await fetch(oidc.discoveryUrl);
		expect(d1.status).toBe(200);
		await d1.text();
		const j1 = await fetch(oidc.jwksUrl);
		expect(j1.status).toBe(200);
		await j1.text();

		const startMs = Date.now();
		await oidc.close();
		await oidc.close(); // idempotent second call
		const elapsedMs = Date.now() - startMs;
		expect(elapsedMs).toBeLessThan(1000);
		oidc = null;
	});
});
