import { readdirSync, readFileSync, statSync } from "node:fs";
import {
	basename,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from "node:path";
import { getLogger } from "@logtape/logtape";
import { load as yamlLoad } from "js-yaml";
import { ANNOTATION_KEYS, config } from "~/config/index.js";

const logger = getLogger(["nogoo9", "local-templates"]);

/**
 * Unified template shape returned by both ConfigMap and local template readers.
 */
export interface LocalTemplate {
	name: string;
	annotations: Record<string, string>;
	labels?: Record<string, string>;
	spec: Record<string, unknown>;
	version: string;
}

/** File extensions treated as YAML. */
const YAML_EXTS = new Set([".yaml", ".yml"]);
/** File extensions treated as JSON. */
const JSON_EXTS = new Set([".json"]);
/** All supported template file extensions. */
const SUPPORTED_EXTS = new Set([...YAML_EXTS, ...JSON_EXTS]);
const EXT_PRIORITY: Record<string, number> = {
	".yaml": 0,
	".yml": 1,
	".json": 2,
};
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
	return val !== null && typeof val === "object" && !Array.isArray(val);
}

function sanitizeStringRecord(
	val: unknown,
	fieldName: string,
	filename: string,
): Record<string, string> {
	if (val === undefined) return {};
	if (!isPlainObject(val)) {
		throw new Error(
			`Invalid template file: ${filename} — '${fieldName}' must be an object`,
		);
	}
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(val)) {
		if (UNSAFE_KEYS.has(k)) continue;
		if (v === null || v === undefined || typeof v === "object") {
			throw new Error(
				`Invalid template file: ${filename} — '${fieldName}.${k}' must be a scalar value`,
			);
		}
		out[k] = String(v);
	}
	return out;
}

/**
 * Parses a spec string that may be JSON or YAML.
 * Auto-detects: if the trimmed string starts with `{`, parses as JSON;
 * otherwise parses as YAML. This is backward-compatible with existing
 * JSON-only ConfigMap `data.spec` fields.
 *
 * @param specStr Raw spec string from a ConfigMap or file.
 * @returns Parsed object.
 * @throws If the string cannot be parsed as a non-null YAML/JSON object.
 */
export function parseSpecString(specStr: string): Record<string, unknown> {
	if (typeof specStr !== "string") {
		throw new Error("Invalid pod spec: expected a YAML/JSON string");
	}
	const trimmed = specStr.trim();
	if (!trimmed) {
		throw new Error("Invalid pod spec: spec cannot be empty");
	}
	const parsed: unknown = yamlLoad(trimmed);
	if (!isPlainObject(parsed)) {
		throw new Error(
			"Invalid pod spec: expected a non-null YAML/JSON object (not array or primitive)",
		);
	}
	return parsed;
}

/**
 * Parses a template file's content (YAML or JSON) into a {@link LocalTemplate}.
 * The file must contain a wrapped format with `metadata` and `spec` keys.
 *
 * @param content Raw file content.
 * @param filename Filename used for extension-based format detection and fallback name.
 * @returns Parsed local template.
 * @throws If content is malformed or missing required fields.
 */
export function parseTemplateContent(
	content: string,
	filename: string,
): LocalTemplate {
	const ext = extname(filename).toLowerCase();
	const parsed: unknown = YAML_EXTS.has(ext)
		? yamlLoad(content)
		: JSON.parse(content);

	if (!isPlainObject(parsed)) {
		throw new Error(`Invalid template file: ${filename} — expected an object`);
	}

	if (parsed.metadata !== undefined && !isPlainObject(parsed.metadata)) {
		throw new Error(
			`Invalid template file: ${filename} — 'metadata' must be an object`,
		);
	}

	const metadata = (parsed.metadata ?? {}) as Record<string, unknown>;
	const spec = parsed.spec;

	if (!isPlainObject(spec)) {
		throw new Error(
			`Invalid template file: ${filename} — missing or invalid 'spec' field`,
		);
	}

	if (metadata.name !== undefined && typeof metadata.name !== "string") {
		throw new Error(
			`Invalid template file: ${filename} — 'metadata.name' must be a string`,
		);
	}

	const name =
		typeof metadata.name === "string" && metadata.name.trim()
			? metadata.name.trim()
			: basename(filename, extname(filename));
	const annotations = sanitizeStringRecord(
		metadata.annotations,
		"metadata.annotations",
		filename,
	);
	const customLabels = sanitizeStringRecord(
		metadata.labels,
		"metadata.labels",
		filename,
	);
	const labels = {
		[ANNOTATION_KEYS.POD_TEMPLATE]: "true",
		...customLabels,
	};
	const version = annotations[ANNOTATION_KEYS.TEMPLATE_VERSION] || "1.0.0";

	return { name, annotations, labels, spec, version };
}

