import net from "node:net";
import { getLogger } from "@logtape/logtape";
import { extractUserIdentity, InvalidUserIdentityError } from "~/auth/index.js";
import { config } from "~/config/index.js";
import {
	DEFAULT_NAMESPACE,
	extractTokenFromCookie,
	getSessionKey,
	MODE,
	reconstructSessionPayload,
	resolveNamespace,
	verifySessionCookie,
	verifyToken,
} from "~/k8s/index.js";
import { getBasePrefix, getRequestHostAndProto } from "./helpers.js";
import {
	authorizeAndResolveWorkspaceProxy,
	buildSanitizedUpstreamHeaders,
} from "./proxy-common.js";

const logger = getLogger(["nogoo9", "ws-proxy"]);

const REDACTED_LOG_HEADERS = new Set([
	"authorization",
	"x-workspace-jwt",
	"cookie",
]);

function hasControlChars(val: string): boolean {
	return /[\r\n\0]/.test(val);
}

function rejectUpgrade(
	socket: any,
	status: number,
	reasonPhrase: string,
): void {
	try {
		socket.write(
			`HTTP/1.1 ${status} ${reasonPhrase}\r\nConnection: close\r\n\r\n`,
		);
		socket.destroy();
	} catch (_) {}
}

/**
 * Redacts sensitive auth/cookie headers from serialized raw HTTP upgrade requests
 * before writing INFO logs.
 */
export function redactUpgradeRequestForLog(rawRequest: string): string {
	return rawRequest
		.split("\r\n")
		.map((line) => {
			const colonIdx = line.indexOf(":");
			if (colonIdx === -1) return line;
			const name = line.slice(0, colonIdx).trim().toLowerCase();
			if (REDACTED_LOG_HEADERS.has(name)) {
				return `${line.slice(0, colonIdx)}: [REDACTED]`;
			}
			return line;
		})
		.join("\r\n");
}

/**
 * WebSocket Reverse Proxy Handler
 *
 * Intercepts HTTP Upgrade requests targeting workspace routes (/route/:workspaceId/*)
 * and proxies TCP socket streams directly to target pod IPs.
 */
