#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authSchema } from "./config/auth.js";
import { corsSchema } from "./config/cors.js";
import { k8sSchema } from "./config/k8s.js";
import { serverSchema } from "./config/server.js";
import { tlsSchema } from "./config/tls.js";
import { uiSchema } from "./config/ui.js";
import { APP_VERSION } from "./version.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const isSource = __filename.endsWith(".ts");
const targetFile = isSource
	? join(__dirname, "server-entry.ts")
	: join(__dirname, "server-entry.js");

function getCliSuffix(schemaKey: string, allowed: any): string {
	if (schemaKey === "namespace") return " <name>";
	if (schemaKey === "host") return " <hostname>";
	if (schemaKey === "logLevel") return " <level>";
	if (allowed === "Number" || schemaKey === "port") return " <number>";
	if (
		schemaKey.toLowerCase().includes("path") ||
		schemaKey.toLowerCase().includes("cert") ||
		schemaKey.toLowerCase().includes("key") ||
		schemaKey.toLowerCase().includes("ca")
	)
		return " <path>";
	if (schemaKey.toLowerCase().includes("scope")) return " <scope>";
	if (schemaKey.toLowerCase().includes("role")) return " <role>";
	if (schemaKey.toLowerCase().includes("origin")) return " <origin>";
	if (schemaKey.toLowerCase().includes("methods")) return " <methods>";
	if (schemaKey.toLowerCase().includes("headers")) return " <headers>";
	if (
		schemaKey.toLowerCase().includes("seconds") ||
		schemaKey.toLowerCase().includes("age") ||
		schemaKey === "maxAge"
	)
		return " <seconds>";
	return " <type>";
}

/**
 * Prints a helpful usage command-line guide showing all supported options
 * for running the nogoo9-no-crd CLI binary.
 */
