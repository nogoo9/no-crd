import { ANNOTATION_KEYS } from "~/config/index.js";
import type { PodCreateArgs } from "./schemas.js";

/**
 * Validates that all required context variables defined in annotations exist in context.
 */
function validateRequiredContext(
	annotations: Record<string, string>,
	context: Record<string, string>,
): void {
	const requiredRaw = annotations[ANNOTATION_KEYS.REQUIRED_CONTEXT];
	if (!requiredRaw) return;

	const requiredKeys = requiredRaw
		.split(",")
		.map((k) => k.trim())
		.filter(Boolean);
	const missing = requiredKeys.filter((k) => !Object.hasOwn(context, k));
	if (missing.length > 0) {
		throw new Error(
			`Missing required context variables: ${missing.join(", ")}`,
		);
	}
}

/**
 * Injects optional initContainer into the pod spec if configured via annotations.
 */
function injectInitContainer(
	parsedSpec: PodCreateArgs,
	annotations: Record<string, string>,
	envVars: Array<{ name: string; value: string }>,
): void {
	const initImage = annotations[ANNOTATION_KEYS.INIT_IMAGE];
	const initCmd = annotations[ANNOTATION_KEYS.INIT_COMMAND];
	const shareVolumes =
		annotations[ANNOTATION_KEYS.INIT_SHARE_VOLUMES] !== "false";

	if (initImage && initCmd && parsedSpec.containers.length > 0) {
		parsedSpec.initContainers = parsedSpec.initContainers || [];
		if (parsedSpec.initContainers.some((c) => c.name === "spawner-init")) {
			return;
		}
		const mainMounts = parsedSpec.containers[0].volumeMounts;
		parsedSpec.initContainers.push({
			name: "spawner-init",
			image: initImage,
			command: ["/bin/sh", "-c", initCmd],
			volumeMounts:
				shareVolumes && mainMounts ? structuredClone(mainMounts) : undefined,
			env: structuredClone(envVars),
		});
	}
}

/**
 * Injects preStop lifecycle hook (or sidecar) into the pod spec if configured via annotations.
 */
function injectPreStopHook(
	parsedSpec: PodCreateArgs,
	annotations: Record<string, string>,
	envVars: Array<{ name: string; value: string }>,
): void {
	const preStopCmd = annotations[ANNOTATION_KEYS.PRE_STOP_COMMAND];
	if (!preStopCmd || parsedSpec.containers.length === 0) return;

	const rawGrace = annotations[ANNOTATION_KEYS.DEFAULT_GRACE_PERIOD];
	let gracePeriod = 60;
	if (rawGrace !== undefined && rawGrace !== "") {
		const trimmedGrace = rawGrace.trim();
		const parsed = Number.parseInt(trimmedGrace, 10);
		if (!/^\d+$/.test(trimmedGrace) || !Number.isFinite(parsed) || parsed < 0) {
			throw new Error(
				`Invalid ${ANNOTATION_KEYS.DEFAULT_GRACE_PERIOD} value "${rawGrace}": must be a non-negative integer`,
			);
		}
		gracePeriod = parsed;
	}

	const sidecarImage = annotations[ANNOTATION_KEYS.PRE_STOP_SIDECAR_IMAGE];
	if (sidecarImage) {
		if (!parsedSpec.containers.some((c) => c.name === "spawner-sidecar")) {
			const mainMounts = parsedSpec.containers[0].volumeMounts;
			parsedSpec.containers.push({
				name: "spawner-sidecar",
				image: sidecarImage,
				command: ["/bin/sh", "-c", "sleep infinity"],
				volumeMounts: mainMounts ? structuredClone(mainMounts) : undefined,
				env: structuredClone(envVars),
				lifecycle: {
					preStop: {
						exec: { command: ["/bin/sh", "-c", preStopCmd] },
					},
				},
			});
		}
	} else {
		const mainContainer = parsedSpec.containers[0];
		mainContainer.lifecycle = mainContainer.lifecycle || {};
		mainContainer.lifecycle.preStop = {
			exec: { command: ["/bin/sh", "-c", preStopCmd] },
		};
	}

	parsedSpec.terminationGracePeriodSeconds =
		parsedSpec.terminationGracePeriodSeconds !== undefined
			? Math.max(parsedSpec.terminationGracePeriodSeconds, gracePeriod)
			: gracePeriod;
}

/**
 * Evaluates spawner-specific annotations and applies corresponding mutations to the Pod spec.
 */
export function applySpawnerAnnotations(
	spec: PodCreateArgs,
	annotations: Record<string, string>,
	context: Record<string, string> = {},
): PodCreateArgs {
	const parsedSpec: PodCreateArgs = structuredClone(spec);

	validateRequiredContext(annotations, context);

	const envVars = Object.entries(context).map(([name, value]) => ({
		name,
		value: String(value),
	}));

	injectInitContainer(parsedSpec, annotations, envVars);
	injectPreStopHook(parsedSpec, annotations, envVars);

	if (parsedSpec.containers.length > 0 && envVars.length > 0) {
		const mainContainer = parsedSpec.containers[0];
		const envMap = new Map(
			(mainContainer.env ?? []).map((entry) => [entry.name, entry]),
		);
		for (const ev of envVars) {
			envMap.set(ev.name, { ...ev });
		}
		mainContainer.env = Array.from(envMap.values());
	}

	return parsedSpec;
}
