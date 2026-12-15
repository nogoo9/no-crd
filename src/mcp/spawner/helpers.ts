import { Observable } from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import { ANNOTATION_KEYS, config } from "~/config/index.js";
import {
	extractUserIdentity,
	findLocalTemplate,
	isAdminUser,
	isNotFound,
	type K8sContext,
	PodSpecSchema,
	parseSpecString,
	parseTemplateRef,
	parseWorkspaceApis,
	readTemplateMap,
	verifyAccessOrThrow,
} from "~/k8s/index.js";

const logger = getLogger(["nogoo9", "mcp-spawner"]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const TERMINAL_IMAGE_WAITING_REASONS = new Set([
	"ImagePullBackOff",
	"ErrImagePull",
	"InvalidImageName",
	"CreateContainerConfigError",
	"CreateContainerError",
]);

/**
 * Parses a template reference and enforces `MODE=namespaced` cross-namespace boundaries.
 */
export function parseTemplateRefChecked(templateRef: string): {
	ns: string;
	name: string;
} {
	const mode = config.k8s.mode;
	const defaultNs = config.k8s.namespace;
	const parsed = parseTemplateRef(templateRef, defaultNs);
	if (mode === "namespaced" && parsed.ns !== defaultNs) {
		throw new Error(
			`Forbidden: Cross-namespace template reference "${templateRef}" is not allowed in namespaced mode`,
		);
	}
	return parsed;
}

/**
 * Resolves the latest version of a template from its ConfigMap or local/built-in fallback.
 * Returns `undefined` when the template cannot be resolved (404/403 or invalid ref) so
 * callers do not falsely flag non-1.0.0 workspaces as outdated.
 */
export async function getTemplateLatestVersion(
	k8sContext: K8sContext,
	templateRef: string | undefined,
): Promise<string | undefined> {
	if (!templateRef) return undefined;
	try {
		const { ns: tmplNs, name: tmplName } = parseTemplateRefChecked(templateRef);
		const cm = await readTemplateMap(
			k8sContext.coreApi,
			tmplNs,
			tmplName,
		).catch(() => null);

		if (cm) {
			return (
				cm.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_VERSION] || "1.0.0"
			);
		}
		// Fallback to local/built-in templates
		const localTmpl = findLocalTemplate(tmplName);
		if (localTmpl) {
			return localTmpl.version || "1.0.0";
		}
	} catch {
		// Unresolvable or cross-namespace ref
	}
	return undefined;
}

export interface UserAuthContext {
	userSub: string;
	isAdmin: boolean;
	subFilter: string;
}

export function verifyAuthAndGetContext(
	jwtPayload: Record<string, unknown> | undefined,
	requiredPermission:
		| "admin"
		| "read"
		| "write"
		| "workspace:write"
		| "template:create"
		| "template:write",
): UserAuthContext {
	if (!config.auth.enabled) {
		let userSub = "guest";
		if (jwtPayload) {
			try {
				userSub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
			} catch {
				// Ignore
			}
		}
		return { userSub, isAdmin: false, subFilter: "" };
	}
	if (!jwtPayload) {
		throw new Error(
			"Unauthorized: jwtPayload required when AUTH_ENABLED is true",
		);
	}
	verifyAccessOrThrow(jwtPayload, requiredPermission);

	const sub = extractUserIdentity(jwtPayload, config.auth.subJsonPath);
	const isAdmin = isAdminUser(jwtPayload);

	return {
		userSub: sub,
		isAdmin,
		subFilter: isAdmin ? "" : `,${ANNOTATION_KEYS.USER_SUB}=${sub}`,
	};
}

/**
 * Checks whether a pod is actively ready (Running with podIP and not terminating).
 */
export function isPodReady(pod: any): boolean {
	return (
		!pod?.metadata?.deletionTimestamp &&
		pod?.status?.phase === "Running" &&
		Boolean(pod?.status?.podIP)
	);
}

