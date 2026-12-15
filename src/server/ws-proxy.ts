import net from "node:net";
import { getLogger } from "@logtape/logtape";
import {
	computeRefreshCookieTtl,
	computeTokenCookieTtl,
	extractUserIdentity,
	formatClearCookie,
	formatCookie,
	InvalidUserIdentityError,
	resolveCookieSecure,
} from "~/auth/index.js";
import { config } from "~/config/index.js";
import {
	createSessionCookie,
	DEFAULT_NAMESPACE,
	decryptRefreshToken,
	encryptRefreshToken,
	extractTokenFromCookie,
	getSessionKey,
	MODE,
	reconstructSessionPayload,
	resolveNamespace,
	verifySessionCookie,
	verifyToken,
} from "~/k8s/index.js";
import { OidcRefreshError, performTokenRefresh } from "./auth.js";
import { getBasePrefix, getRequestHostAndProto } from "./helpers.js";
import {
	authorizeAndResolveWorkspaceProxy,
	buildSanitizedUpstreamHeaders,
	type ProxyRefreshAttemptResult,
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
	extraHeaders: string[] = [],
): void {
	try {
		const extra = extraHeaders.map((h) => `${h}\r\n`).join("");
		socket.write(
			`HTTP/1.1 ${status} ${reasonPhrase}\r\nConnection: close\r\n${extra}\r\n`,
		);
		socket.destroy();
	} catch (_) {}
}