export function registerUpgradeHandler(
	app: any,
	deps: {
		getK8sContext: () => any;
	},
): void {
	const basePrefix = getBasePrefix();

	function handleUpgradeRequest(req: any, socket: any, head: any) {
		if (socket.parser) {
			socket.parser.onIncoming = null;
			socket.parser = null;
		}
		if (req.socket?.parser) {
			req.socket.parser.onIncoming = null;
			req.socket.parser = null;
		}
		socket.removeAllListeners("data");
		socket.removeAllListeners("timeout");

		let upstreamSocket: net.Socket | null = null;
		const clientBuffer: any[] = [];
		if (head && head.length > 0) {
			clientBuffer.push(head);
		}
		const onClientData = (chunk: any) => {
			if (
				upstreamSocket &&
				!upstreamSocket.destroyed &&
				upstreamSocket.writable
			) {
				upstreamSocket.write(chunk);
			} else {
				clientBuffer.push(chunk);
			}
		};
		socket.on("data", onClientData);

		(async () => {
			const url = req.url || "";
			if (hasControlChars(url)) {
				logger.warn("WebSocket upgrade rejected: control chars in URL");
				return rejectUpgrade(socket, 400, "Bad Request");
			}

			for (const [k, v] of Object.entries(req.headers || {})) {
				if (hasControlChars(k)) {
					return rejectUpgrade(socket, 400, "Bad Request");
				}
				const vals = Array.isArray(v) ? v : v !== undefined ? [v] : [];
				for (const item of vals) {
					if (hasControlChars(String(item))) {
						return rejectUpgrade(socket, 400, "Bad Request");
					}
				}
			}

			const qIndex = url.indexOf("?");
			const pathname = qIndex !== -1 ? url.substring(0, qIndex) : url;
			const query = qIndex !== -1 ? url.substring(qIndex) : "";

			let requestPath = pathname;
			if (basePrefix && requestPath.startsWith(basePrefix)) {
				requestPath = requestPath.substring(basePrefix.length);
			}

			const routeMatch = requestPath.match(/^\/route\/([^/]+)(.*)$/);
			if (!routeMatch) {
				return rejectUpgrade(socket, 400, "Bad Request");
			}

			const workspaceId = routeMatch[1];
			logger.info(
				"Handling WebSocket upgrade request for workspace {workspaceId} path {path}",
				{ workspaceId, path: routeMatch[2] || "/" },
			);

			let token: string | null = null;
			let jwtPayload: Record<string, unknown> | undefined;
			let usedSessionCookie = false;
			let invalidIdentityError: InvalidUserIdentityError | undefined;
			let authError: Error | null = null;

			if (config.auth.enabled) {
				const authHeader = req.headers.authorization;
				if (
					typeof authHeader === "string" &&
					authHeader.toLowerCase().startsWith("bearer ")
				) {
					token = authHeader.substring(7);
				} else {
					try {
						const urlObj = new URL(url, "http://localhost");
						token = urlObj.searchParams.get("token");
					} catch (_) {}
					if (!token) {
						token =
							extractTokenFromCookie(req.headers.cookie, "nocr_token") || null;
					}
				}

				const sessKey = getSessionKey();
				if (!token && sessKey) {
					const sessCookie = extractTokenFromCookie(
						req.headers.cookie,
						"nocr_sess",
					);
					if (sessCookie) {
						const verifiedSess = verifySessionCookie(sessCookie, sessKey);
						if (verifiedSess) {
							jwtPayload = reconstructSessionPayload(
								verifiedSess.sub,
								verifiedSess.roles,
								verifiedSess.scopes,
							);
							usedSessionCookie = true;
						}
					}
				}

				if (!jwtPayload && token) {
					try {
						let expectedAudience: string | undefined;
						try {
							const { host, proto } = getRequestHostAndProto({
								headers: req.headers,
								protocol: req.socket?.encrypted ? "https" : "http",
								server: app,
							});
							expectedAudience = `${proto}://${host}${basePrefix}`;
						} catch (_) {}
						jwtPayload = await verifyToken(token, expectedAudience);
						extractUserIdentity(jwtPayload, config.auth.subJsonPath);
					} catch (err) {
						if (err instanceof InvalidUserIdentityError) {
							invalidIdentityError = err;
							jwtPayload = undefined;
						} else {
							authError = err instanceof Error ? err : new Error(String(err));
							jwtPayload = undefined;
						}
					}
				}
			}

			const ns = resolveNamespace(undefined, MODE, DEFAULT_NAMESPACE);
			const k8sCtx = deps.getK8sContext();

			const resolution = await authorizeAndResolveWorkspaceProxy({
				k8sContext: k8sCtx,
				namespace: ns,
				workspaceId,
				rawPath: url,
				method: req.method || "GET",
				jwtPayload,
				rawToken: token,
				usedSessionCookie,
				basePrefix,
				invalidIdentityError,
				authError,
			});

			if (!resolution.ok) {
				logger.warn(
					"WebSocket upgrade rejected ({status} {error}): {message}",
					{
						status: resolution.status,
						error: resolution.error,
						message: resolution.message,
					},
				);
				return rejectUpgrade(socket, resolution.status, resolution.error);
			}

			const { podIP, port, upstreamPath } = resolution;

			logger.info(
				"Proxying WebSocket to upstream {podIP}:{port} path {upstreamPath} (socket constructor: {ctor})",
				{
					podIP,
					port,
					upstreamPath,
					ctor: socket?.constructor?.name || "unknown",
				},
			);

			if (typeof socket.setNoDelay === "function") {
				socket.setNoDelay(true);
			}

			upstreamSocket = net.connect(Number(port), podIP, () => {
				if (upstreamSocket && typeof upstreamSocket.setNoDelay === "function") {
					upstreamSocket.setNoDelay(true);
				}

				const fullUpstreamPath = upstreamPath + query;
				if (hasControlChars(fullUpstreamPath)) {
					upstreamSocket?.destroy();
					return rejectUpgrade(socket, 400, "Bad Request");
				}

				const headersToSend = buildSanitizedUpstreamHeaders({
					incomingHeaders: req.headers,
					annotations: resolution.annotations,
					jwtPayload: resolution.jwtPayload,
					rawToken: resolution.rawToken,
					isAdmin: resolution.isAdmin,
				});
				headersToSend.host = `${podIP}:${port}`;

				let rawRequest = `${req.method} ${fullUpstreamPath} HTTP/${req.httpVersion}\r\n`;
				for (const [key, value] of Object.entries(headersToSend)) {
					if (value === undefined) continue;
					const strVal = String(value);
					if (hasControlChars(key) || hasControlChars(strVal)) {
						upstreamSocket?.destroy();
						return rejectUpgrade(socket, 400, "Bad Request");
					}
					rawRequest += `${key}: ${strVal}\r\n`;
				}
				rawRequest += "\r\n";

				if (upstreamSocket) {
					logger.info(
						"WebSocket proxy: writing request to upstream:\n{rawRequest}",
						{ rawRequest: redactUpgradeRequestForLog(rawRequest) },
					);
					upstreamSocket.write(rawRequest);

					if (head && head.length > 0) {
						logger.info(
							"WebSocket proxy: writing head of length {length} to upstream",
							{ length: head.length },
						);
						upstreamSocket.write(head);
					}
				}

				let handshakeComplete = false;
				for (const buf of clientBuffer) {
					if (upstreamSocket) {
						upstreamSocket.write(buf);
					}
				}
				clientBuffer.length = 0;

				if (upstreamSocket) {
					upstreamSocket.on("data", (chunk: any) => {
						logger.info(
							"WebSocket proxy: upstream sent {length} bytes: {preview}",
							{
								length: chunk.length,
								preview: chunk
									.slice(0, 100)
									.toString()
									.trim()
									.replace(/\r\n/g, "\\r\\n"),
							},
						);
						if (!handshakeComplete) {
							handshakeComplete = true;
							socket.write(chunk);
							if (typeof socket.resume === "function") {
								logger.info(
									"WebSocket proxy: handshake complete, resuming client socket",
								);
								socket.resume();
							} else {
								logger.info(
									"WebSocket proxy: client socket does not support resume",
								);
							}
						} else {
							socket.write(chunk);
						}
					});
				}
			});

			upstreamSocket.on("error", (err: any) => {
				logger.error("WebSocket upstream socket error: {error}", {
					error: err,
				});
				socket.destroy();
			});

			socket.on("error", (err: any) => {
				logger.debug("WebSocket client socket error: {error}", { error: err });
				if (upstreamSocket) {
					upstreamSocket.destroy();
				}
			});

			upstreamSocket.on("close", () => {
				logger.info("WebSocket proxy: upstream socket closed");
				socket.destroy();
			});

			socket.on("close", () => {
				logger.info("WebSocket proxy: client socket closed");
				if (upstreamSocket) {
					upstreamSocket.destroy();
				}
			});
		})();
	}

	const originalEmit = app.server.emit;
	app.server.emit = function (this: any, event: string, ...args: any[]) {
		if (event === "upgrade") {
			const req = args[0];
			const socket = args[1];
			const head = args[2];
			const url = req.url || "";
			let requestPath = url;
			const qIndex = requestPath.indexOf("?");
			if (qIndex !== -1) {
				requestPath = requestPath.substring(0, qIndex);
			}
			if (basePrefix && requestPath.startsWith(basePrefix)) {
				requestPath = requestPath.substring(basePrefix.length);
			}
			if (requestPath.startsWith("/route/")) {
				handleUpgradeRequest(req, socket, head);
				return true;
			}
		}
		return originalEmit.apply(this, [event, ...args] as any);
	};

	app.server.on("upgrade", () => {});
}