/**
 * Inspects a pod's status for terminal failure states (`Failed` phase or
 * unrecoverable image/container waiting states like `ImagePullBackOff` / `ErrImagePull`).
 */
export function inspectPodFailure(pod: any): string | null {
	const statuses = [
		...(pod?.status?.initContainerStatuses ?? []),
		...(pod?.status?.containerStatuses ?? []),
	];
	for (const cs of statuses) {
		const waiting = cs?.state?.waiting;
		if (waiting?.reason && TERMINAL_IMAGE_WAITING_REASONS.has(waiting.reason)) {
			return `${waiting.reason}: ${waiting.message || "container failed to start"}`;
		}
	}

	if (pod?.status?.phase === "Failed") {
		for (const cs of statuses) {
			const terminated = cs?.state?.terminated;
			if (terminated?.reason) {
				return `${terminated.reason}: ${terminated.message || "pod failed"}`;
			}
			const waiting = cs?.state?.waiting;
			if (waiting?.reason) {
				return `${waiting.reason}: ${waiting.message || "pod failed"}`;
			}
		}
		const msg = pod?.status?.message || pod?.status?.reason;
		return msg ? String(msg) : "Pod entered Failed phase";
	}

	return null;
}

/**
 * Records `nogoo9/last-upgrade-error` on an existing pod via a non-mutating
 * strategic merge patch. Silently ignores `404 Not Found` if already deleted.
 */
export async function recordUpgradeErrorOnPod(
	k8sContext: K8sContext,
	ns: string,
	podName: string,
	errorDetails: string,
): Promise<void> {
	if (!podName) return;
	const options = {
		middleware: [
			{
				pre: (context: any) => {
					context.setHeaderParam(
						"Content-Type",
						"application/strategic-merge-patch+json",
					);
					return new Observable(Promise.resolve(context));
				},
				post: (context: any) => new Observable(Promise.resolve(context)),
			},
		],
	};
	try {
		await k8sContext.coreApi.patchNamespacedPod(
			{
				name: podName,
				namespace: ns,
				body: {
					metadata: {
						annotations: {
							"nogoo9/last-upgrade-error": `Upgrade failed at ${new Date().toISOString()}: ${errorDetails}`,
						},
					},
				},
			},
			options,
		);
	} catch (patchErr) {
		if (!isNotFound(patchErr)) {
			logger.warn(
				"Failed to annotate pod {podName} with upgrade error: {error}",
				{
					podName,
					error: patchErr,
				},
			);
		}
	}
}

/**
 * Deletes a pod by name, ignoring `404 Not Found` from concurrent cleanup.
 */
export async function deletePodIgnoringNotFound(
	k8sContext: K8sContext,
	ns: string,
	podName: string | undefined,
): Promise<void> {
	if (!podName) return;
	try {
		await k8sContext.coreApi.deleteNamespacedPod({
			name: podName,
			namespace: ns,
		});
	} catch (err) {
		if (!isNotFound(err)) {
			logger.error("Failed to delete pod {podName} in {namespace}: {error}", {
				podName,
				namespace: ns,
				error: err,
			});
		}
	}
}

