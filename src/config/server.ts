import { getLogger } from "@logtape/logtape";
import { getEnv, parseConfig } from "./helpers.js";
import type { SchemaItem } from "./types.js";

const logger = getLogger(["nogoo9", "config", "server"]);

function parseBoundedIntEnv(
	envKeys: string | string[],
	defaultVal: number,
	min: number,
	max: number | undefined,
	label: string,
): number {
	const val = getEnv(envKeys);
	if (val === undefined) return defaultVal;
	const parsed = Number(val);
	if (
		!Number.isFinite(parsed) ||
		!Number.isInteger(parsed) ||
		parsed < min ||
		(max !== undefined && parsed > max)
	) {
		logger.warn(
			"Invalid {label} value: {val}. Falling back to default {defaultVal}.",
			{ label, val, defaultVal },
		);
		return defaultVal;
	}
	return parsed;
}

export type TrustProxyConfig = boolean | number | string | string[];

/**
 * Parses `TRUST_PROXY` configuration strings into a Fastify `trustProxy` value.
 */
export function parseTrustProxy(raw?: string): TrustProxyConfig {
	if (raw === undefined) {
		return false;
	}
	const trimmed = raw.trim();
	if (trimmed === "" || trimmed.toLowerCase() === "false") {
		return false;
	}
	if (trimmed.toLowerCase() === "true") {
		return true;
	}
	if (/^\d+$/.test(trimmed)) {
		return Number(trimmed);
	}
	if (trimmed.includes(",")) {
		const parts = trimmed
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean);
		return parts.length > 0 ? parts : false;
	}
	return trimmed;
}

export const serverSchema = {
	transport: {
		cli: "-t, --transport",
		env: "TRANSPORT",
		defaultVal: "http",
		allowed: ["http", "stdio", "both"],
		description:
			"Server transport mode. `both` fires up both transports simultaneously.",
		get value(): string {
			return getEnv(this.env) ?? this.defaultVal;
		},
	} satisfies SchemaItem<string>,

	port: {
		cli: "-p, --port",
		env: "PORT",
		defaultVal: 3000,
		allowed: "Number",
		description: "HTTP server port for SSE transport.",
		get value(): number {
			return parseBoundedIntEnv(this.env, this.defaultVal, 1, 65535, "PORT");
		},
	} satisfies SchemaItem<number>,

	internalPort: {
		cli: "--internal-port",
		env: "INTERNAL_PORT",
		defaultVal: 3001,
		allowed: "Number",
		description:
			"Pod-internal HTTP port for peer session-key exchange (never exposed on Service/Ingress).",
		get value(): number {
			return parseBoundedIntEnv(
				this.env,
				this.defaultVal,
				1,
				65535,
				"INTERNAL_PORT",
			);
		},
	} satisfies SchemaItem<number>,

	trustProxy: {
		cli: "--trust-proxy",
		env: "TRUST_PROXY",
		defaultVal: "false" as TrustProxyConfig,
		allowed: "String",
		description:
			"Fastify trustProxy setting (false, true, hop count, loopback, or comma-separated CIDRs).",
		get value(): TrustProxyConfig {
			return parseTrustProxy(getEnv(this.env) ?? "false");
		},
	} satisfies SchemaItem<TrustProxyConfig>,

	host: {
		cli: "-H, --host",
		env: "HOST",
		defaultVal: "0.0.0.0",
		allowed: "String",
		description: "Host interface to bind the HTTP/SSE server to.",
		get value(): string {
			return getEnv(this.env) ?? this.defaultVal;
		},
	} satisfies SchemaItem<string>,

	baseUrl: {
		cli: "--base-url",
		env: "BASE_URL",
		defaultVal: "",
		allowed: "Path string",
		description:
			"Base URL path prefix for hosting behind a reverse proxy (e.g. `/gateway/no-crd`).",
		get value(): string {
			return getEnv(this.env) ?? this.defaultVal;
		},
	} satisfies SchemaItem<string>,

	stateless: {
		cli: "-",
		env: "STATELESS",
		defaultVal: false,
		allowed: ["true", "false"],
		description: "Enable stateless request handling (no session affinity).",
		get value(): boolean {
			return getEnv(this.env) === "true";
		},
	} satisfies SchemaItem<boolean>,

	logLevel: {
		cli: "-l, --log-level",
		env: "LOG_LEVEL",
		defaultVal: "info",
		allowed: ["debug", "info", "warning", "error", "fatal"],
		description: "Logging verbosity filter.",
		get value(): string {
			return getEnv(this.env) ?? this.defaultVal;
		},
	} satisfies SchemaItem<string>,

	logFile: {
		cli: "-",
		env: "LOG_FILE",
		defaultVal: "nogoo9-mcp.log",
		allowed: "String",
		description: "Output file path for file logging.",
		get value(): string {
			return getEnv(this.env) ?? this.defaultVal;
		},
	} satisfies SchemaItem<string>,

	rateLimitMax: {
		cli: "-",
		env: "RATE_LIMIT_MAX",
		defaultVal: 100,
		allowed: "Number",
		description: "Maximum requests allowed per window for rate limited routes.",
		get value(): number {
			return parseBoundedIntEnv(
				this.env,
				this.defaultVal,
				1,
				undefined,
				"RATE_LIMIT_MAX",
			);
		},
	} satisfies SchemaItem<number>,

	rateLimitWindow: {
		cli: "-",
		env: "RATE_LIMIT_WINDOW",
		defaultVal: 60000,
		allowed: "Number",
		description: "Time window in milliseconds for rate limited routes.",
		get value(): number {
			return parseBoundedIntEnv(
				this.env,
				this.defaultVal,
				1,
				undefined,
				"RATE_LIMIT_WINDOW",
			);
		},
	} satisfies SchemaItem<number>,

	proxyTimeout: {
		cli: "--proxy-timeout",
		env: "PROXY_TIMEOUT",
		defaultVal: 120000,
		allowed: "Number",
		description:
			"Timeout in milliseconds for the routing proxy upstream requests.",
		get value(): number {
			return parseBoundedIntEnv(
				this.env,
				this.defaultVal,
				1,
				undefined,
				"PROXY_TIMEOUT",
			);
		},
	} satisfies SchemaItem<number>,

	proxyKeepAlive: {
		cli: "--proxy-keep-alive",
		env: "PROXY_KEEP_ALIVE",
		defaultVal: true,
		allowed: ["true", "false"],
		description:
			"Enable TCP keep-alive for the routing proxy upstream requests.",
		get value(): boolean {
			const val = getEnv(this.env);
			if (val === undefined) return this.defaultVal;
			return val === "true";
		},
	} satisfies SchemaItem<boolean>,
};

export const serverConfig = parseConfig(serverSchema);
