import { ANNOTATION_KEYS, config } from "~/config/index.js";
import { requestContextStore } from "~/k8s/index.js";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const POD_CONTROL_LABEL_KEYS = new Set<string>([
	ANNOTATION_KEYS.TYPE,
	ANNOTATION_KEYS.WORKSPACE_ID,
	ANNOTATION_KEYS.MANAGED_BY,
]);

const TEMPLATE_OR_POD_CONTROL_LABEL_KEYS = new Set<string>([
	ANNOTATION_KEYS.POD_TEMPLATE,
	ANNOTATION_KEYS.USER_SUB,
	ANNOTATION_KEYS.TYPE,
	ANNOTATION_KEYS.WORKSPACE_ID,
	ANNOTATION_KEYS.MANAGED_BY,
]);

const NON_ADMIN_BLOCKED_TEMPLATE_ANNOTATIONS = new Set<string>([
	ANNOTATION_KEYS.IAM_ROLE_ARN,
	ANNOTATION_KEYS.WORKSPACE_AUTH_MODE,
	ANNOTATION_KEYS.WORKSPACE_AUTH_REQUIRE_TOKEN,
	ANNOTATION_KEYS.TYPE,
	ANNOTATION_KEYS.MANAGED_BY,
	ANNOTATION_KEYS.WORKSPACE_ID,
	ANNOTATION_KEYS.TEMPLATE_REF,
	ANNOTATION_KEYS.TEMPLATE_VERSION,
	ANNOTATION_KEYS.POD_TEMPLATE,
	ANNOTATION_KEYS.WORKSPACE_NAME,
	ANNOTATION_KEYS.USER_SUB,
	ANNOTATION_KEYS.ALLOWED_ROLES,
	ANNOTATION_KEYS.ALLOWED_SCOPES,
	ANNOTATION_KEYS.LAST_UPGRADE_ERROR,
]);

/**
 * Resolves the active JWT payload for the current request.
 * When `AUTH_ENABLED=true`, strictly uses `requestContextStore` (AsyncLocalStorage)
 * and ignores caller-supplied `jwtPayload` arguments to prevent privilege forgery.
 */
export function resolveActiveJwt(
	jwtPayload: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	const store = requestContextStore.getStore();
	return config.auth.enabled
		? store?.jwtPayload
		: jwtPayload || store?.jwtPayload;
}

/**
 * Rejects reserved `nogoo9/*` annotations on caller-supplied pod metadata
 * (including `null` strategic-merge-patch deletions).
 * Optionally allows `nogoo9/workspace-name` (user-facing display name).
 */
export function assertNoReservedPodAnnotations(
	annotations?: Record<string, unknown>,
	options?: { allowWorkspaceName?: boolean },
): void {
	if (!annotations || typeof annotations !== "object") return;
	for (const key of Object.keys(annotations)) {
		if (UNSAFE_KEYS.has(key)) continue;
		if (key.startsWith("nogoo9/")) {
			if (
				options?.allowWorkspaceName &&
				key === ANNOTATION_KEYS.WORKSPACE_NAME
			) {
				continue;
			}
			throw new Error(
				`Reserved pod annotation '${key}' cannot be set or modified by callers.`,
			);
		}
	}
}

/**
 * Validates that a strategic-merge-patch body submitted by a non-admin caller
 * does not add host-level privileges (`hostNetwork`, `hostPID`, `hostIPC`),
 * `serviceAccountName`/`serviceAccount`, `automountServiceAccountToken`, `nodeName`,
 * `privileged` containers, or `hostPath` volumes.
 */
export function assertSafeNonAdminPodPatch(
	patch: Record<string, unknown> | undefined,
): void {
	if (!patch || typeof patch !== "object") return;
	const spec = (patch as { spec?: unknown }).spec;
	if (!spec || typeof spec !== "object" || Array.isArray(spec)) return;
	const s = spec as Record<string, unknown>;

	if (s.hostNetwork === true) {
		throw new Error("Forbidden: Non-admin users cannot set hostNetwork=true");
	}
	if (s.hostPID === true) {
		throw new Error("Forbidden: Non-admin users cannot set hostPID=true");
	}
	if (s.hostIPC === true) {
		throw new Error("Forbidden: Non-admin users cannot set hostIPC=true");
	}
	if (s.serviceAccountName !== undefined || s.serviceAccount !== undefined) {
		throw new Error(
			"Forbidden: Non-admin users cannot specify serviceAccountName",
		);
	}
	if (s.automountServiceAccountToken === true) {
		throw new Error(
			"Forbidden: Non-admin users cannot set automountServiceAccountToken=true",
		);
	}
	if (s.nodeName !== undefined) {
		throw new Error("Forbidden: Non-admin users cannot specify nodeName");
	}

	if (Array.isArray(s.volumes)) {
		for (const vol of s.volumes) {
			if (vol && typeof vol === "object" && "hostPath" in vol) {
				const v = vol as { name?: unknown; hostPath?: unknown };
				if (v.hostPath !== undefined && v.hostPath !== null) {
					throw new Error(
						`Forbidden: Non-admin users cannot mount hostPath volume "${String(v.name ?? "unknown")}"`,
					);
				}
			}
		}
	}

	for (const listKey of [
		"containers",
		"initContainers",
		"ephemeralContainers",
	] as const) {
		const list = s[listKey];
		if (!Array.isArray(list)) continue;
		for (const container of list) {
			if (!container || typeof container !== "object") continue;
			const c = container as {
				name?: unknown;
				securityContext?: { privileged?: unknown };
			};
			if (c.securityContext?.privileged === true) {
				throw new Error(
					`Forbidden: Non-admin users cannot run privileged container "${String(c.name ?? "unknown")}"`,
				);
			}
		}
	}
}

