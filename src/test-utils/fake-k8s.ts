import { randomUUID } from "node:crypto";
import * as k8s from "@kubernetes/client-node";
import type { K8sContext } from "~/k8s/client.js";

// ─── Error & Fault Types ──────────────────────────────────────────────────────

/**
 * Kubernetes API error matching `@kubernetes/client-node` (`ApiException`) and
 * `getK8sError()` (`err.response.statusCode`, `err.response.status`, `err.response.body`,
 * plus `.code`, `.statusCode`, `.body`).
 */
export class FakeK8sApiError extends Error {
	readonly code: number;
	readonly statusCode: number;
	readonly body: Record<string, unknown>;
	readonly response: {
		statusCode: number;
		status: number;
		body: Record<string, unknown>;
	};

	constructor(
		statusCode: number,
		message: string,
		reason?: string,
		details?: Record<string, unknown>,
	) {
		super(message);
		this.name = "FakeK8sApiError";
		const statusReason =
			reason ??
			(statusCode === 400
				? "BadRequest"
				: statusCode === 401
					? "Unauthorized"
					: statusCode === 403
						? "Forbidden"
						: statusCode === 404
							? "NotFound"
							: statusCode === 409
								? "AlreadyExists"
								: statusCode === 422
									? "Invalid"
									: "InternalError");
		const statusBody: Record<string, unknown> = {
			kind: "Status",
			apiVersion: "v1",
			metadata: {},
			status: "Failure",
			message,
			reason: statusReason,
			code: statusCode,
			...(details ? { details } : {}),
		};
		this.code = statusCode;
		this.statusCode = statusCode;
		this.body = statusBody;
		this.response = {
			statusCode,
			status: statusCode,
			body: statusBody,
		};
	}
}

export type NetworkFaultCode = "ECONNREFUSED" | "ENOTFOUND" | "ETIMEDOUT";

export type FakeK8sOpName =
	| "listNamespacedPod"
	| "readNamespacedPod"
	| "createNamespacedPod"
	| "deleteNamespacedPod"
	| "patchNamespacedPod"
	| "readNamespacedPodLog"
	| "listNamespacedConfigMap"
	| "readNamespacedConfigMap"
	| "createNamespacedConfigMap"
	| "replaceNamespacedConfigMap"
	| "deleteNamespacedConfigMap"
	| "readNamespacedServiceAccount"
	| "createNamespacedServiceAccount"
	| "deleteNamespacedServiceAccount"
	| "readNamespacedSecret"
	| "createNamespacedSecret"
	| "deleteNamespacedSecret"
	| "listNamespacedEvent"
	| "listNamespace"
	| "createSelfSubjectAccessReview";

export interface FakeK8sFaultBase {
	name?: string;
	namespace?: string;
	times?: number;
	when?: (args: unknown) => boolean;
}

export type FakeK8sFault =
	| Error
	| (FakeK8sFaultBase & {
			statusCode: number;
			message?: string;
			reason?: string;
			details?: Record<string, unknown>;
	  })
	| (FakeK8sFaultBase & {
			network: NetworkFaultCode;
			message?: string;
	  })
	| (FakeK8sFaultBase & {
			error: Error | (() => Error);
	  });

// ─── RBAC & Transition Types ──────────────────────────────────────────────────

export interface RbacRule {
	verb: string;
	resource: string;
	namespace?: string;
	allowed?: boolean;
}

export type RbacEvaluator = (
	attrs: k8s.V1ResourceAttributes,
) => boolean | Promise<boolean>;

export type PodTransitionContext = {
	event: "create" | "read";
	readCount: number;
};

export type PodTransitionRule =
	| ((
			pod: k8s.V1Pod,
			context: PodTransitionContext,
	  ) => Partial<k8s.V1Pod> | k8s.V1Pod | undefined)
	| {
			match?: string | RegExp | ((pod: k8s.V1Pod) => boolean);
			afterReads?: number;
			phase?: string;
			podIP?: string;
			status?: Partial<k8s.V1PodStatus>;
			apply?: (pod: k8s.V1Pod) => void;
	  };

export interface FakeK8sOperation {
	op: FakeK8sOpName;
	args: unknown;
	timestamp: number;
}

export interface FakeK8sSeed {
	namespaces?: Array<string | k8s.V1Namespace>;
	pods?: k8s.V1Pod[];
	configMaps?: k8s.V1ConfigMap[];
	serviceAccounts?: k8s.V1ServiceAccount[];
	secrets?: k8s.V1Secret[];
	events?: k8s.CoreV1Event[];
	podLogs?: Record<string, string>;
	rbacRules?: RbacRule[] | RbacEvaluator;
	defaultRbacAllowed?: boolean;
	podTransitionRule?: PodTransitionRule | PodTransitionRule[] | null;
	serverUrl?: string;
	defaultNamespace?: string;
}

export interface FakeK8s {
	kc: k8s.KubeConfig;
	coreApi: k8s.CoreV1Api;
	authApi: k8s.AuthorizationV1Api;
	context: K8sContext;
	operations: FakeK8sOperation[];

	getPod(name: string, namespace?: string): k8s.V1Pod | undefined;
	listPods(namespace?: string): k8s.V1Pod[];
	putPod(pod: k8s.V1Pod, namespace?: string): k8s.V1Pod;
	transitionPod(
		name: string,
		update:
			| Partial<k8s.V1Pod>
			| ((pod: k8s.V1Pod) => Partial<k8s.V1Pod> | k8s.V1Pod | undefined),
		namespace?: string,
	): k8s.V1Pod;
	setPodTransitionRule(
		rule: PodTransitionRule | PodTransitionRule[] | null,
	): void;

	getConfigMap(name: string, namespace?: string): k8s.V1ConfigMap | undefined;
	putConfigMap(cm: k8s.V1ConfigMap, namespace?: string): k8s.V1ConfigMap;

	getServiceAccount(
		name: string,
		namespace?: string,
	): k8s.V1ServiceAccount | undefined;
	putServiceAccount(
		sa: k8s.V1ServiceAccount,
		namespace?: string,
	): k8s.V1ServiceAccount;

	getSecret(name: string, namespace?: string): k8s.V1Secret | undefined;
	putSecret(secret: k8s.V1Secret, namespace?: string): k8s.V1Secret;