/**
 * Lists all template files in a directory.
 * Reads `*.yaml`, `*.yml`, and `*.json` files (preferring `.yaml` > `.yml` > `.json`
 * when multiple files share the same stem) and parses each as a local template.
 * Files that fail to parse are logged as warnings and skipped.
 *
 * @param dir Absolute path to the templates directory.
 * @returns Array of parsed local templates.
 */
export function listLocalTemplates(dir: string): LocalTemplate[] {
	const templates: LocalTemplate[] = [];
	let entries: string[];

	try {
		entries = readdirSync(dir);
	} catch (err) {
		logger.warn("Could not read templates directory '{dir}': {error}", {
			dir,
			error: err,
		});
		return [];
	}

	const candidateFiles = entries
		.filter((entry) => SUPPORTED_EXTS.has(extname(entry).toLowerCase()))
		.sort((a, b) => {
			const extA = extname(a).toLowerCase();
			const extB = extname(b).toLowerCase();
			const stemA = basename(a, extA);
			const stemB = basename(b, extB);
			const stemCmp = stemA.localeCompare(stemB);
			if (stemCmp !== 0) return stemCmp;
			return (EXT_PRIORITY[extA] ?? 99) - (EXT_PRIORITY[extB] ?? 99);
		});

	const seenStems = new Set<string>();

	for (const entry of candidateFiles) {
		const ext = extname(entry).toLowerCase();
		const stem = basename(entry, ext);
		if (seenStems.has(stem)) continue;

		const fullPath = join(dir, entry);
		try {
			if (!statSync(fullPath).isFile()) continue;
			const content = readFileSync(fullPath, "utf-8");
			templates.push(parseTemplateContent(content, entry));
			seenStems.add(stem);
		} catch (err) {
			logger.warn("Skipping template file '{entry}' in '{dir}': {error}", {
				entry,
				dir,
				error: err,
			});
		}
	}

	logger.debug("Loaded {count} local templates from '{dir}'", {
		count: templates.length,
		dir,
	});
	return templates;
}

/**
 * Reads a single local template by name from a directory.
 * Tries `name.yaml`, `name.yml`, `name.json` in order, then falls back to scanning
 * valid templates in the directory for matching `metadata.name`.
 *
 * @param dir Absolute path to the templates directory.
 * @param name Template name (without extension).
 * @returns The parsed template, or `null` if not found.
 */
export function readLocalTemplate(
	dir: string,
	name: string,
): LocalTemplate | null {
	if (
		!name ||
		name.includes("/") ||
		name.includes("\\") ||
		name.includes("..") ||
		name.includes("\0")
	) {
		return null;
	}

	const resolvedBaseDir = resolve(dir);
	const candidates = [`${name}.yaml`, `${name}.yml`, `${name}.json`];

	for (const filename of candidates) {
		try {
			const fullPath = resolve(resolvedBaseDir, filename);
			const rel = relative(resolvedBaseDir, fullPath);
			if (
				!fullPath.startsWith(resolvedBaseDir + sep) ||
				rel.startsWith("..") ||
				isAbsolute(rel)
			) {
				return null;
			}
			if (!statSync(fullPath).isFile()) {
				continue;
			}
			const content = readFileSync(fullPath, "utf-8");
			return parseTemplateContent(content, filename);
		} catch {
			// File doesn't exist or can't be read — try next candidate
		}
	}

	const allTemplates = listLocalTemplates(resolvedBaseDir);
	return allTemplates.find((tmpl) => tmpl.name === name) ?? null;
}

/**
 * Tries to find a local or built-in template by name.
 * Checks custom `TEMPLATES_DIR` first, then the built-in templates directory.
 *
 * @param name Template name (without extension).
 * @returns The parsed template, or `null` if not found in any source.
 */
export function findLocalTemplate(name: string): LocalTemplate | null {
	const k8sCfg = config.k8s;
	if (k8sCfg.templatesDir) {
		const found = readLocalTemplate(k8sCfg.templatesDir, name);
		if (found) return found;
	}
	if (k8sCfg.builtinTemplates) {
		const found = readLocalTemplate(k8sCfg.builtinTemplatesDir, name);
		if (found) return found;
	}
	return null;
}
