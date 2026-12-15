import { getLogger } from "@logtape/logtape";

const logger = getLogger(["nogoo9", "k8s-merge"]);

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeRecord(
	obj: Record<string, unknown> | undefined,
): Record<string, unknown> {
	if (!obj || typeof obj !== "object") return {};
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (UNSAFE_KEYS.has(k)) continue;
		out[k] = v;
	}
	return out;
}

function sanitizeStringMap(
	obj: Record<string, string> | undefined,
): Record<string, string> {
	if (!obj || typeof obj !== "object") return {};
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (UNSAFE_KEYS.has(k)) continue;
		out[k] = v;
	}
	return out;
}

export type EnvVarType = { name: string; value?: string; valueFrom?: unknown };
export type VolumeMountType = {
	name: string;
	mountPath: string;
	subPath?: string;
	subPathExpr?: string;
	readOnly?: boolean;
	mountPropagation?: string;
	[key: string]: unknown;
};
export type EnvFromSourceType = {
	prefix?: string;
	configMapRef?: { name: string; optional?: boolean };
	secretRef?: { name: string; optional?: boolean };
	[key: string]: unknown;
};
export type ResourcesType = {
	limits?: Record<string, string>;
	requests?: Record<string, string>;
	[key: string]: unknown;
};
export type ContainerType = {
	name: string;
	image?: string;
	env?: EnvVarType[];
	volumeMounts?: VolumeMountType[];
	envFrom?: EnvFromSourceType[];
	resources?: ResourcesType;
	[key: string]: unknown;
};
export type ContainerOverrideType = {
	name: string;
	env?: EnvVarType[];
	volumeMounts?: VolumeMountType[];
	envFrom?: EnvFromSourceType[];
	resources?: ResourcesType;
	[key: string]: unknown;
};
export type TopLevelArgsType = {
	labels?: Record<string, string>;
	annotations?: Record<string, string>;
	[key: string]: unknown;
};

function mergeVolumeMounts(
	base: VolumeMountType[],
	overrides: VolumeMountType[],
): VolumeMountType[] {
	const map = new Map<string, VolumeMountType>();
	for (const vm of base) {
		map.set(vm.mountPath, sanitizeRecord(vm) as VolumeMountType);
	}
	for (const vm of overrides) {
		const existing = map.get(vm.mountPath);
		map.set(vm.mountPath, {
			...(existing ?? {}),
			...sanitizeRecord(vm),
		} as VolumeMountType);
	}
	return [...map.values()];
}

function envFromKey(entry: EnvFromSourceType, index: number): string {
	const prefix = entry.prefix ?? "";
	if (entry.configMapRef?.name) {
		return `cm:${entry.configMapRef.name}:${prefix}`;
	}
	if (entry.secretRef?.name) {
		return `secret:${entry.secretRef.name}:${prefix}`;
	}
	return `idx:${index}`;
}

function mergeEnvFrom(
	base: EnvFromSourceType[],
	overrides: EnvFromSourceType[],
): EnvFromSourceType[] {
	const map = new Map<string, EnvFromSourceType>();
	base.forEach((entry, idx) => {
		map.set(envFromKey(entry, idx), sanitizeRecord(entry) as EnvFromSourceType);
	});
	overrides.forEach((entry, idx) => {
		map.set(
			envFromKey(entry, base.length + idx),
			sanitizeRecord(entry) as EnvFromSourceType,
		);
	});
	return [...map.values()];
}

function mergeResources(
	base: ResourcesType | undefined,
	overrides: ResourcesType,
): ResourcesType {
	const cleanBase = sanitizeRecord(base) as ResourcesType;
	const cleanOverride = sanitizeRecord(overrides) as ResourcesType;
	const mergedLimits =
		cleanBase.limits || cleanOverride.limits
			? {
					...sanitizeStringMap(cleanBase.limits),
					...sanitizeStringMap(cleanOverride.limits),
				}
			: undefined;
	const mergedRequests =
		cleanBase.requests || cleanOverride.requests
			? {
					...sanitizeStringMap(cleanBase.requests),
					...sanitizeStringMap(cleanOverride.requests),
				}
			: undefined;
	return {
		...cleanBase,
		...cleanOverride,
		...(mergedLimits !== undefined ? { limits: mergedLimits } : {}),
		...(mergedRequests !== undefined ? { requests: mergedRequests } : {}),
	};
}