	addEvent(event: k8s.CoreV1Event, namespace?: string): k8s.CoreV1Event;
	setPodLog(
		name: string,
		log: string,
		options?: { namespace?: string; container?: string },
	): void;

	setRbacRules(
		rules: RbacRule[] | RbacEvaluator | null,
		defaultAllowed?: boolean,
	): void;
	injectFault(
		op: FakeK8sOpName | "*",
		fault: FakeK8sFault,
		options?: FakeK8sFaultBase,
	): void;
	clearFaults(): void;
	clearOperations(): void;
	reset(newSeed?: FakeK8sSeed): void;
}

// ─── Selectors ────────────────────────────────────────────────────────────────

function splitTopLevelCommas(selector: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < selector.length; i++) {
		const ch = selector[i];
		if (ch === "(") {
			depth++;
		} else if (ch === ")" && depth > 0) {
			depth--;
		} else if (ch === "," && depth === 0) {
			parts.push(selector.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(selector.slice(start));
	return parts.map((p) => p.trim()).filter(Boolean);
}

function parseSetValues(raw: string): Set<string> {
	return new Set(
		raw
			.split(",")
			.map((v) => v.trim())
			.filter(Boolean),
	);
}

/**
 * Evaluates a Kubernetes label selector (`k=v`, `k==v`, `k!=v`, `k in (...)`,
 * `k notin (...)`, `k`, `!k`) against an object's labels map.
 */
export function matchesLabelSelector(
	labels: Record<string, string> | undefined,
	selector?: string,
): boolean {
	if (!selector?.trim()) return true;
	const terms = splitTopLevelCommas(selector);
	for (const term of terms) {
		const notInMatch = term.match(/^([A-Za-z0-9_./-]+)\s+notin\s*\(([^)]*)\)$/);
		if (notInMatch) {
			const [, key, rawVals] = notInMatch;
			const values = parseSetValues(rawVals);
			if (labels && Object.hasOwn(labels, key) && values.has(labels[key])) {
				return false;
			}
			continue;
		}

		const inMatch = term.match(/^([A-Za-z0-9_./-]+)\s+in\s*\(([^)]*)\)$/);
		if (inMatch) {
			const [, key, rawVals] = inMatch;
			const values = parseSetValues(rawVals);
			if (!labels || !Object.hasOwn(labels, key) || !values.has(labels[key])) {
				return false;
			}
			continue;
		}

		const neqMatch = term.match(/^([A-Za-z0-9_./-]+)\s*!=\s*(.*)$/);
		if (neqMatch) {
			const [, key, expected] = neqMatch;
			if (labels && Object.hasOwn(labels, key) && labels[key] === expected) {
				return false;
			}
			continue;
		}

		const eqMatch = term.match(/^([A-Za-z0-9_./-]+)\s*==?\s*(.*)$/);
		if (eqMatch) {
			const [, key, expected] = eqMatch;
			if (!labels || !Object.hasOwn(labels, key) || labels[key] !== expected) {
				return false;
			}
			continue;
		}

		const negKeyMatch = term.match(/^!\s*([A-Za-z0-9_./-]+)$/);
		if (negKeyMatch) {
			const [, key] = negKeyMatch;
			if (labels && Object.hasOwn(labels, key)) {
				return false;
			}
			continue;
		}

		const keyMatch = term.match(/^([A-Za-z0-9_./-]+)$/);
		if (keyMatch) {
			const [, key] = keyMatch;
			if (!labels || !Object.hasOwn(labels, key)) {
				return false;
			}
			continue;
		}

		return false;
	}
	return true;
}