function getPodTimestampMs(pod: any): number {
	const raw = pod?.metadata?.creationTimestamp;
	if (!raw) return Number.MAX_SAFE_INTEGER;
	const ms = new Date(raw).getTime();
	return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function pickFallbackPod(candidates: any[]): any {
	return (
		candidates.find((p) => isPodReady(p)) ??
		candidates.find(
			(p) => !p?.metadata?.deletionTimestamp && p?.status?.phase !== "Failed",
		) ??
		candidates[0]
	);
}

export async function reconcileUpgradeTransition(
	k8sContext: K8sContext,
	ns: string,
	pods: any[],
): Promise<{ activePod: any; isTransitioning: boolean }> {
	if (pods.length <= 1) {
		return { activePod: pods[0], isTransitioning: false };
	}

	// Sort a shallow copy by creation time descending (newest first);
	// pods missing creationTimestamp (or tie-broken with -up-) sort newest.
	const sortedPods = [...pods].sort((a, b) => {
		const diff = getPodTimestampMs(b) - getPodTimestampMs(a);
		if (diff !== 0) return diff;
		const aUp = a?.metadata?.name?.includes("-up-") ? 1 : 0;
		const bUp = b?.metadata?.name?.includes("-up-") ? 1 : 0;
		return bUp - aUp;
	});

	const newPod = sortedPods[0];
	const remainingPods = sortedPods.slice(1);

	if (isPodReady(newPod)) {
		logger.info(
			"Dynamic cleanup: new pod {newPod} is ready. Deleting {count} old pod(s)",
			{
				newPod: newPod.metadata?.name,
				count: remainingPods.length,
			},
		);
		await Promise.all(
			remainingPods.map((p) =>
				deletePodIgnoringNotFound(k8sContext, ns, p.metadata?.name),
			),
		);
		return { activePod: newPod, isTransitioning: false };
	}

	const fallbackPod = pickFallbackPod(remainingPods);
	const failureReason = inspectPodFailure(newPod);
	const rawTs = newPod.metadata?.creationTimestamp;
	const creationTime = rawTs ? new Date(rawTs).getTime() : Number.NaN;
	const elapsed = Number.isFinite(creationTime) ? Date.now() - creationTime : 0;

	if (failureReason || elapsed > 600_000) {
		const errorDetails =
			failureReason ?? "Upgrade timed out waiting for pod readiness";
		logger.warn(
			"Dynamic cleanup: upgrade failed/timed out for pod {newPod}. Deleting it. Details: {details}",
			{
				newPod: newPod.metadata?.name,
				details: errorDetails,
			},
		);

		if (fallbackPod?.metadata?.name) {
			await recordUpgradeErrorOnPod(
				k8sContext,
				ns,
				fallbackPod.metadata.name,
				errorDetails,
			);
		}

		const obsoletePods = sortedPods.filter((p) => p !== fallbackPod);
		await Promise.all(
			obsoletePods.map((p) =>
				deletePodIgnoringNotFound(k8sContext, ns, p.metadata?.name),
			),
		);

		return { activePod: fallbackPod, isTransitioning: false };
	}

	return { activePod: fallbackPod, isTransitioning: true };
}

export async function buildWorkspaceDetails(
	k8sContext: K8sContext,
	wsId: string,
	pod: any,
	isTransitioning = false,
): Promise<any> {
	const annotations = pod.metadata?.annotations ?? {};
	const labels = pod.metadata?.labels ?? {};
	const templateRef = annotations[ANNOTATION_KEYS.TEMPLATE_REF];
	const templateVersion =
		annotations[ANNOTATION_KEYS.TEMPLATE_VERSION] || "1.0.0";
	const latestTemplateVersion = templateRef
		? await getTemplateLatestVersion(k8sContext, templateRef)
		: undefined;
	const isOutdated =
		templateRef && latestTemplateVersion
			? templateVersion !== latestTemplateVersion
			: false;

	const userSub =
		labels[ANNOTATION_KEYS.USER_SUB] ??
		annotations[ANNOTATION_KEYS.USER_SUB] ??
		"";
	const workspacePath =
		annotations[ANNOTATION_KEYS.WORKSPACE_PATH] ??
		annotations[ANNOTATION_KEYS.PREVIEW_PATH] ??
		"/";
	const workspaceType =
		annotations[ANNOTATION_KEYS.WORKSPACE_TYPE] ??
		annotations[ANNOTATION_KEYS.PREVIEW_TYPE] ??
		"html";

	let status = pod.status?.phase ?? "Unknown";
	if (isTransitioning) {
		status = "Upgrading";
	}

	return {
		id: wsId,
		name:
			annotations[ANNOTATION_KEYS.WORKSPACE_NAME] ??
			pod.metadata?.name ??
			"unknown",
		status,
		podIP: pod.status?.podIP ?? "",
		port: annotations[ANNOTATION_KEYS.WORKSPACE_PORT] ?? "",
		workspacePath,
		workspaceType,
		previewPath: workspacePath,
		previewType: workspaceType,
		userSub,
		owner: userSub,
		annotations,
		labels,
		templateRef,
		apis: parseWorkspaceApis(annotations),
		spec: pod.spec ? JSON.parse(JSON.stringify(pod.spec)) : undefined,
		pod: JSON.parse(JSON.stringify(pod)),
		podName: pod.metadata?.name,
		templateVersion,
		latestTemplateVersion,
		isOutdated,
		creationTime: pod.metadata?.creationTimestamp
			? new Date(pod.metadata.creationTimestamp).toISOString()
			: undefined,
		description:
			annotations[ANNOTATION_KEYS.DESCRIPTION] ??
			annotations["nogoo9/template-description"] ??
			"",
	};
}

export interface TemplateResolution {
	raw: string;
	spec: any;
	version: string;
	annotations: Record<string, string>;
	labels: Record<string, string>;
}

export async function resolveTemplateSpec(
	k8sContext: K8sContext,
	templateRef: string,
	templateUser: string,
	id: string,
): Promise<TemplateResolution> {
	const { ns: tmplNs, name: tmplName } = parseTemplateRefChecked(templateRef);
	const cm = await readTemplateMap(k8sContext.coreApi, tmplNs, tmplName).catch(
		() => null,
	);

	let raw: string | undefined;
	let version = "1.0.0";
	const annotations: Record<string, string> = {};
	const labels: Record<string, string> = {};

	// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
	const VAR_USER = "${{user}}";
	// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
	const VAR_WORKSPACE_ID = "${{workspace_id}}";
	// biome-ignore lint/suspicious/noTemplateCurlyInString: template variable placeholder
	const VAR_WORKSPACE = "${{workspace}}";

	const replacePlaceholders = (val: string) => {
		return val
			.replaceAll(VAR_USER, templateUser)
			.replaceAll(VAR_WORKSPACE_ID, id)
			.replaceAll(VAR_WORKSPACE, id);
	};

	if (cm?.data?.spec) {
		raw = cm.data.spec;
		version =
			cm.metadata?.annotations?.[ANNOTATION_KEYS.TEMPLATE_VERSION] || "1.0.0";
		if (cm.metadata?.annotations) {
			for (const [k, v] of Object.entries(cm.metadata.annotations)) {
				if (UNSAFE_KEYS.has(k)) continue;
				annotations[k] = replacePlaceholders(v as string);
			}
		}
		if (cm.metadata?.labels) {
			for (const [k, v] of Object.entries(cm.metadata.labels)) {
				if (UNSAFE_KEYS.has(k)) continue;
				labels[k] = replacePlaceholders(v as string);
			}
		}
	} else {
		// Fallback to local/built-in templates
		const localTmpl = findLocalTemplate(tmplName);
		if (localTmpl) {
			logger.warn(
				"ConfigMap template '{templateRef}' not available (likely missing permissions). Using local template '{name}' instead.",
				{ templateRef, name: localTmpl.name },
			);
			raw = JSON.stringify(localTmpl.spec);
			version = localTmpl.version || "1.0.0";
			for (const [k, v] of Object.entries(localTmpl.annotations)) {
				if (UNSAFE_KEYS.has(k)) continue;
				annotations[k] = replacePlaceholders(v as string);
			}
			if (localTmpl.labels) {
				for (const [k, v] of Object.entries(localTmpl.labels)) {
					if (UNSAFE_KEYS.has(k)) continue;
					labels[k] = replacePlaceholders(v as string);
				}
			}
		}
	}

	if (!raw) {
		throw new Error(
			`Template "${templateRef}" not found in ConfigMaps, local templates, or built-in templates`,
		);
	}

	const interpolatedRaw = replacePlaceholders(raw);
	const spec = PodSpecSchema.parse(parseSpecString(interpolatedRaw));

	return {
		raw: interpolatedRaw,
		spec,
		version,
		annotations,
		labels,
	};
}
