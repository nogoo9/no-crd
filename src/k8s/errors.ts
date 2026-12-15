import type * as k8s from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { InvalidUserIdentityError } from "~/auth/index.js";

const logger = getLogger(["nogoo9", "k8s-errors"]);

const HTTP_STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	408: "Request Timeout",
	409: "Conflict",
	410: "Gone",
	413: "Payload Too Large",
	415: "Unsupported Media Type",
	422: "Unprocessable Entity",
	429: "Too Many Requests",
	500: "Internal Server Error",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
};

const NETWORK_ERROR_CODES = new Set([
	"ECONNREFUSED",
	"ENOTFOUND",
	"ETIMEDOUT",
	"ECONNRESET",
	"EHOSTUNREACH",
	"ENETUNREACH",
	"EAI_AGAIN",
	"ConnectionRefused",
	"UND_ERR_CONNECT_TIMEOUT",
]);

const NETWORK_ERROR_TOKENS = [
	"ECONNREFUSED",
	"ENOTFOUND",
	"ETIMEDOUT",
	"ECONNRESET",
	"ConnectionRefused",
	"EAI_AGAIN",
];

function isConnectivityError(err: unknown, message: string): boolean {
	if (NETWORK_ERROR_TOKENS.some((token) => message.includes(token))) {
		return true;
	}
	const visited = new Set<unknown>();
	const queue: Array<{ val: unknown; depth: number }> = [
		{ val: err, depth: 0 },
	];
	while (queue.length > 0) {
		const { val, depth } = queue.shift()!;
		if (!val || typeof val !== "object" || depth > 6 || visited.has(val)) {
			continue;
		}
		visited.add(val);
		const rec = val as Record<string, unknown>;
		if (typeof rec.code === "string" && NETWORK_ERROR_CODES.has(rec.code)) {
			return true;
		}
		if (
			typeof rec.message === "string" &&
			NETWORK_ERROR_TOKENS.some((token) =>
				(rec.message as string).includes(token),
			)
		) {
			return true;
		}
		if (rec.cause !== undefined) {
			queue.push({ val: rec.cause, depth: depth + 1 });
		}
		if (Array.isArray(rec.errors)) {
			for (const nested of rec.errors) {
				queue.push({ val: nested, depth: depth + 1 });
			}
		}
	}
	return false;
}

function formatStatusDetail(
	statusCode: number,
	body: unknown,
	err: unknown,
): string {
	if (body !== undefined && body !== null && body !== "") {
		return typeof body === "string" ? body : JSON.stringify(body);
	}
	if (err instanceof Error && err.message) {
		if (err.message.startsWith("HTTP-Code:")) {
			const match = err.message.match(
				/^HTTP-Code:[ \t]*\d+\r?\nMessage:[ \t]*([^\r\n]*)/,
			);
			const extracted = match?.[1]?.trim();
			if (extracted && extracted !== "undefined") {
				return extracted;
			}
		} else if (!err.message.includes("\nHeaders:")) {
			return err.message.trim();
		}
	}
	return HTTP_STATUS_TEXT[statusCode] ?? "Unknown error";
}

export interface CustomToolResult<
	T extends Record<string, unknown> = Record<string, unknown>,
> extends CallToolResult {
	content: Array<{ type: "text"; text: string }>;
	isError: true;
	code: number;
	message: string;
	structuredContent?: T;
}

interface K8sResponse {
	statusCode?: number;
	status?: number;
	body?: unknown;
}

/** Represents structured details extracted from a Kubernetes API error. */
export interface K8sErrorDetails {
	/** HTTP status code returned by the API server (e.g. 404, 409). */
	statusCode?: number;
	/** Response body from the API server (usually contains error message string or object). */
	body?: unknown;
}

/**
 * Normalizes a thrown error and attempts to extract Kubernetes API-specific HTTP details.
 *
 * @param err The thrown error object.
 * @returns Structured error details with statusCode and body if found.
 */
export function getK8sError(err: unknown): K8sErrorDetails {
	if (err instanceof InvalidUserIdentityError) {
		return {};
	}
	if (err && typeof err === "object") {
		const e = err as Record<string, unknown>;
		const resp =
			e.response && typeof e.response === "object"
				? (e.response as K8sResponse)
				: undefined;
		const statusCode =
			typeof e.code === "number" &&
			Number.isFinite(e.code) &&
			e.code >= 100 &&
			e.code <= 599
				? e.code
				: typeof resp?.statusCode === "number"
					? resp.statusCode
					: typeof resp?.status === "number"
						? resp.status
						: typeof e.statusCode === "number" &&
								(e.body !== undefined ||
									e.name === "ApiException" ||
									e.name === "FakeK8sApiError")
							? e.statusCode
							: undefined;
		const body = e.body ?? resp?.body;
		if (statusCode !== undefined) {
			return {
				statusCode,
				body,
			};
		}
	}
	return {};
}

/**
 * Formats a thrown error into a standard MCP tool execution error response.
 * Detects network timeout or unreachable API servers, mapping them to clear troubleshooting messages.
 *
 * @param kc The active KubeConfig configuration context.
 * @param err The thrown error object.
 * @returns MCP formatted error content and flag.
 */
export function errorResult<
	T extends Record<string, unknown> = Record<string, unknown>,
>(
	kc: k8s.KubeConfig,
	err: unknown,
	structuredContent?: T,
): CustomToolResult<T> {
	logger.debug("Generating errorResult format for error: {error}", {
		error: err,
	});
	let message: string;
	let code: number | undefined;
	const k8sErr = getK8sError(err);
	if (k8sErr.statusCode !== undefined) {
		const detail = formatStatusDetail(k8sErr.statusCode, k8sErr.body, err);
		message = `HTTP ${k8sErr.statusCode}: ${detail}`;
		code = k8sErr.statusCode;
	} else if (err instanceof Error) {
		message = err.message;
		if ("code" in err) {
			const e = err as unknown as Record<string, unknown>;
			if (typeof e.code === "number") {
				code = e.code;
			}
		}
	} else {
		message = String(err);
	}

	if (isConnectivityError(err, message)) {
		const server = kc.getCurrentCluster()?.server ?? "unknown";
		logger.warn(
			"Kubernetes connection error detected for API server: {server}",
			{ server },
		);
		message = `Cannot reach Kubernetes API server at ${server}. Is your cluster running? Run: kubectl cluster-info`;
		code = 503;
	}

	return {
		content: [{ type: "text" as const, text: `Error: ${message}` }],
		isError: true as const,
		code: code ?? 500,
		message,
		...(structuredContent ? { structuredContent } : {}),
	};
}

/**
 * Checks if a Kubernetes API error corresponds to HTTP 404 Not Found.
 */
export function isNotFound(error: unknown): boolean {
	const k8sErr = getK8sError(error);
	return k8sErr.statusCode === 404;
}

/**
 * Checks if a Kubernetes API error corresponds to HTTP 403 Forbidden.
 */
export function isForbidden(error: unknown): boolean {
	const k8sErr = getK8sError(error);
	return k8sErr.statusCode === 403;
}