/**
 * Merges container configuration overrides into a list of base containers by name.
 * Deep-merges `env`, `volumeMounts`, `envFrom`, and `resources` (`limits`/`requests`),
 * strips unsafe prototype-pollution keys, and appends unmatched override containers.
 *
 * @param base Array of original base container configurations.
 * @param overrides Array of container configuration overrides to apply.
 * @returns A new array of merged container configurations.
 */
export function mergeContainersByName(
	base: ContainerType[],
	overrides: ContainerOverrideType[],
): ContainerType[] {
	logger.debug(
		"Merging containers by name. Base count: {baseCount}, override count: {overrideCount}",
		{
			baseCount: base.length,
			overrideCount: overrides.length,
		},
	);
	const matchedOverrideNames = new Set<string>();
	const merged = base.map((c) => {
		const cleanBase = sanitizeRecord(c) as ContainerType;
		const override = overrides.find((o) => o.name === c.name);
		if (!override) return cleanBase;
		matchedOverrideNames.add(override.name);
		logger.debug("Applying container config override for container: {name}", {
			name: c.name,
		});
		const cleanOverride = sanitizeRecord(override) as ContainerOverrideType;
		const {
			name: _name,
			env: overrideEnv,
			volumeMounts: overrideMounts,
			envFrom: overrideEnvFrom,
			resources: overrideResources,
			...restOverride
		} = cleanOverride;
		const mergedEnv =
			overrideEnv !== undefined
				? mergeEnvByName(cleanBase.env ?? [], overrideEnv)
				: cleanBase.env;
		const mergedMounts =
			overrideMounts !== undefined
				? mergeVolumeMounts(cleanBase.volumeMounts ?? [], overrideMounts)
				: cleanBase.volumeMounts;
		const mergedEnvFrom =
			overrideEnvFrom !== undefined
				? mergeEnvFrom(cleanBase.envFrom ?? [], overrideEnvFrom)
				: cleanBase.envFrom;
		const mergedResources =
			overrideResources !== undefined
				? mergeResources(cleanBase.resources, overrideResources)
				: cleanBase.resources;
		return {
			...cleanBase,
			...restOverride,
			...(mergedEnv !== undefined ? { env: mergedEnv } : {}),
			...(mergedMounts !== undefined ? { volumeMounts: mergedMounts } : {}),
			...(mergedEnvFrom !== undefined ? { envFrom: mergedEnvFrom } : {}),
			...(mergedResources !== undefined ? { resources: mergedResources } : {}),
		};
	});

	for (const override of overrides) {
		if (!matchedOverrideNames.has(override.name)) {
			merged.push(sanitizeRecord(override) as ContainerType);
		}
	}

	return merged;
}

/**
 * Merges two arrays of Environment Variables by name (key).
 * Override entries will overwrite base entries with the same name.
 *
 * @param base Original environment variables.
 * @param overrides Environment variables to inject/overwrite.
 * @returns Array of merged environment variables.
 */
function mergeEnvByName(
	base: EnvVarType[],
	overrides: EnvVarType[],
): EnvVarType[] {
	const map = new Map(
		base.map((e) => [e.name, sanitizeRecord(e) as EnvVarType]),
	);
	for (const e of overrides) map.set(e.name, sanitizeRecord(e) as EnvVarType);
	return [...map.values()];
}

/**
 * Merges top-level pod creation metadata and parameters.
 * Automatically deep-merges labels and annotations objects while stripping
 * unsafe prototype-pollution keys.
 *
 * @param base Base/default top-level options.
 * @param overrides Target overrides (e.g. from template or CLI arguments).
 * @returns Packaged merged metadata dictionary.
 */
export function mergeTopLevel(
	base: TopLevelArgsType,
	overrides: TopLevelArgsType,
): TopLevelArgsType {
	logger.debug("Merging top-level Pod metadata (labels and annotations).");
	const cleanBase = sanitizeRecord(base) as TopLevelArgsType;
	const cleanOverrides = sanitizeRecord(overrides) as TopLevelArgsType;
	return {
		...cleanBase,
		...cleanOverrides,
		labels: {
			...sanitizeStringMap(cleanBase.labels),
			...sanitizeStringMap(cleanOverrides.labels),
		},
		annotations: {
			...sanitizeStringMap(cleanBase.annotations),
			...sanitizeStringMap(cleanOverrides.annotations),
		},
	};
}