/**
 * Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`) from a string map.
 */
export function sanitizeStringRecord(
	input: Record<string, string> | undefined,
): Record<string, string> {
	if (!input || typeof input !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(input)) {
		if (UNSAFE_KEYS.has(k)) continue;
		out[k] = v;
	}
	return out;
}

/**
 * Rejects `"app"` and pod-control `nogoo9/*` labels (`nogoo9/type`, `nogoo9/workspace-id`,
 * `nogoo9/managed-by`) in caller-supplied template ConfigMap `metadata.labels`, while
 * still allowing `nogoo9/pod-template` / `nogoo9/user-sub` (clamped by handlers) and
 * benign custom `nogoo9/*` labels (e.g., `nogoo9/test-lifecycle`).
 */
export function assertNoReservedTemplateConfigMapLabels(
	labels?: Record<string, unknown>,
): void {
	if (!labels || typeof labels !== "object") return;
	for (const key of Object.keys(labels)) {
		if (UNSAFE_KEYS.has(key)) continue;
		if (key === "app" || POD_CONTROL_LABEL_KEYS.has(key)) {
			throw new Error(
				`Reserved pod label '${key}' cannot be set on template metadata.`,
			);
		}
	}
}

/**
 * Validates template ConfigMap `metadata.labels` before applying them onto a spawned or
 * upgraded Pod: rejects `"app"` and strips template-only and pod-control `nogoo9/*` keys
 * (`nogoo9/pod-template`, `nogoo9/user-sub`, `nogoo9/type`, `nogoo9/workspace-id`,
 * `nogoo9/managed-by`) so ConfigMap labels never leak or override Pod identity labels.
 */
export function sanitizeTemplatePodLabels(
	labels: Record<string, string> | undefined,
): Record<string, string> {
	if (!labels || typeof labels !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(labels)) {
		if (UNSAFE_KEYS.has(k)) continue;
		if (k === "app") {
			throw new Error(
				"Reserved pod label 'app' cannot be set on template metadata.",
			);
		}
		if (TEMPLATE_OR_POD_CONTROL_LABEL_KEYS.has(k)) {
			continue;
		}
		out[k] = v;
	}
	return out;
}

/**
 * Rejects security-sensitive and pod-control `nogoo9/*` annotations on template ConfigMap
 * `metadata.annotations` or non-admin `spawn_workspace` payloads while allowing safe UI/port/path
 * metadata (e.g., `nogoo9/workspace-port`, `nogoo9/workspace-path`, `nogoo9/preview-path`,
 * `nogoo9/preview-type`, `nogoo9/workspace-type`, `nogoo9/description`, `nogoo9/tag`,
 * `nogoo9/required-context`, `nogoo9/default-grace-period`).
 *
 * - `options.allowWorkspaceName`: permits `nogoo9/workspace-name` (used by `spawn_workspace`).
 * - `options.allowTemplateConfigMapControls`: permits template ConfigMap metadata keys
 *   (`nogoo9/allowed-roles`, `nogoo9/allowed-scopes`, and `nogoo9/user-sub` which handlers clamp
 *   to the authenticated creator/owner) on `create_template`/`update_template`.
 */
export function assertSafeNonAdminTemplateAnnotations(
	annotations?: Record<string, unknown>,
	options?: {
		allowWorkspaceName?: boolean;
		allowTemplateConfigMapControls?: boolean;
	},
): void {
	if (!annotations || typeof annotations !== "object") return;
	for (const key of Object.keys(annotations)) {
		if (UNSAFE_KEYS.has(key)) continue;
		if (options?.allowWorkspaceName && key === ANNOTATION_KEYS.WORKSPACE_NAME) {
			continue;
		}
		if (
			options?.allowTemplateConfigMapControls &&
			(key === ANNOTATION_KEYS.USER_SUB ||
				key === ANNOTATION_KEYS.ALLOWED_ROLES ||
				key === ANNOTATION_KEYS.ALLOWED_SCOPES)
		) {
			continue;
		}
		if (
			NON_ADMIN_BLOCKED_TEMPLATE_ANNOTATIONS.has(key) ||
			(key.startsWith(ANNOTATION_KEYS.PORT_PREFIX) &&
				key.endsWith(".visibility"))
		) {
			throw new Error(
				`Forbidden: Reserved pod annotation '${key}' cannot be set by non-admin users.`,
			);
		}
	}
}