function printHelp(): void {
	console.log(`Usage: nocrd9 [options]

Lightweight CLI tool to configure and start the nogoo9 MCP server.

Options:`);

	const schemas = [
		serverSchema,
		tlsSchema,
		corsSchema,
		k8sSchema,
		authSchema,
		uiSchema,
	];
	for (const schema of schemas) {
		for (const [schemaKey, item] of Object.entries(schema)) {
			if (item.cli && item.cli !== "-") {
				const suffix =
					typeof item.defaultVal === "boolean"
						? ""
						: getCliSuffix(schemaKey, item.allowed);
				const defaultStr =
					item.defaultVal !== undefined ? ` (default: ${item.defaultVal})` : "";
				const cliStr = `  ${item.cli}${suffix}`;
				const cleanDesc = item.description.replace(/`/g, "");
				console.log(`${cliStr.padEnd(29)} ${cleanDesc}${defaultStr}`);
			}
		}
	}

	console.log(
		`${"  -r, --runtime <type>".padEnd(29)} JS/TS runtime engine to use: bun, deno, node (default: bun)`,
	);
	console.log(
		`${"  -c, --check-permissions".padEnd(29)} Run Kubernetes RBAC permissions diagnostics and exit`,
	);
	console.log(`${"  -v, --version".padEnd(29)} Show version number and exit`);
	console.log(`${"  -h, --help".padEnd(29)} Show this help message`);
}

const ALLOW_EMPTY_SINGLE_ENV = new Set([
	"AUTH_REQUIRED_READ_SCOPE",
	"AUTH_REQUIRED_WRITE_SCOPE",
	"AUTH_REQUIRED_ADMIN_SCOPE",
	"AUTH_REQUIRED_READ_ROLE",
	"AUTH_REQUIRED_WRITE_ROLE",
	"AUTH_ADMIN_ROLE",
	"AUTH_DEFAULT_ROLE",
]);

const PORT_SCHEMA_KEYS = new Set([
	"port",
	"internalPort",
	"defaultWorkspacePort",
]);

const NON_NEGATIVE_INT_KEYS = new Set(["maxAge", "maxWorkspacesPerUser"]);

export class CliArgumentError extends Error {
	readonly exitCode: number;
	readonly showHelp: boolean;

	constructor(message: string, exitCode = 1, showHelp = false) {
		super(message);
		this.name = "CliArgumentError";
		this.exitCode = exitCode;
		this.showHelp = showHelp;
	}
}

export interface ResolvedCliConfig {
	action: "run" | "check-permissions" | "help" | "version";
	runtime: "bun" | "deno" | "node";
	resolvedValues: Map<string, unknown>;
	env: Record<string, string | undefined>;
}

function validateNumericCliArg(
	flag: string,
	schemaKey: string,
	rawVal: string,
): string {
	const trimmed = rawVal.trim();
	if (!trimmed) {
		throw new CliArgumentError(
			`Error: Invalid numeric value "${rawVal}" for ${flag}.`,
		);
	}
	const num = Number(trimmed);
	if (!Number.isFinite(num) || !Number.isInteger(num)) {
		throw new CliArgumentError(
			`Error: Invalid numeric value "${rawVal}" for ${flag}. Must be a finite integer.`,
		);
	}
	if (PORT_SCHEMA_KEYS.has(schemaKey)) {
		if (num < 1 || num > 65535) {
			throw new CliArgumentError(
				`Error: Invalid port "${rawVal}" for ${flag}. Must be between 1 and 65535.`,
			);
		}
	} else if (NON_NEGATIVE_INT_KEYS.has(schemaKey)) {
		if (num < 0) {
			throw new CliArgumentError(
				`Error: Invalid numeric value "${rawVal}" for ${flag}. Must be >= 0.`,
			);
		}
	} else if (num < 1) {
		throw new CliArgumentError(
			`Error: Invalid numeric value "${rawVal}" for ${flag}. Must be >= 1.`,
		);
	}
	return trimmed;
}

/**
 * Parses CLI arguments and resolves configuration values with precedence:
 * CLI flags > environment variables (first defined non-empty key) > schema defaults.
 */
export function resolveCliConfig(
	argv: string[],
	baseEnv: Record<string, string | undefined> = process.env,
): ResolvedCliConfig {
	const schemas = [
		serverSchema,
		tlsSchema,
		corsSchema,
		k8sSchema,
		authSchema,
		uiSchema,
	];
	const cliFlagsMap = new Map<string, { schemaKey: string; item: any }>();
	const resolvedValues = new Map<string, unknown>();

	// Initialize with defaults and env overrides
	for (const schema of schemas) {
		for (const [schemaKey, item] of Object.entries(schema)) {
			if (!item.env) continue;
			const envKeys = Array.isArray(item.env) ? item.env : [item.env];
			const primaryEnvKey = envKeys[0];
			if (!primaryEnvKey) continue;

			// Priority 1: env (first defined non-empty key wins; preserve "" for opt-out auth keys)
			let val: unknown;
			for (const envKey of envKeys) {
				const envVal = baseEnv[envKey];
				if (envVal !== undefined && envVal !== "") {
					val = envVal;
					break;
				}
				if (
					envKeys.length === 1 &&
					envVal === "" &&
					ALLOW_EMPTY_SINGLE_ENV.has(envKey)
				) {
					val = "";
					break;
				}
			}

			// Priority 2: schema defaultVal
			if (val === undefined) {
				val = item.defaultVal;
			}

			resolvedValues.set(primaryEnvKey, val);

			// Map CLI flags
			if (item.cli && item.cli !== "-") {
				const flags = item.cli.split(",").map((f: string) => f.trim());
				for (const flag of flags) {
					cliFlagsMap.set(flag, { schemaKey, item });
				}
			}
		}
	}

	let runtime: "bun" | "deno" | "node" = "bun";
	let checkPermissionsOnly = false;

	for (let i = 2; i < argv.length; i++) {
		const rawArg = argv[i];
		const eqIdx = rawArg.startsWith("-") ? rawArg.indexOf("=") : -1;
		const flag = eqIdx !== -1 ? rawArg.slice(0, eqIdx) : rawArg;
		const inlineVal = eqIdx !== -1 ? rawArg.slice(eqIdx + 1) : undefined;

		if (flag === "-c" || flag === "--check-permissions") {
			if (inlineVal !== undefined) {
				throw new CliArgumentError(
					`Error: Argument "${flag}" does not accept a value.`,
				);
			}
			checkPermissionsOnly = true;
		} else if (flag === "-r" || flag === "--runtime") {
			const val = inlineVal !== undefined ? inlineVal : argv[++i];
			if (!val || !["bun", "deno", "node"].includes(val)) {
				throw new CliArgumentError(
					`Error: Invalid runtime engine "${val}". Must be: bun, deno, node.`,
				);
			}
			runtime = val as "bun" | "deno" | "node";
		} else if (flag === "-v" || flag === "--version") {
			if (inlineVal !== undefined) {
				throw new CliArgumentError(
					`Error: Argument "${flag}" does not accept a value.`,
				);
			}
			return {
				action: "version",
				runtime,
				resolvedValues,
				env: { ...baseEnv },
			};
		} else if (flag === "-h" || flag === "--help") {
			return {
				action: "help",
				runtime,
				resolvedValues,
				env: { ...baseEnv },
			};
		} else {
			const matched = cliFlagsMap.get(flag);
			if (matched) {
				const { schemaKey, item } = matched;
				const envKeys = Array.isArray(item.env) ? item.env : [item.env];
				const primaryEnvKey = envKeys[0];

				if (typeof item.defaultVal === "boolean") {
					if (inlineVal !== undefined) {
						if (inlineVal !== "true" && inlineVal !== "false") {
							throw new CliArgumentError(
								`Error: Invalid boolean value "${inlineVal}" for ${flag}. Must be: true, false.`,
							);
						}
						resolvedValues.set(primaryEnvKey, inlineVal === "true");
					} else {
						const next = argv[i + 1];
						if (next === "true" || next === "false") {
							i += 1;
							resolvedValues.set(primaryEnvKey, next === "true");
						} else {
							resolvedValues.set(primaryEnvKey, true);
						}
					}
				} else {
					const val = inlineVal !== undefined ? inlineVal : argv[++i];
					if (val === undefined) {
						throw new CliArgumentError(
							`Error: Missing value for argument "${flag}".`,
						);
					}
					let normalizedVal = val;
					if (Array.isArray(item.allowed)) {
						if (!item.allowed.includes(val)) {
							throw new CliArgumentError(
								`Error: Invalid value "${val}" for ${flag}. Must be one of: ${item.allowed.join(", ")}.`,
							);
						}
					} else if (item.allowed === "Number") {
						normalizedVal = validateNumericCliArg(flag, schemaKey, val);
					}
					resolvedValues.set(primaryEnvKey, normalizedVal);
				}
			} else {
				throw new CliArgumentError(
					`Error: Unknown argument "${rawArg}".`,
					1,
					true,
				);
			}
		}
	}

	const env: Record<string, string | undefined> = { ...baseEnv };
	for (const [key, value] of resolvedValues.entries()) {
		if (value !== undefined && value !== null) {
			env[key] =
				typeof value === "boolean" ? (value ? "true" : "false") : String(value);
		}
	}

	return {
		action: checkPermissionsOnly ? "check-permissions" : "run",
		runtime,
		resolvedValues,
		env,
	};
}

/**
 * Entrypoint for the CLI utility. Parses process arguments, executes
 * inline RBAC permission check diagnostic commands, or spawns the main MCP server
 * process with the resolved configuration variables and runtime environment.
 */
async function main(): Promise<void> {
	let parsed: ResolvedCliConfig;
	try {
		parsed = resolveCliConfig(process.argv, process.env);
	} catch (err) {
		if (err instanceof CliArgumentError) {
			console.error(err.message);
			if (err.showHelp) {
				printHelp();
			}
			process.exit(err.exitCode);
		}
		throw err;
	}

	if (parsed.action === "version") {
		console.log(APP_VERSION);
		process.exit(0);
	}
	if (parsed.action === "help") {
		printHelp();
		process.exit(0);
	}

	const { runtime, resolvedValues, env } = parsed;
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) {
			process.env[key] = value;
		}
	}

	const mode = String(resolvedValues.get("MODE") ?? "cluster");
	const namespace = String(resolvedValues.get("NAMESPACE") ?? "nogoo9");

	if (parsed.action === "check-permissions") {
		console.log(`==> Running Kubernetes RBAC permission diagnostics...`);
		console.log(`    Access Mode: ${mode}`);
		console.log(`    Namespace  : ${namespace}`);
		console.log(
			"--------------------------------------------------------------------------------",
		);
		try {
			const { evaluatePermissions, initK8sContext } = await import(
				"~/k8s/index.js"
			);
			const k8sContext = initK8sContext();
			const report = await evaluatePermissions(k8sContext, namespace, mode);

			console.log("\n--- RBAC Permissions Check ---");
			for (const [res, verbs] of Object.entries(report.permissions)) {
				for (const [verb, allowed] of Object.entries(verbs)) {
					console.log(
						`  ${res.padEnd(20)} ${verb.padEnd(10)} [${allowed ? "✔ ALLOWED" : "❌ DENIED"}]`,
					);
				}
			}

			console.log("\n--- MCP Tools Availability ---");
			for (const tool of report.enabledTools) {
				console.log(`  ${tool.padEnd(30)} [✔ ENABLED]`);
			}
			for (const tool of report.disabledTools) {
				console.log(
					`  ${tool.padEnd(30)} [❌ DISABLED] (missing RBAC permissions)`,
				);
			}

			console.log("\nDiagnostics completed successfully.");
			process.exit(0);
		} catch (err) {
			console.error("\nError during diagnostics:", err);
			process.exit(1);
		}
	}

	if (!existsSync(targetFile)) {
		console.error(`Error: Target entrypoint file not found: ${targetFile}`);
		process.exit(1);
	}

	const tlsCert = resolvedValues.get("TLS_CERT");
	const tlsKey = resolvedValues.get("TLS_KEY");
	const tlsCa = resolvedValues.get("TLS_CA");

	if (tlsCert || tlsKey || tlsCa) {
		if (!tlsCert || !tlsKey) {
			console.error(
				"Error: Both --tls-cert and --tls-key must be specified to enable HTTPS (even when using --tls-ca).",
			);
			process.exit(1);
		}
	}

	let runCmd = "";
	let runArgs: string[] = [];

	if (runtime === "bun") {
		runCmd = "bun";
		runArgs = isSource ? ["run", targetFile] : [targetFile];
	} else if (runtime === "deno") {
		runCmd = "deno";
		runArgs = ["run", "--allow-all", targetFile];
	} else if (runtime === "node") {
		if (isSource) {
			runCmd = "npx";
			runArgs = ["tsx", targetFile];
		} else {
			runCmd = "node";
			runArgs = [targetFile];
		}
	}

	console.error(`==> Starting MCP server via ${runtime}...`);
	console.error(
		`    Config: Host=${env.HOST ?? "0.0.0.0"}, Transport=${env.TRANSPORT ?? "http"}, Mode=${env.MODE ?? "cluster"}, Namespace=${env.NAMESPACE ?? "nogoo9"}, Port=${env.PORT ?? "3000"}, InternalPort=${env.INTERNAL_PORT ?? "3001"}, TrustProxy=${env.TRUST_PROXY ?? "false"}, LogLevel=${env.LOG_LEVEL ?? "info"}${
			env.TLS_CERT ? ", HTTPS=enabled" : ""
		}, CORSOrigin=${env.CORS_ALLOWED_ORIGIN ?? "*"}`,
	);
	console.error(`    Command: ${runCmd} ${runArgs.join(" ")}`);
	console.error(
		"--------------------------------------------------------------------------------",
	);

	const child = spawn(runCmd, runArgs, {
		env,
		stdio: "inherit",
	});

	child.on("error", (err) => {
		console.error(`Error: Failed to start ${runCmd}: ${err.message}`);
		process.exit(1);
	});

	child.on("exit", (code, signal) => {
		if (signal) {
			console.error(`Server process terminated by signal ${signal}`);
			process.exit(1);
		}
		process.exit(code ?? 0);
	});
}

function isMainModule(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		const resolvedEntry = realpathSync(entry);
		const resolvedSelf = realpathSync(__filename);
		return process.platform === "win32"
			? resolvedEntry.toLowerCase() === resolvedSelf.toLowerCase()
			: resolvedEntry === resolvedSelf;
	} catch {
		return false;
	}
}

if (isMainModule()) {
	main().catch((err) => {
		console.error("CLI failure:", err);
		process.exit(1);
	});
}