function getFieldValue(resource: unknown, dottedPath: string): unknown {
	const parts = dottedPath.split(".");
	let current: unknown = resource;
	for (const part of parts) {
		if (current == null || typeof current !== "object") {
			return undefined;
		}
		if (!Object.hasOwn(current, part)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}

/**
 * Evaluates a Kubernetes field selector (`metadata.name=x`, `status.phase!=Failed`,
 * `involvedObject.name=pod-1`, etc.) against a resource object.
 */
export function matchesFieldSelector(
	resource: unknown,
	selector?: string,
): boolean {
	if (!selector?.trim()) return true;
	const terms = splitTopLevelCommas(selector);
	for (const term of terms) {
		const neqMatch = term.match(/^([A-Za-z0-9_.-]+)\s*!=\s*(.*)$/);
		if (neqMatch) {
			const [, path, expected] = neqMatch;
			const actual = getFieldValue(resource, path);
			const actualStr =
				actual === undefined || actual === null ? "" : String(actual);
			if (actualStr === expected) {
				return false;
			}
			continue;
		}

		const eqMatch = term.match(/^([A-Za-z0-9_.-]+)\s*==?\s*(.*)$/);
		if (eqMatch) {
			const [, path, expected] = eqMatch;
			const actual = getFieldValue(resource, path);
			if (
				actual === undefined ||
				actual === null ||
				String(actual) !== expected
			) {
				return false;
			}
			continue;
		}

		return false;
	}
	return true;
}

// ─── Merge Patch Helpers ──────────────────────────────────────────────────────

function isPlainObject(val: unknown): val is Record<string, unknown> {
	if (!val || typeof val !== "object" || Array.isArray(val)) return false;
	if (val instanceof Date) return false;
	const proto = Object.getPrototypeOf(val);
	return proto === Object.prototype || proto === null;
}

const UNSAFE_PATCH_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function strategicMergePatch<T extends Record<string, unknown>>(
	target: T,
	patch: Record<string, unknown>,
): T {
	const result: Record<string, unknown> = structuredClone(target);
	for (const [key, patchVal] of Object.entries(patch)) {
		if (UNSAFE_PATCH_KEYS.has(key)) {
			continue;
		}
		if (patchVal === undefined) {
			continue;
		}
		if (patchVal === null) {
			delete result[key];
			continue;
		}
		const existingVal = result[key];
		if (isPlainObject(patchVal)) {
			result[key] = strategicMergePatch(
				isPlainObject(existingVal) ? existingVal : {},
				patchVal,
			);
			continue;
		}
		if (
			Array.isArray(patchVal) &&
			Array.isArray(existingVal) &&
			patchVal.every(
				(item) => isPlainObject(item) && typeof item.name === "string",
			) &&
			existingVal.every(
				(item) => isPlainObject(item) && typeof item.name === "string",
			)
		) {
			const merged = existingVal.map((item) => structuredClone(item));
			for (const patchItem of patchVal) {
				const idx = merged.findIndex((m) => m.name === patchItem.name);
				if (idx >= 0) {
					merged[idx] = strategicMergePatch(merged[idx], patchItem);
				} else {
					merged.push(strategicMergePatch({}, patchItem));
				}
			}
			result[key] = merged;
			continue;
		}
		result[key] = structuredClone(patchVal);
	}
	return result as T;
}

// ─── FakeK8s Implementation ───────────────────────────────────────────────────

interface InternalFaultEntry {
	op: FakeK8sOpName | "*";
	fault: FakeK8sFault;
	options?: FakeK8sFaultBase;
	remaining?: number;
}

function cloneTransitionRule(rule: PodTransitionRule): PodTransitionRule {
	if (typeof rule === "function") {
		return rule;
	}
	return {
		...rule,
		...(rule.match !== undefined
			? {
					match:
						typeof rule.match === "function"
							? rule.match
							: structuredClone(rule.match),
				}
			: {}),
		...(rule.status !== undefined
			? { status: structuredClone(rule.status) }
			: {}),
	};
}

function cloneSeed(s: FakeK8sSeed): FakeK8sSeed {
	const { rbacRules, podTransitionRule, ...serializable } = s;
	const cloned: FakeK8sSeed = structuredClone(serializable);
	if (rbacRules !== undefined) {
		cloned.rbacRules =
			typeof rbacRules === "function" ? rbacRules : structuredClone(rbacRules);
	}
	if (podTransitionRule !== undefined) {
		if (podTransitionRule === null) {
			cloned.podTransitionRule = null;
		} else if (Array.isArray(podTransitionRule)) {
			cloned.podTransitionRule = podTransitionRule.map(cloneTransitionRule);
		} else {
			cloned.podTransitionRule = cloneTransitionRule(podTransitionRule);
		}
	}
	return cloned;
}

/**
 * Creates a stateful, runtime-neutral fake Kubernetes cluster (`KubeConfig`,
 * `CoreV1Api`, `AuthorizationV1Api`, `K8sContext`) suitable for behavioral tests
 * across Bun, Node.js, and Deno without `mock.module`.
 */
export function createFakeK8s(seed: FakeK8sSeed = {}): FakeK8s {
	let currentSeed = cloneSeed(seed);
	let defaultNamespace = currentSeed.defaultNamespace ?? "nogoo9";
	const serverUrl = currentSeed.serverUrl ?? "https://localhost:8443";

	let resourceVersionSeq = 0;
	let nameSeq = 0;
	let lastTimestampMs = 0;

	const namespaces = new Map<string, k8s.V1Namespace>();
	const pods = new Map<string, k8s.V1Pod>();
	const configMaps = new Map<string, k8s.V1ConfigMap>();
	const serviceAccounts = new Map<string, k8s.V1ServiceAccount>();
	const secrets = new Map<string, k8s.V1Secret>();
	const events: k8s.CoreV1Event[] = [];
	const podLogs = new Map<string, string>();
	const podReadCounts = new Map<string, number>();

	let transitionRules: PodTransitionRule[] = [];
	let rbacRules: RbacRule[] | RbacEvaluator | null = null;
	let defaultRbacAllowed = true;

	const faults: InternalFaultEntry[] = [];
	const operations: FakeK8sOperation[] = [];

	function nextRv(): string {
		resourceVersionSeq += 1;
		return String(resourceVersionSeq);
	}

	function nextTimestamp(): Date {
		lastTimestampMs = Math.max(Date.now(), lastTimestampMs + 1000);
		return new Date(lastTimestampMs);
	}

	function keyFor(namespace: string, name: string): string {
		return `${namespace}/${name}`;
	}

	function ensureMetadata(
		meta: k8s.V1ObjectMeta | undefined,
		namespace: string | undefined,
		fallbackName?: string,
		isUpdate = false,
	): k8s.V1ObjectMeta {
		const copy = meta ? structuredClone(meta) : {};
		if (!copy.name && fallbackName) {
			copy.name = fallbackName;
		}
		if (namespace !== undefined) {
			copy.namespace = namespace;
		}
		if (!copy.uid) {
			copy.uid = randomUUID();
		}
		if (!copy.creationTimestamp) {
			copy.creationTimestamp = nextTimestamp();
		}
		if (!copy.resourceVersion || isUpdate) {
			copy.resourceVersion = nextRv();
		}
		return copy;
	}

	function recordOp(op: FakeK8sOpName, args: unknown): void {
		operations.push({
			op,
			args: args === undefined ? undefined : structuredClone(args),
			timestamp: Date.now(),
		});
	}

	function maybeThrowFault(op: FakeK8sOpName, args: unknown): void {
		const req = (args && typeof args === "object" ? args : {}) as {
			name?: string;
			namespace?: string;
			body?: { metadata?: { name?: string } };
		};
		const targetName = req.name ?? req.body?.metadata?.name;
		const targetNamespace = req.namespace;

		for (let i = 0; i < faults.length; i++) {
			const entry = faults[i];
			if (entry.op !== "*" && entry.op !== op) continue;

			const meta: FakeK8sFaultBase =
				entry.fault instanceof Error
					? (entry.options ?? {})
					: { ...entry.fault, ...entry.options };

			if (meta.name !== undefined && meta.name !== targetName) continue;
			if (meta.namespace !== undefined && meta.namespace !== targetNamespace) {
				continue;
			}
			if (meta.when && !meta.when(args)) continue;

			if (entry.remaining !== undefined) {
				if (entry.remaining <= 0) continue;
				entry.remaining -= 1;
				if (entry.remaining <= 0) {
					faults.splice(i, 1);
				}
			}

			if (entry.fault instanceof Error) {
				throw entry.fault;
			}
			if ("error" in entry.fault) {
				throw typeof entry.fault.error === "function"
					? entry.fault.error()
					: entry.fault.error;
			}
			if ("network" in entry.fault) {
				const err = new Error(
					entry.fault.message ?? `connect ${entry.fault.network} ${serverUrl}`,
				);
				(err as unknown as { code: string }).code = entry.fault.network;
				throw err;
			}
			throw new FakeK8sApiError(
				entry.fault.statusCode,
				entry.fault.message ?? `Injected fault HTTP ${entry.fault.statusCode}`,
				entry.fault.reason,
				entry.fault.details,
			);
		}
	}

	function applyTransitionRule(
		rule: PodTransitionRule,
		pod: k8s.V1Pod,
		ctx: PodTransitionContext,
	): k8s.V1Pod {
		if (typeof rule === "function") {
			const next = structuredClone(pod);
			const res = rule(next, ctx);
			if (!res) return next;
			if ("metadata" in res && "spec" in res && res.kind === "Pod") {
				return structuredClone(res as k8s.V1Pod);
			}
			return strategicMergePatch(
				next as unknown as Record<string, unknown>,
				res as Record<string, unknown>,
			) as unknown as k8s.V1Pod;
		}

		const podName = pod.metadata?.name ?? "";
		if (rule.match !== undefined) {
			if (typeof rule.match === "string" && podName !== rule.match) return pod;
			if (rule.match instanceof RegExp && !rule.match.test(podName)) return pod;
			if (typeof rule.match === "function" && !rule.match(pod)) return pod;
		}

		const threshold = rule.afterReads ?? 1;
		if (ctx.event === "create" && threshold > 0) return pod;
		if (ctx.event === "read" && ctx.readCount < threshold) return pod;

		const next = structuredClone(pod);
		if (!next.status) next.status = {};
		if (rule.status) {
			next.status = strategicMergePatch(
				next.status as unknown as Record<string, unknown>,
				rule.status as Record<string, unknown>,
			) as unknown as k8s.V1PodStatus;
		}
		if (rule.phase !== undefined) {
			next.status.phase = rule.phase;
		}
		if (rule.podIP !== undefined) {
			next.status.podIP = rule.podIP;
		}
		if (rule.apply) {
			rule.apply(next);
		}
		return next;
	}

	function applyTransitionRules(
		pod: k8s.V1Pod,
		ctx: PodTransitionContext,
	): k8s.V1Pod {
		let current = pod;
		for (const rule of transitionRules) {
			current = applyTransitionRule(rule, current, ctx);
		}
		return current;
	}

	function filterAndLimit<T>(
		items: T[],
		labelSelector?: string,
		fieldSelector?: string,
		limit?: number,
	): T[] {
		const filtered = items.filter((item) => {
			const labels = (
				item as { metadata?: { labels?: Record<string, string> } }
			).metadata?.labels;
			return (
				matchesLabelSelector(labels, labelSelector) &&
				matchesFieldSelector(item, fieldSelector)
			);
		});
		const sliced =
			typeof limit === "number" && limit >= 0
				? filtered.slice(0, limit)
				: filtered;
		return structuredClone(sliced);
	}

	function putPodInternal(pod: k8s.V1Pod, namespace?: string): k8s.V1Pod {
		const clone = structuredClone(pod);
		const ns = namespace ?? clone.metadata?.namespace ?? defaultNamespace;
		const name = clone.metadata?.name;
		if (!name) {
			throw new FakeK8sApiError(
				400,
				"Pod metadata.name is required",
				"BadRequest",
			);
		}
		clone.apiVersion = clone.apiVersion ?? "v1";
		clone.kind = clone.kind ?? "Pod";
		clone.metadata = ensureMetadata(clone.metadata, ns, name);
		if (!clone.status) {
			clone.status = { phase: "Pending" };
		} else if (clone.status.phase === undefined) {
			clone.status.phase = "Pending";
		}
		const k = keyFor(ns, name);
		pods.set(k, clone);
		if (!podReadCounts.has(k)) {
			podReadCounts.set(k, 0);
		}
		return structuredClone(clone);
	}

	function putConfigMapInternal(
		cm: k8s.V1ConfigMap,
		namespace?: string,
	): k8s.V1ConfigMap {
		const clone = structuredClone(cm);
		const ns = namespace ?? clone.metadata?.namespace ?? defaultNamespace;
		const name = clone.metadata?.name;
		if (!name) {
			throw new FakeK8sApiError(
				400,
				"ConfigMap metadata.name is required",
				"BadRequest",
			);
		}
		clone.apiVersion = clone.apiVersion ?? "v1";
		clone.kind = clone.kind ?? "ConfigMap";
		clone.metadata = ensureMetadata(clone.metadata, ns, name);
		configMaps.set(keyFor(ns, name), clone);
		return structuredClone(clone);
	}

	function putServiceAccountInternal(
		sa: k8s.V1ServiceAccount,
		namespace?: string,
	): k8s.V1ServiceAccount {
		const clone = structuredClone(sa);
		const ns = namespace ?? clone.metadata?.namespace ?? defaultNamespace;
		const name = clone.metadata?.name;
		if (!name) {
			throw new FakeK8sApiError(
				400,
				"ServiceAccount metadata.name is required",
				"BadRequest",
			);
		}
		clone.apiVersion = clone.apiVersion ?? "v1";
		clone.kind = clone.kind ?? "ServiceAccount";
		clone.metadata = ensureMetadata(clone.metadata, ns, name);
		serviceAccounts.set(keyFor(ns, name), clone);
		return structuredClone(clone);
	}

	function putSecretInternal(
		secret: k8s.V1Secret,
		namespace?: string,
	): k8s.V1Secret {
		const clone = structuredClone(secret);
		const ns = namespace ?? clone.metadata?.namespace ?? defaultNamespace;
		const name = clone.metadata?.name;
		if (!name) {
			throw new FakeK8sApiError(
				400,
				"Secret metadata.name is required",
				"BadRequest",
			);
		}
		clone.apiVersion = clone.apiVersion ?? "v1";
		clone.kind = clone.kind ?? "Secret";
		clone.metadata = ensureMetadata(clone.metadata, ns, name);
		secrets.set(keyFor(ns, name), clone);
		return structuredClone(clone);
	}

	function addEventInternal(
		event: k8s.CoreV1Event,
		namespace?: string,
	): k8s.CoreV1Event {
		const clone = structuredClone(event);
		const ns =
			namespace ??
			clone.metadata?.namespace ??
			clone.involvedObject?.namespace ??
			defaultNamespace;
		const name = clone.metadata?.name ?? `event-${++nameSeq}`;
		clone.apiVersion = clone.apiVersion ?? "v1";
		clone.kind = clone.kind ?? "Event";
		clone.metadata = ensureMetadata(clone.metadata, ns, name);
		events.push(clone);
		return structuredClone(clone);
	}

	function applySeed(s: FakeK8sSeed): void {
		currentSeed = cloneSeed(s);
		defaultNamespace = currentSeed.defaultNamespace ?? "nogoo9";

		namespaces.clear();
		pods.clear();
		configMaps.clear();
		serviceAccounts.clear();
		secrets.clear();
		events.length = 0;
		podLogs.clear();
		podReadCounts.clear();
		faults.length = 0;
		operations.length = 0;

		if (currentSeed.namespaces) {
			for (const nsEntry of currentSeed.namespaces) {
				const nsObj: k8s.V1Namespace =
					typeof nsEntry === "string"
						? {
								apiVersion: "v1",
								kind: "Namespace",
								metadata: { name: nsEntry },
							}
						: structuredClone(nsEntry);
				const nsName = nsObj.metadata?.name ?? "default";
				nsObj.apiVersion = nsObj.apiVersion ?? "v1";
				nsObj.kind = nsObj.kind ?? "Namespace";
				nsObj.metadata = ensureMetadata(nsObj.metadata, undefined, nsName);
				namespaces.set(nsName, nsObj);
			}
		} else {
			namespaces.set(defaultNamespace, {
				apiVersion: "v1",
				kind: "Namespace",
				metadata: ensureMetadata(
					{ name: defaultNamespace },
					undefined,
					defaultNamespace,
				),
			});
		}

		for (const pod of currentSeed.pods ?? []) {
			putPodInternal(pod);
		}
		for (const cm of currentSeed.configMaps ?? []) {
			putConfigMapInternal(cm);
		}
		for (const sa of currentSeed.serviceAccounts ?? []) {
			putServiceAccountInternal(sa);
		}
		for (const secret of currentSeed.secrets ?? []) {
			putSecretInternal(secret);
		}
		for (const ev of currentSeed.events ?? []) {
			addEventInternal(ev);
		}
		if (currentSeed.podLogs) {
			for (const [k, v] of Object.entries(currentSeed.podLogs)) {
				podLogs.set(k, v);
			}
		}

		if (currentSeed.podTransitionRule) {
			transitionRules = Array.isArray(currentSeed.podTransitionRule)
				? currentSeed.podTransitionRule.map(cloneTransitionRule)
				: [cloneTransitionRule(currentSeed.podTransitionRule)];
		} else {
			transitionRules = [];
		}

		if (currentSeed.rbacRules !== undefined) {
			rbacRules = currentSeed.rbacRules;
			defaultRbacAllowed = currentSeed.defaultRbacAllowed ?? false;
		} else {
			rbacRules = null;
			defaultRbacAllowed = currentSeed.defaultRbacAllowed ?? true;
		}
	}

	applySeed(seed);

	// ─── CoreV1Api ────────────────────────────────────────────────────────────

	const coreApiImpl = {
		async listNamespacedPod(
			param: k8s.CoreV1ApiListNamespacedPodRequest,
		): Promise<k8s.V1PodList> {
			recordOp("listNamespacedPod", param);
			maybeThrowFault("listNamespacedPod", param);
			const ns = param.namespace;
			const nsPods = Array.from(pods.values()).filter(
				(p) => (p.metadata?.namespace ?? defaultNamespace) === ns,
			);
			return {
				apiVersion: "v1",
				kind: "PodList",
				metadata: { resourceVersion: String(resourceVersionSeq) },
				items: filterAndLimit(
					nsPods,
					param.labelSelector,
					param.fieldSelector,
					param.limit,
				),
			};
		},

		async readNamespacedPod(
			param: k8s.CoreV1ApiReadNamespacedPodRequest,
		): Promise<k8s.V1Pod> {
			recordOp("readNamespacedPod", param);
			maybeThrowFault("readNamespacedPod", param);
			const k = keyFor(param.namespace, param.name);
			const existing = pods.get(k);
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`pods "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "pods" },
				);
			}
			const nextReads = (podReadCounts.get(k) ?? 0) + 1;
			podReadCounts.set(k, nextReads);

			const updated = applyTransitionRules(existing, {
				event: "read",
				readCount: nextReads,
			});
			pods.set(k, updated);
			return structuredClone(updated);
		},

		async createNamespacedPod(
			param: k8s.CoreV1ApiCreateNamespacedPodRequest,
		): Promise<k8s.V1Pod> {
			recordOp("createNamespacedPod", param);
			maybeThrowFault("createNamespacedPod", param);
			const ns = param.namespace;
			const clone = structuredClone(param.body);
			let name = clone.metadata?.name;
			if (!name && clone.metadata?.generateName) {
				name = `${clone.metadata.generateName}${++nameSeq}`;
			}
			if (!name) {
				throw new FakeK8sApiError(
					400,
					"Pod metadata.name is required",
					"BadRequest",
				);
			}
			const k = keyFor(ns, name);
			if (pods.has(k)) {
				throw new FakeK8sApiError(
					409,
					`pods "${name}" already exists`,
					"AlreadyExists",
					{ name, kind: "pods" },
				);
			}
			clone.apiVersion = clone.apiVersion ?? "v1";
			clone.kind = clone.kind ?? "Pod";
			clone.metadata = ensureMetadata(clone.metadata, ns, name, true);
			if (!clone.status) {
				clone.status = { phase: "Pending" };
			} else if (clone.status.phase === undefined) {
				clone.status.phase = "Pending";
			}

			podReadCounts.set(k, 0);
			const finalPod = applyTransitionRules(clone, {
				event: "create",
				readCount: 0,
			});
			pods.set(k, finalPod);
			return structuredClone(finalPod);
		},

		async deleteNamespacedPod(
			param: k8s.CoreV1ApiDeleteNamespacedPodRequest,
		): Promise<k8s.V1Pod> {
			recordOp("deleteNamespacedPod", param);
			maybeThrowFault("deleteNamespacedPod", param);
			const k = keyFor(param.namespace, param.name);
			const existing = pods.get(k);
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`pods "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "pods" },
				);
			}
			pods.delete(k);
			podReadCounts.delete(k);
			return structuredClone(existing);
		},

		async patchNamespacedPod(
			param: k8s.CoreV1ApiPatchNamespacedPodRequest,
		): Promise<k8s.V1Pod> {
			recordOp("patchNamespacedPod", param);
			maybeThrowFault("patchNamespacedPod", param);
			const k = keyFor(param.namespace, param.name);
			const existing = pods.get(k);
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`pods "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "pods" },
				);
			}
			const patchBody = (param.body ?? {}) as Record<string, unknown>;
			const patched = strategicMergePatch(
				existing as unknown as Record<string, unknown>,
				patchBody,
			) as unknown as k8s.V1Pod;
			patched.metadata = ensureMetadata(
				patched.metadata,
				param.namespace,
				param.name,
				true,
			);
			pods.set(k, patched);
			return structuredClone(patched);
		},

		async readNamespacedPodLog(
			param: k8s.CoreV1ApiReadNamespacedPodLogRequest,
		): Promise<string> {
			recordOp("readNamespacedPodLog", param);
			maybeThrowFault("readNamespacedPodLog", param);
			const k = keyFor(param.namespace, param.name);
			if (!pods.has(k)) {
				throw new FakeK8sApiError(
					404,
					`pods "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "pods" },
				);
			}
			const rawLog =
				(param.container
					? podLogs.get(`${param.namespace}/${param.name}/${param.container}`)
					: undefined) ??
				podLogs.get(`${param.namespace}/${param.name}`) ??
				podLogs.get(param.name) ??
				"";
			if (typeof param.tailLines === "number" && param.tailLines >= 0) {
				if (param.tailLines === 0) return "";
				const lines = rawLog.split("\n");
				return lines.slice(-param.tailLines).join("\n");
			}
			return rawLog;
		},

		async listNamespacedConfigMap(
			param: k8s.CoreV1ApiListNamespacedConfigMapRequest,
		): Promise<k8s.V1ConfigMapList> {
			recordOp("listNamespacedConfigMap", param);
			maybeThrowFault("listNamespacedConfigMap", param);
			const ns = param.namespace;
			const nsCms = Array.from(configMaps.values()).filter(
				(cm) => (cm.metadata?.namespace ?? defaultNamespace) === ns,
			);
			return {
				apiVersion: "v1",
				kind: "ConfigMapList",
				metadata: { resourceVersion: String(resourceVersionSeq) },
				items: filterAndLimit(
					nsCms,
					param.labelSelector,
					param.fieldSelector,
					param.limit,
				),
			};
		},

		async readNamespacedConfigMap(
			param: k8s.CoreV1ApiReadNamespacedConfigMapRequest,
		): Promise<k8s.V1ConfigMap> {
			recordOp("readNamespacedConfigMap", param);
			maybeThrowFault("readNamespacedConfigMap", param);
			const existing = configMaps.get(keyFor(param.namespace, param.name));
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`configmaps "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "configmaps" },
				);
			}
			return structuredClone(existing);
		},

		async createNamespacedConfigMap(
			param: k8s.CoreV1ApiCreateNamespacedConfigMapRequest,
		): Promise<k8s.V1ConfigMap> {
			recordOp("createNamespacedConfigMap", param);
			maybeThrowFault("createNamespacedConfigMap", param);
			const ns = param.namespace;
			const clone = structuredClone(param.body);
			const name = clone.metadata?.name;
			if (!name) {
				throw new FakeK8sApiError(
					400,
					"ConfigMap metadata.name is required",
					"BadRequest",
				);
			}
			const k = keyFor(ns, name);
			if (configMaps.has(k)) {
				throw new FakeK8sApiError(
					409,
					`configmaps "${name}" already exists`,
					"AlreadyExists",
					{ name, kind: "configmaps" },
				);
			}
			clone.apiVersion = clone.apiVersion ?? "v1";
			clone.kind = clone.kind ?? "ConfigMap";
			clone.metadata = ensureMetadata(clone.metadata, ns, name, true);
			configMaps.set(k, clone);
			return structuredClone(clone);
		},

		async replaceNamespacedConfigMap(
			param: k8s.CoreV1ApiReplaceNamespacedConfigMapRequest,
		): Promise<k8s.V1ConfigMap> {
			recordOp("replaceNamespacedConfigMap", param);
			maybeThrowFault("replaceNamespacedConfigMap", param);
			const k = keyFor(param.namespace, param.name);
			const existing = configMaps.get(k);
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`configmaps "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "configmaps" },
				);
			}
			const replaced = structuredClone(param.body);
			replaced.apiVersion = replaced.apiVersion ?? "v1";
			replaced.kind = replaced.kind ?? "ConfigMap";
			replaced.metadata = ensureMetadata(
				{
					...replaced.metadata,
					uid: replaced.metadata?.uid ?? existing.metadata?.uid,
					creationTimestamp:
						replaced.metadata?.creationTimestamp ??
						existing.metadata?.creationTimestamp,
				},
				param.namespace,
				param.name,
				true,
			);
			configMaps.set(k, replaced);
			return structuredClone(replaced);
		},

		async deleteNamespacedConfigMap(
			param: k8s.CoreV1ApiDeleteNamespacedConfigMapRequest,
		): Promise<k8s.V1Status> {
			recordOp("deleteNamespacedConfigMap", param);
			maybeThrowFault("deleteNamespacedConfigMap", param);
			const k = keyFor(param.namespace, param.name);
			if (!configMaps.has(k)) {
				throw new FakeK8sApiError(
					404,
					`configmaps "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "configmaps" },
				);
			}
			configMaps.delete(k);
			return {
				apiVersion: "v1",
				kind: "Status",
				status: "Success",
				metadata: {},
				details: { name: param.name, kind: "configmaps" },
			};
		},

		async readNamespacedServiceAccount(
			param: k8s.CoreV1ApiReadNamespacedServiceAccountRequest,
		): Promise<k8s.V1ServiceAccount> {
			recordOp("readNamespacedServiceAccount", param);
			maybeThrowFault("readNamespacedServiceAccount", param);
			const existing = serviceAccounts.get(keyFor(param.namespace, param.name));
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`serviceaccounts "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "serviceaccounts" },
				);
			}
			return structuredClone(existing);
		},

		async createNamespacedServiceAccount(
			param: k8s.CoreV1ApiCreateNamespacedServiceAccountRequest,
		): Promise<k8s.V1ServiceAccount> {
			recordOp("createNamespacedServiceAccount", param);
			maybeThrowFault("createNamespacedServiceAccount", param);
			const ns = param.namespace;
			const clone = structuredClone(param.body);
			const name = clone.metadata?.name;
			if (!name) {
				throw new FakeK8sApiError(
					400,
					"ServiceAccount metadata.name is required",
					"BadRequest",
				);
			}
			const k = keyFor(ns, name);
			if (serviceAccounts.has(k)) {
				throw new FakeK8sApiError(
					409,
					`serviceaccounts "${name}" already exists`,
					"AlreadyExists",
					{ name, kind: "serviceaccounts" },
				);
			}
			clone.apiVersion = clone.apiVersion ?? "v1";
			clone.kind = clone.kind ?? "ServiceAccount";
			clone.metadata = ensureMetadata(clone.metadata, ns, name, true);
			serviceAccounts.set(k, clone);
			return structuredClone(clone);
		},

		async deleteNamespacedServiceAccount(
			param: k8s.CoreV1ApiDeleteNamespacedServiceAccountRequest,
		): Promise<k8s.V1Status> {
			recordOp("deleteNamespacedServiceAccount", param);
			maybeThrowFault("deleteNamespacedServiceAccount", param);
			const k = keyFor(param.namespace, param.name);
			if (!serviceAccounts.has(k)) {
				throw new FakeK8sApiError(
					404,
					`serviceaccounts "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "serviceaccounts" },
				);
			}
			serviceAccounts.delete(k);
			return {
				apiVersion: "v1",
				kind: "Status",
				status: "Success",
				metadata: {},
				details: { name: param.name, kind: "serviceaccounts" },
			};
		},

		async readNamespacedSecret(
			param: k8s.CoreV1ApiReadNamespacedSecretRequest,
		): Promise<k8s.V1Secret> {
			recordOp("readNamespacedSecret", param);
			maybeThrowFault("readNamespacedSecret", param);
			const existing = secrets.get(keyFor(param.namespace, param.name));
			if (!existing) {
				throw new FakeK8sApiError(
					404,
					`secrets "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "secrets" },
				);
			}
			return structuredClone(existing);
		},

		async createNamespacedSecret(
			param: k8s.CoreV1ApiCreateNamespacedSecretRequest,
		): Promise<k8s.V1Secret> {
			recordOp("createNamespacedSecret", param);
			maybeThrowFault("createNamespacedSecret", param);
			const ns = param.namespace;
			const clone = structuredClone(param.body);
			const name = clone.metadata?.name;
			if (!name) {
				throw new FakeK8sApiError(
					400,
					"Secret metadata.name is required",
					"BadRequest",
				);
			}
			const k = keyFor(ns, name);
			if (secrets.has(k)) {
				throw new FakeK8sApiError(
					409,
					`secrets "${name}" already exists`,
					"AlreadyExists",
					{ name, kind: "secrets" },
				);
			}
			clone.apiVersion = clone.apiVersion ?? "v1";
			clone.kind = clone.kind ?? "Secret";
			clone.metadata = ensureMetadata(clone.metadata, ns, name, true);
			secrets.set(k, clone);
			return structuredClone(clone);
		},

		async deleteNamespacedSecret(
			param: k8s.CoreV1ApiDeleteNamespacedSecretRequest,
		): Promise<k8s.V1Status> {
			recordOp("deleteNamespacedSecret", param);
			maybeThrowFault("deleteNamespacedSecret", param);
			const k = keyFor(param.namespace, param.name);
			if (!secrets.has(k)) {
				throw new FakeK8sApiError(
					404,
					`secrets "${param.name}" not found`,
					"NotFound",
					{ name: param.name, kind: "secrets" },
				);
			}
			secrets.delete(k);
			return {
				apiVersion: "v1",
				kind: "Status",
				status: "Success",
				metadata: {},
				details: { name: param.name, kind: "secrets" },
			};
		},

		async listNamespacedEvent(
			param: k8s.CoreV1ApiListNamespacedEventRequest,
		): Promise<k8s.CoreV1EventList> {
			recordOp("listNamespacedEvent", param);
			maybeThrowFault("listNamespacedEvent", param);
			const ns = param.namespace;
			const nsEvents = events.filter(
				(ev) => (ev.metadata?.namespace ?? defaultNamespace) === ns,
			);
			return {
				apiVersion: "v1",
				kind: "CoreV1EventList",
				metadata: { resourceVersion: String(resourceVersionSeq) },
				items: filterAndLimit(
					nsEvents,
					param.labelSelector,
					param.fieldSelector,
					param.limit,
				),
			};
		},

		async listNamespace(
			param: k8s.CoreV1ApiListNamespaceRequest = {},
		): Promise<k8s.V1NamespaceList> {
			recordOp("listNamespace", param);
			maybeThrowFault("listNamespace", param);
			return {
				apiVersion: "v1",
				kind: "NamespaceList",
				metadata: { resourceVersion: String(resourceVersionSeq) },
				items: filterAndLimit(
					Array.from(namespaces.values()),
					param.labelSelector,
					param.fieldSelector,
					param.limit,
				),
			};
		},
	};

	// ─── AuthorizationV1Api ───────────────────────────────────────────────────

	const authApiImpl = {
		async createSelfSubjectAccessReview(
			param: k8s.AuthorizationV1ApiCreateSelfSubjectAccessReviewRequest,
		): Promise<k8s.V1SelfSubjectAccessReview> {
			recordOp("createSelfSubjectAccessReview", param);
			maybeThrowFault("createSelfSubjectAccessReview", param);

			const attrs = param.body?.spec?.resourceAttributes ?? {};
			let allowed = defaultRbacAllowed;

			if (typeof rbacRules === "function") {
				allowed = await rbacRules(attrs);
			} else if (Array.isArray(rbacRules)) {
				const reqVerb = attrs.verb ?? "";
				const reqResource = attrs.subresource
					? `${attrs.resource ?? ""}/${attrs.subresource}`
					: (attrs.resource ?? "");
				const reqNs = attrs.namespace;

				let matchedAllow = false;
				let matchedDeny = false;
				for (const rule of rbacRules) {
					const verbOk = rule.verb === "*" || rule.verb === reqVerb;
					const resourceOk =
						rule.resource === "*" || rule.resource === reqResource;
					const nsOk =
						rule.namespace === undefined ||
						rule.namespace === "*" ||
						rule.namespace === reqNs;
					if (verbOk && resourceOk && nsOk) {
						if (rule.allowed === false) {
							matchedDeny = true;
							break;
						}
						matchedAllow = true;
					}
				}
				allowed = matchedDeny ? false : matchedAllow || defaultRbacAllowed;
			}

			return {
				apiVersion: "authorization.k8s.io/v1",
				kind: "SelfSubjectAccessReview",
				metadata: {},
				spec: structuredClone(param.body.spec),
				status: { allowed },
			};
		},
	};

	// ─── KubeConfig & Context ─────────────────────────────────────────────────

	const kc = new k8s.KubeConfig();
	kc.loadFromString(`
apiVersion: v1
clusters:
- cluster:
    server: ${serverUrl}
  name: fake-cluster
contexts:
- context:
    cluster: fake-cluster
    namespace: ${defaultNamespace}
    user: fake-user
  name: fake-context
current-context: fake-context
kind: Config
preferences: {}
users:
- name: fake-user
  user:
    token: fake-token
`);

	const coreApi = coreApiImpl as unknown as k8s.CoreV1Api;
	const authApi = authApiImpl as unknown as k8s.AuthorizationV1Api;

	const originalMakeApiClient = kc.makeApiClient;
	kc.makeApiClient = ((apiClass: unknown) => {
		if (apiClass === k8s.CoreV1Api) return coreApi;
		if (apiClass === k8s.AuthorizationV1Api) return authApi;
		return originalMakeApiClient.call(kc, apiClass as any);
	}) as typeof kc.makeApiClient;

	const context: K8sContext = {
		kc,
		coreApi,
	};

	return {
		kc,
		coreApi,
		authApi,
		context,
		operations,

		getPod(name: string, namespace = defaultNamespace) {
			const pod = pods.get(keyFor(namespace, name));
			return pod ? structuredClone(pod) : undefined;
		},

		listPods(namespace?: string) {
			const all = Array.from(pods.values());
			const filtered =
				namespace === undefined
					? all
					: all.filter(
							(p) => (p.metadata?.namespace ?? defaultNamespace) === namespace,
						);
			return structuredClone(filtered);
		},

		putPod(pod: k8s.V1Pod, namespace?: string) {
			return putPodInternal(pod, namespace);
		},

		transitionPod(name, update, namespace = defaultNamespace) {
			const k = keyFor(namespace, name);
			const existing = pods.get(k);
			if (!existing) {
				throw new FakeK8sApiError(404, `pods "${name}" not found`, "NotFound", {
					name,
					kind: "pods",
				});
			}
			let next: k8s.V1Pod;
			if (typeof update === "function") {
				const copy = structuredClone(existing);
				const res = update(copy);
				if (!res) {
					next = copy;
				} else if ("kind" in res && res.kind === "Pod") {
					next = structuredClone(res as k8s.V1Pod);
				} else {
					next = strategicMergePatch(
						copy as unknown as Record<string, unknown>,
						res as Record<string, unknown>,
					) as unknown as k8s.V1Pod;
				}
			} else {
				next = strategicMergePatch(
					existing as unknown as Record<string, unknown>,
					update as Record<string, unknown>,
				) as unknown as k8s.V1Pod;
			}
			next.metadata = ensureMetadata(next.metadata, namespace, name, true);
			pods.set(k, next);
			return structuredClone(next);
		},

		setPodTransitionRule(rule) {
			if (rule === null) {
				transitionRules = [];
			} else if (Array.isArray(rule)) {
				transitionRules = [...rule];
			} else {
				transitionRules = [rule];
			}
		},

		getConfigMap(name: string, namespace = defaultNamespace) {
			const cm = configMaps.get(keyFor(namespace, name));
			return cm ? structuredClone(cm) : undefined;
		},

		putConfigMap(cm: k8s.V1ConfigMap, namespace?: string) {
			return putConfigMapInternal(cm, namespace);
		},

		getServiceAccount(name: string, namespace = defaultNamespace) {
			const sa = serviceAccounts.get(keyFor(namespace, name));
			return sa ? structuredClone(sa) : undefined;
		},

		putServiceAccount(sa: k8s.V1ServiceAccount, namespace?: string) {
			return putServiceAccountInternal(sa, namespace);
		},

		getSecret(name: string, namespace = defaultNamespace) {
			const secret = secrets.get(keyFor(namespace, name));
			return secret ? structuredClone(secret) : undefined;
		},

		putSecret(secret: k8s.V1Secret, namespace?: string) {
			return putSecretInternal(secret, namespace);
		},

		addEvent(event: k8s.CoreV1Event, namespace?: string) {
			return addEventInternal(event, namespace);
		},

		setPodLog(name: string, log: string, options = {}) {
			const ns = options.namespace ?? defaultNamespace;
			const key = options.container
				? `${ns}/${name}/${options.container}`
				: `${ns}/${name}`;
			podLogs.set(key, log);
		},

		setRbacRules(rules, defaultAllowed) {
			rbacRules = rules;
			if (defaultAllowed !== undefined) {
				defaultRbacAllowed = defaultAllowed;
			} else {
				defaultRbacAllowed = rules === null;
			}
		},

		injectFault(op, fault, options) {
			const times =
				fault instanceof Error
					? options?.times
					: (options?.times ?? fault.times);
			faults.push({
				op,
				fault,
				options,
				remaining: times,
			});
		},

		clearFaults() {
			faults.length = 0;
		},

		clearOperations() {
			operations.length = 0;
		},

		reset(newSeed?: FakeK8sSeed) {
			applySeed(newSeed ?? currentSeed);
		},
	};
}