function buildUpgradeRefreshCookies(input: {
	refreshed: ProxyRefreshAttemptResult;
	sessKey: string;
	basePrefix: string;
	workspaceId: string;
	secureCookie: boolean;
	includeTokenCookie: boolean;
}): string[] {
	const {
		refreshed,
		sessKey,
		basePrefix,
		workspaceId,
		secureCookie,
		includeTokenCookie,
	} = input;
	const sessionCookiePath = `${basePrefix}/`;
	const cookies: string[] = [];

	const sessCookie = createSessionCookie(
		refreshed.jwtPayload,
		sessKey,
		config.auth.sessionTtlSeconds,
		config.auth.subJsonPath,
		config.auth.rolesJsonPath,
		config.auth.scopeJsonPath,
	);
	cookies.push(
		formatCookie(
			"nocr_sess",
			sessCookie,
			{
				path: sessionCookiePath,
				httpOnly: true,
				sameSite: "Lax",
				maxAge: config.auth.sessionTtlSeconds,
			},
			secureCookie,
		),
	);

	const encryptedRefresh = encryptRefreshToken(
		refreshed.rotatedRefreshToken,
		sessKey,
	);
	const refreshTtl = computeRefreshCookieTtl(refreshed.refreshExpiresIn);
	cookies.push(
		formatCookie(
			"nocr_refresh",
			encryptedRefresh,
			{
				path: sessionCookiePath,
				httpOnly: true,
				sameSite: "Lax",
				maxAge: refreshTtl,
			},
			secureCookie,
		),
	);

	if (includeTokenCookie && refreshed.token) {
		const tokenPath = `${basePrefix}/route/${workspaceId}/`;
		const tokenTtl = computeTokenCookieTtl(refreshed.jwtPayload);
		if (tokenTtl > 0) {
			cookies.push(
				formatCookie(
					"nocr_token",
					refreshed.token,
					{
						path: tokenPath,
						httpOnly: true,
						sameSite: "Lax",
						maxAge: tokenTtl,
					},
					secureCookie,
				),
			);
		} else {
			cookies.push(formatClearCookie("nocr_token", tokenPath, secureCookie));
		}
	}

	return cookies;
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
		let upstreamConnected = false;
		let handshakeComplete = false;
		const clientBuffer: any[] = [];
		if (head && head.length > 0) {
			clientBuffer.push(head);
		}
		const onClientData = (chunk: any) => {
			if (
				upstreamConnected &&
				upstreamSocket &&
				!upstreamSocket.destroyed &&
				upstreamSocket.writable
			) {
				const ok = upstreamSocket.write(chunk);
				if (ok === false && typeof socket.pause === "function") {
					socket.pause();
					upstreamSocket.once("drain", () => {
						if (!socket.destroyed && typeof socket.resume === "function") {
							socket.resume();
						}
					});
				}
			} else {
				clientBuffer.push(chunk);
			}
		};
		socket.on("data", onClientData);

		const runUpgrade = async () => {
			try {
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
				if (basePrefix) {
					if (!requestPath.startsWith(`${basePrefix}/`)) {
						return rejectUpgrade(socket, 404, "Not Found");
					}
					requestPath = requestPath.substring(basePrefix.length);
				}

				const routeMatch = requestPath.match(/^\/route\/([^/]+)(.*)$/);
				if (!routeMatch) {
					return rejectUpgrade(socket, 400, "Bad Request");
				}

				const workspaceId = routeMatch[1]!;
				logger.info(
					"Handling WebSocket upgrade request for workspace {workspaceId} path {path}",
					{ workspaceId, path: routeMatch[2] || "/" },
				);

				let token: string | null = null;
				let tokenSource: "bearer" | "query" | "cookie" | null = null;
				let jwtPayload: Record<string, unknown> | undefined;
				let usedSessionCookie = false;
				let invalidIdentityError: InvalidUserIdentityError | undefined;
				let authError: Error | null = null;
				let preRefreshed: ProxyRefreshAttemptResult | null = null;
				const clearCookiesOnReject: string[] = [];

				const wsRequestMeta = {
					headers: req.headers,
					protocol: req.socket?.encrypted ? "https" : "http",
					socket: req.socket,
					server: app,
				};
				const secureCookie = resolveCookieSecure(wsRequestMeta);

				if (config.auth.enabled) {
					const authHeader = req.headers.authorization;
					if (
						typeof authHeader === "string" &&
						authHeader.toLowerCase().startsWith("bearer ")
					) {
						token = authHeader.substring(7);
						tokenSource = "bearer";
					} else {
						try {
							const urlObj = new URL(url, "http://localhost");
							const queryToken = urlObj.searchParams.get("token");
							if (queryToken) {
								token = queryToken;
								tokenSource = "query";
							}
						} catch (_) {}
						if (!token) {
							const cookieToken = extractTokenFromCookie(
								req.headers.cookie,
								"nocr_token",
							);
							if (cookieToken) {
								token = cookieToken;
								tokenSource = "cookie";
							}
						}
					}

					const sessKey = getSessionKey();
					const trySessCookie = () => {
						if (!sessKey) return false;
						const sessCookie = extractTokenFromCookie(
							req.headers.cookie,
							"nocr_sess",
						);
						if (!sessCookie) return false;
						const verifiedSess = verifySessionCookie(sessCookie, sessKey);
						if (!verifiedSess) return false;
						jwtPayload = reconstructSessionPayload(
							verifiedSess.sub,
							verifiedSess.roles,
							verifiedSess.scopes,
						);
						usedSessionCookie = true;
						authError = null;
						return true;
					};

					if (!token && sessKey) {
						trySessCookie();
					}

					if (!jwtPayload && token) {
						try {
							let expectedAudience: string | undefined;
							try {
								const { host, proto } = getRequestHostAndProto(wsRequestMeta);
								expectedAudience = `${proto}://${host}${basePrefix}`;
							} catch (_) {}
							jwtPayload = await verifyToken(token, expectedAudience);
							extractUserIdentity(jwtPayload, config.auth.subJsonPath);
						} catch (err) {
							if (err instanceof InvalidUserIdentityError) {
								invalidIdentityError = err;
								jwtPayload = undefined;
								token = null;
								authError = err;
							} else {
								authError = err instanceof Error ? err : new Error(String(err));
								jwtPayload = undefined;
								token = null;
							}
						}
					}

					// Authorize via nocr_sess BEFORE attempting nocr_refresh so unauthorized
					// callers cannot burn single-use refresh tokens prior to receiving 403.
					if (
						!jwtPayload &&
						!invalidIdentityError &&
						tokenSource === "cookie" &&
						sessKey
					) {
						trySessCookie();
					}

					if (!jwtPayload && !invalidIdentityError && sessKey) {
						const refreshCookie = extractTokenFromCookie(
							req.headers.cookie,
							"nocr_refresh",
						);
						if (refreshCookie) {
							const decryptedRefresh = decryptRefreshToken(
								refreshCookie,
								sessKey,
							);
							if (decryptedRefresh) {
								try {
									const result = await performTokenRefresh(
										wsRequestMeta,
										decryptedRefresh,
										sessKey,
										basePrefix,
									);
									extractUserIdentity(
										result.jwtPayload,
										config.auth.subJsonPath,
									);
									jwtPayload = result.jwtPayload;
									token = result.token;
									authError = null;
									preRefreshed = result;
								} catch (err) {
									if (err instanceof InvalidUserIdentityError) {
										invalidIdentityError = err;
										jwtPayload = undefined;
										token = null;
										authError = err;
									} else if (
										err instanceof OidcRefreshError &&
										err.isDefinitiveRejection
									) {
										clearCookiesOnReject.push(
											formatClearCookie(
												"nocr_refresh",
												`${basePrefix}/`,
												secureCookie,
											),
										);
									}
								}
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
					isWebSocket: true,
					jwtPayload,
					rawToken: token,
					usedSessionCookie,
					basePrefix,
					invalidIdentityError,
					authError,
					attemptRefresh: async () => {
						const sessKey = getSessionKey();
						const refreshCookie = extractTokenFromCookie(
							req.headers.cookie,
							"nocr_refresh",
						);
						if (!sessKey || !refreshCookie) return null;
						const decryptedRefresh = decryptRefreshToken(
							refreshCookie,
							sessKey,
						);
						if (!decryptedRefresh) return null;
						try {
							const result = await performTokenRefresh(
								wsRequestMeta,
								decryptedRefresh,
								sessKey,
								basePrefix,
							);
							extractUserIdentity(result.jwtPayload, config.auth.subJsonPath);
							return result;
						} catch (err) {
							if (err instanceof InvalidUserIdentityError) {
								throw err;
							}
							if (
								err instanceof OidcRefreshError &&
								err.isDefinitiveRejection
							) {
								clearCookiesOnReject.push(
									formatClearCookie(
										"nocr_refresh",
										`${basePrefix}/`,
										secureCookie,
									),
								);
							}
							return null;
						}
					},
				});

				let setCookiesForResponse: string[] = [];
				const getExtraCookieHeaders = () =>
					(setCookiesForResponse.length > 0
						? setCookiesForResponse
						: clearCookiesOnReject
					).map((c) => `Set-Cookie: ${c}`);

				const effectiveRefreshed = resolution.refreshed ?? preRefreshed;
				const sessKey = getSessionKey();
				setCookiesForResponse =
					effectiveRefreshed && sessKey
						? buildUpgradeRefreshCookies({
								refreshed: effectiveRefreshed,
								sessKey,
								basePrefix,
								workspaceId,
								secureCookie,
								includeTokenCookie: resolution.ok,
							})
						: clearCookiesOnReject;

				if (!resolution.ok) {
					logger.warn(
						"WebSocket upgrade rejected ({status} {error}): {message}",
						{
							status: resolution.status,
							error: resolution.error,
							message: resolution.message,
						},
					);
					const extraHeaders: string[] = [];
					if (resolution.status === 405 && resolution.allowMethods?.length) {
						extraHeaders.push(`Allow: ${resolution.allowMethods.join(", ")}`);
					}
					extraHeaders.push(...getExtraCookieHeaders());
					return rejectUpgrade(
						socket,
						resolution.status,
						resolution.error,
						extraHeaders,
					);
				}

				const { podIP, port, upstreamPath } = resolution;
				const portNum = Number(port);
				if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
					logger.warn(
						"WebSocket upgrade rejected: invalid target port {port}",
						{ port },
					);
					return rejectUpgrade(
						socket,
						502,
						"Bad Gateway",
						getExtraCookieHeaders(),
					);
				}

				if (socket.destroyed) {
					logger.debug(
						"WebSocket client socket destroyed before upstream connect; aborting",
					);
					return;
				}

				logger.info(
					"Proxying WebSocket to upstream {podIP}:{port} path {upstreamPath} (socket constructor: {ctor})",
					{
						podIP,
						port: portNum,
						upstreamPath,
						ctor: socket?.constructor?.name || "unknown",
					},
				);

				if (typeof socket.setNoDelay === "function") {
					socket.setNoDelay(true);
				}
				if (typeof socket.pause === "function") {
					socket.pause();
				}

				const proxyTimeoutMs = config.server.proxyTimeout;
				upstreamSocket = net.connect(portNum, podIP, () => {
					if (!upstreamSocket) return;
					if (socket.destroyed) {
						upstreamSocket.destroy();
						return;
					}
					if (typeof upstreamSocket.setNoDelay === "function") {
						upstreamSocket.setNoDelay(true);
					}

					const fullUpstreamPath = upstreamPath + query;
					if (hasControlChars(fullUpstreamPath)) {
						upstreamSocket.destroy();
						return rejectUpgrade(
							socket,
							400,
							"Bad Request",
							getExtraCookieHeaders(),
						);
					}

					const headersToSend = buildSanitizedUpstreamHeaders({
						incomingHeaders: req.headers,
						annotations: resolution.annotations,
						jwtPayload: resolution.jwtPayload,
						rawToken: resolution.rawToken,
						isAdmin: resolution.isAdmin,
					});
					const hostAddr = podIP.includes(":") ? `[${podIP}]` : podIP;
					headersToSend.host = `${hostAddr}:${portNum}`;

					let rawRequest = `${req.method || "GET"} ${fullUpstreamPath} HTTP/${req.httpVersion || "1.1"}\r\n`;
					for (const [key, value] of Object.entries(headersToSend)) {
						if (value === undefined) continue;
						const strVal = String(value);
						if (hasControlChars(key) || hasControlChars(strVal)) {
							upstreamSocket.destroy();
							return rejectUpgrade(
								socket,
								400,
								"Bad Request",
								getExtraCookieHeaders(),
							);
						}
						rawRequest += `${key}: ${strVal}\r\n`;
					}
					rawRequest += "\r\n";

					logger.info(
						"WebSocket proxy: writing request to upstream:\n{rawRequest}",
						{ rawRequest: redactUpgradeRequestForLog(rawRequest) },
					);
					upstreamSocket.write(rawRequest);

					// Flush buffered client data (including `head` pushed once at start) in FIFO order
					for (const buf of clientBuffer) {
						upstreamSocket.write(buf);
					}
					clientBuffer.length = 0;
					upstreamConnected = true;

					let handshakeBuf: Buffer = Buffer.alloc(0);
					const writeToClient = (data: Buffer) => {
						const ok = socket.write(data);
						if (
							ok === false &&
							upstreamSocket &&
							typeof upstreamSocket.pause === "function"
						) {
							upstreamSocket.pause();
							socket.once("drain", () => {
								if (
									upstreamSocket &&
									!upstreamSocket.destroyed &&
									typeof upstreamSocket.resume === "function"
								) {
									upstreamSocket.resume();
								}
							});
						}
					};

					upstreamSocket.on("data", (chunk: any) => {
						const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
						logger.info(
							"WebSocket proxy: upstream sent {length} bytes: {preview}",
							{
								length: buf.length,
								preview: buf
									.subarray(0, 100)
									.toString()
									.trim()
									.replace(/\r\n/g, "\\r\\n"),
							},
						);
						if (!handshakeComplete) {
							if (setCookiesForResponse.length > 0) {
								handshakeBuf = Buffer.concat([handshakeBuf, buf]);
								const headerEndIdx = handshakeBuf.indexOf("\r\n\r\n");
								if (headerEndIdx === -1) {
									if (handshakeBuf.length > 65536) {
										upstreamSocket?.destroy();
										return rejectUpgrade(
											socket,
											502,
											"Bad Gateway",
											getExtraCookieHeaders(),
										);
									}
									return;
								}
								handshakeComplete = true;
								const headerPart = handshakeBuf.subarray(0, headerEndIdx);
								const rest = handshakeBuf.subarray(headerEndIdx + 4);
								handshakeBuf = Buffer.alloc(0);

								const headerText = headerPart.toString("latin1");
								const isHttpResponse = /^HTTP\/\d\.\d\s+\d{3}\b/i.test(
									headerText,
								);
								if (isHttpResponse) {
									const cookieLines = setCookiesForResponse
										.map((c) => `Set-Cookie: ${c}`)
										.join("\r\n");
									writeToClient(
										Buffer.concat([
											headerPart,
											Buffer.from(`\r\n${cookieLines}\r\n\r\n`, "latin1"),
											rest,
										]),
									);
								} else {
									writeToClient(
										Buffer.concat([headerPart, Buffer.from("\r\n\r\n"), rest]),
									);
								}
							} else {
								handshakeComplete = true;
								writeToClient(buf);
							}
							if (typeof socket.resume === "function") {
								logger.info(
									"WebSocket proxy: handshake complete, resuming client socket",
								);
								socket.resume();
							}
						} else {
							writeToClient(buf);
						}
					});
				});

				upstreamSocket.setTimeout(proxyTimeoutMs);
				upstreamSocket.on("timeout", () => {
					logger.warn("WebSocket upstream socket timed out after {timeout}ms", {
						timeout: proxyTimeoutMs,
					});
					if (!handshakeComplete) {
						rejectUpgrade(
							socket,
							504,
							"Gateway Timeout",
							getExtraCookieHeaders(),
						);
					} else {
						socket.destroy();
					}
					upstreamSocket?.destroy();
				});

				upstreamSocket.on("error", (err: any) => {
					logger.error("WebSocket upstream socket error: {error}", {
						error: err,
					});
					if (!handshakeComplete) {
						rejectUpgrade(socket, 502, "Bad Gateway", getExtraCookieHeaders());
					} else {
						socket.destroy();
					}
				});

				socket.on("error", (err: any) => {
					logger.debug("WebSocket client socket error: {error}", {
						error: err,
					});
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
			} catch (err) {
				logger.error("Unexpected WebSocket upgrade handler error: {error}", {
					error: err,
				});
				if (upstreamSocket && !upstreamSocket.destroyed) {
					upstreamSocket.destroy();
				}
				rejectUpgrade(socket, 502, "Bad Gateway");
			}
		};

		void runUpgrade().catch((err) => {
			logger.error("Unhandled WebSocket upgrade rejection: {error}", {
				error: err,
			});
			rejectUpgrade(socket, 502, "Bad Gateway");
		});
	}

	const noopUpgradeListener = () => {};
	const originalEmit = app.server.emit;
	app.server.emit = function (this: any, event: string, ...args: any[]) {
		if (event === "upgrade") {
			const req = args[0];
			const socket = args[1];
			const head = args[2];
			const url = req.url || "";
			const qIndex = url.indexOf("?");
			const pathname = qIndex !== -1 ? url.substring(0, qIndex) : url;

			if (basePrefix) {
				if (pathname.startsWith(`${basePrefix}/`)) {
					const stripped = pathname.substring(basePrefix.length);
					if (stripped.startsWith("/route/")) {
						handleUpgradeRequest(req, socket, head);
						return true;
					}
				}
			} else if (pathname.startsWith("/route/")) {
				handleUpgradeRequest(req, socket, head);
				return true;
			}

			const hasUserUpgradeListeners = app.server
				.listeners("upgrade")
				.some((fn: any) => fn !== noopUpgradeListener);
			if (hasUserUpgradeListeners) {
				return originalEmit.apply(this, [event, ...args] as any);
			}
			rejectUpgrade(socket, 404, "Not Found");
			return true;
		}
		return originalEmit.apply(this, [event, ...args] as any);
	};

	app.server.on("upgrade", noopUpgradeListener);
}
