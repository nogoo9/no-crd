import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import type * as k8s from "@kubernetes/client-node";
import { getLogger } from "@logtape/logtape";
import {
	extractUserIdentity,
	extractUserRoles,
	extractUserScopes,
	SESSION_CLAIMS_SYMBOL,
	validateK8sLabelSub,
} from "~/auth/index.js";
import { config } from "~/config/index.js";
import { getK8sError } from "./errors.js";

const logger = getLogger(["nogoo9", "session"]);

/** Name of the Kubernetes Secret used to persist the session signing key. */
const SESSION_SECRET_NAME = "nogoo9-session-key";
/** Key within the Kubernetes Secret data holding the signing key. */
const SESSION_SECRET_DATA_KEY = "key";
/** Sibling pod IP allowlist cache TTL in milliseconds. */
const SIBLING_POD_IP_TTL_MS = 15_000;
/** Minimum interval between miss-triggered sibling pod IP cache refreshes. */
const SIBLING_POD_IP_MISS_COOLDOWN_MS = 2_000;
/** Forbidden object property keys to prevent prototype pollution. */
const FORBIDDEN_PATH_SEGMENTS = new Set([
	"__proto__",
	"constructor",
	"prototype",
]);

export type SessionKeySource = "env" | "secret" | "peer" | "memory" | null;

/** In-memory cached session key, set after first successful resolution. */
let cachedSessionKey = "";
/** How the cached session key was obtained. */
let cachedSessionKeySource: SessionKeySource = null;
/** Cached sibling controller pod IPs (normalized without IPv4-mapped IPv6 prefix). */
let cachedSiblingPodIps = new Set<string>();
let siblingPodIpsCachedAt = 0;
let siblingPodIpsLastMissRefreshAt = 0;

/**
 * Minimal claims extracted from the original JWT, carried in the session cookie.
 */
export interface SessionPayload {
	sub: string;
	roles: string[];
	scopes: string[];
	iat: number;
	exp: number;
}

/**
 * Returns how the current session key was resolved, or `null` if unresolved.
 */
export function getSessionKeySource(): SessionKeySource {
	return cachedSessionKeySource;
}

/**
 * Normalizes socket/pod IP addresses by stripping IPv4-mapped IPv6 prefixes,
 * zone suffixes, and canonicalizing IPv6 formatting.
 */
export function normalizeIp(ip: string | undefined | null): string {
	let cleaned = (ip ?? "").trim().replace(/^::ffff:/i, "");
	const zoneIdx = cleaned.indexOf("%");
	if (zoneIdx !== -1) {
		cleaned = cleaned.slice(0, zoneIdx);
	}
	if (!cleaned) return "";
	if (cleaned.includes(":")) {
		const bare = cleaned.replace(/^\[|\]$/g, "");
		try {
			return new URL(`http://[${bare}]/`).hostname
				.replace(/^\[|\]$/g, "")
				.toLowerCase();
		} catch {
			return bare.toLowerCase();
		}
	}
	return cleaned;
}

/**
 * Formats an HTTP URL targeting a pod IP, bracketing IPv6 addresses.
 */
export function formatPeerUrl(
	ip: string,
	port: number,
	path = "/internal/session-key",
): string {
	const normalized = normalizeIp(ip);
	const host =
		normalized.includes(":") && !normalized.startsWith("[")
			? `[${normalized}]`
			: normalized;
	return `http://${host}:${port}${path}`;
}

const FATAL_CONTAINER_REASONS = new Set([
	"CrashLoopBackOff",
	"ImagePullBackOff",
	"ErrImagePull",
	"CreateContainerConfigError",
	"RunContainerError",
	"InvalidImageName",
]);

/**
 * Returns `true` if any init or regular container on the pod is in a fatal
 * waiting or terminated error state.
 */
function hasFatalContainerError(pod: k8s.V1Pod): boolean {
	const containerStatuses = [
		...(pod.status?.initContainerStatuses ?? []),
		...(pod.status?.containerStatuses ?? []),
	];
	for (const cs of containerStatuses) {
		const waitingReason = cs.state?.waiting?.reason;
		const terminatedReason = cs.state?.terminated?.reason;
		if (
			(waitingReason && FATAL_CONTAINER_REASONS.has(waitingReason)) ||
			(terminatedReason && FATAL_CONTAINER_REASONS.has(terminatedReason))
		) {
			return true;
		}
	}
	return false;
}

/**
 * Checks whether a pod is a healthy, non-terminating, non-workspace controller
 * candidate for peer session-key discovery (Running, valid podIP, no fatal
 * waiting/terminated container errors). Does NOT require `Ready=True` so
 * simultaneously booting replicas (serving 503 on `/healthz` per ADR-022)
 * can still deterministically elect a leader without split-brain.
 */
function isHealthyControllerPodForPeerDiscovery(pod: k8s.V1Pod): boolean {
	if (
		!pod.metadata?.name ||
		pod.metadata.deletionTimestamp ||
		isWorkspacePod(pod) ||
		pod.status?.phase !== "Running" ||
		!normalizeIp(pod.status?.podIP)
	) {
		return false;
	}
	return !hasFatalContainerError(pod);
}

/**
 * Returns `true` when the pod reports `Ready=True` in `status.conditions`.
 */
function isPodReady(pod: k8s.V1Pod): boolean {
	return Boolean(
		pod.status?.conditions?.some(
			(c) => c.type === "Ready" && c.status === "True",
		),
	);
}

/**
 * Returns `true` if a pod is a spawned user workspace pod rather than a controller replica.
 */
function isWorkspacePod(pod: k8s.V1Pod): boolean {
	const labels = pod.metadata?.labels;
	if (!labels) return false;
	return (
		labels["nogoo9/type"] === "workspace" ||
		labels["nogoo9/managed-by"] === "nogoo9-spawner"
	);
}

/**
 * Resolves the label selector identifying peer controller replicas in the namespace.
 */
async function resolvePeerLabelSelector(
	coreApi: k8s.CoreV1Api,
	namespace: string,
): Promise<string> {
	const myPodName = process.env.HOSTNAME || "";
	let labelSelector = "app=nogoo9-mcp";
	if (myPodName) {
		try {
			const me = await coreApi.readNamespacedPod({
				name: myPodName,
				namespace,
			});
			const appLabel = me.metadata?.labels?.app;
			const k8sNameLabel = me.metadata?.labels?.["app.kubernetes.io/name"];
			if (appLabel) {
				labelSelector = `app=${appLabel}`;
				logger.info(
					"Dynamic peer discovery: derived labelSelector '{selector}' from pod's own metadata",
					{ selector: labelSelector },
				);
			} else if (k8sNameLabel) {
				labelSelector = `app.kubernetes.io/name=${k8sNameLabel}`;
				logger.info(
					"Dynamic peer discovery: derived labelSelector '{selector}' from app.kubernetes.io/name label",
					{ selector: labelSelector },
				);
			}
		} catch (err) {
			logger.debug(
				"Could not resolve own pod labels for peer selector: {error}. Falling back to default app=nogoo9-mcp",
				{ error: err },
			);
		}
	}
	return labelSelector;
}

/**
 * Resolves the session signing key from environment variables or Kubernetes Secret
 * (Steps 1-3 of the resolution cascade). Returns `null` if peer discovery / random
 * generation is required.
 */
export async function resolveSessionSecretFromEnvOrStore(
	coreApi: k8s.CoreV1Api | null,
	namespace: string,
): Promise<string | null> {
	if (cachedSessionKey) return cachedSessionKey;

	// Step 1 & 2: Environment variables (already read via config)
	const envSecret = config.auth.sessionSecret;
	if (envSecret) {
		logger.info("Session key resolved from environment variable");
		cachedSessionKey = envSecret;
		cachedSessionKeySource = "env";
		return cachedSessionKey;
	}

	// Step 3: Best-effort Kubernetes Secret
	if (coreApi) {
		try {
			const existing = await coreApi.readNamespacedSecret({
				name: SESSION_SECRET_NAME,
				namespace,
			});
			const encoded = existing.data?.[SESSION_SECRET_DATA_KEY];
			const decoded = encoded
				? Buffer.from(encoded, "base64").toString("utf-8")
				: "";
			if (decoded) {
				cachedSessionKey = decoded;
				cachedSessionKeySource = "secret";
				logger.info("Session key resolved from Kubernetes Secret");
				return cachedSessionKey;
			}
			logger.warn(
				"Session key Secret '{name}' exists in namespace '{namespace}' but has missing or empty '{key}' data; falling back",
				{
					name: SESSION_SECRET_NAME,
					namespace,
					key: SESSION_SECRET_DATA_KEY,
				},
			);
		} catch (err: unknown) {
			const status = getK8sError(err).statusCode;
			if (status === 404) {
				// Secret doesn't exist — try to create it
				const newKey = randomBytes(32).toString("hex");
				try {
					await coreApi.createNamespacedSecret({
						namespace,
						body: {
							apiVersion: "v1",
							kind: "Secret",
							metadata: { name: SESSION_SECRET_NAME, namespace },
							data: {
								[SESSION_SECRET_DATA_KEY]:
									Buffer.from(newKey).toString("base64"),
							},
						},
					});
					cachedSessionKey = newKey;
					cachedSessionKeySource = "secret";
					logger.info("Session key created in Kubernetes Secret '{name}'", {
						name: SESSION_SECRET_NAME,
					});
					return cachedSessionKey;
				} catch (createErr: unknown) {
					const createStatus = getK8sError(createErr).statusCode;
					if (createStatus === 409) {
						// Race condition — another replica created it first
						try {
							const raceWinner = await coreApi.readNamespacedSecret({
								name: SESSION_SECRET_NAME,
								namespace,
							});
							const winnerKey = raceWinner.data?.[SESSION_SECRET_DATA_KEY];
							const decodedWinner = winnerKey
								? Buffer.from(winnerKey, "base64").toString("utf-8")
								: "";
							if (decodedWinner) {
								cachedSessionKey = decodedWinner;
								cachedSessionKeySource = "secret";
								logger.info(
									"Session key resolved from Kubernetes Secret (409 retry)",
								);
								return cachedSessionKey;
							}
						} catch {
							// Fall through to peer discovery
						}
					}
					if (createStatus !== 403) {
						logger.warn("Failed to create session key Secret: {error}", {
							error: createErr,
						});
					}
					// 403 = no RBAC — fall through to peer discovery
				}
			} else if (status !== 403) {
				logger.warn("Failed to read session key Secret: {error}", {
					error: err,
				});
			}
			// 403 = no RBAC — fall through to peer discovery
		}
	}

	return null;
}

/**
 * Resolves the session signing key via peer discovery or in-memory random generation
 * (Steps 4-5 of the resolution cascade). Invokes `onKeyReady` whenever the key is
 * finalized (both for leader generation and follower peer adoption) so the caller can
 * bind the dedicated internal listener.
 */
export async function resolveSessionSecretWithPeers(
	coreApi: k8s.CoreV1Api | null,
	namespace: string,
	internalPort = config.server.internalPort,
	onKeyReady?: () => Promise<void>,
): Promise<string> {
	if (cachedSessionKey) return cachedSessionKey;

	let adoptedFromPeer = false;

	// Step 4: Peer discovery with deterministic leader election and retry polling
	if (coreApi) {
		try {
			const myPodName = process.env.HOSTNAME || "";
			const maxAttempts =
				Number(process.env.PEER_DISCOVERY_RETRIES) ||
				(process.env.NODE_ENV === "test" ? 3 : 30);
			const attemptDelayMs =
				Number(process.env.PEER_DISCOVERY_DELAY_MS) ||
				(process.env.NODE_ENV === "test" ? 5 : 500);

			const labelSelector = await resolvePeerLabelSelector(coreApi, namespace);

			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				const podList = await coreApi.listNamespacedPod({
					namespace,
					labelSelector,
				});

				const healthyPods = (podList.items ?? []).filter(
					isHealthyControllerPodForPeerDiscovery,
				);
				const readyPods = healthyPods.filter(isPodReady);
				const activePods = readyPods.length > 0 ? readyPods : healthyPods;

				activePods.sort((a, b) => {
					const aTime = a.metadata?.creationTimestamp
						? new Date(a.metadata.creationTimestamp).getTime()
						: 0;
					const bTime = b.metadata?.creationTimestamp
						? new Date(b.metadata.creationTimestamp).getTime()
						: 0;
					if (aTime !== bTime) return aTime - bTime;
					return (a.metadata?.name || "").localeCompare(b.metadata?.name || "");
				});

				const oldestPod = activePods[0];
				const oldestPodName = oldestPod?.metadata?.name;

				if (!oldestPodName || oldestPodName === myPodName) {
					// We are the oldest active pod (leader) or no candidate peers exist yet
					logger.info(
						"This pod '{name}' is the oldest active pod (leader). Proceeding to generate new session key.",
						{ name: myPodName },
					);
					break;
				}

				// We are a follower. Find all candidate pods older than us.
				const myIndex = activePods.findIndex(
					(p) => p.metadata?.name === myPodName,
				);
				// If we are not in the candidate list yet, consider all candidate pods as older peers
				const olderPods = activePods.slice(
					0,
					myIndex === -1 ? activePods.length : myIndex,
				);

				for (const peer of olderPods) {
					const peerIP = peer.status?.podIP;
					const peerName = peer.metadata?.name;
					if (!peerIP) continue;
					try {
						const res = await fetch(formatPeerUrl(peerIP, internalPort), {
							headers: { "X-Nogoo9-Internal": namespace },
							signal: AbortSignal.timeout(1000),
						});
						if (res.ok) {
							const data = (await res.json()) as { key?: string };
							if (data.key) {
								cachedSessionKey = data.key;
								cachedSessionKeySource = "peer";
								adoptedFromPeer = true;
								logger.info(
									"Session key adopted from peer pod '{peer}' (attempt {attempt})",
									{ peer: peerName, attempt },
								);
								break;
							}
						}
					} catch (err) {
						logger.debug(
							"Failed to fetch session key from peer '{peer}' (attempt {attempt}): {error}",
							{ peer: peerName, attempt, error: err },
						);
					}
				}

				if (adoptedFromPeer) {
					break;
				}

				// If we are not the leader and could not fetch the key, wait and retry
				if (attempt < maxAttempts) {
					logger.info(
						"Session key not resolved yet from older peers. Retrying in {delay}ms (attempt {attempt}/{maxAttempts})...",
						{ delay: attemptDelayMs, attempt, maxAttempts },
					);
					await new Promise((resolve) => setTimeout(resolve, attemptDelayMs));
				}
			}
		} catch (err) {
			logger.warn("Peer discovery failed: {error}", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}

	if (!adoptedFromPeer) {
		// Step 5: In-memory random key
		cachedSessionKey = randomBytes(32).toString("hex");
		cachedSessionKeySource = "memory";
		logger.warn(
			"Session key generated in-memory. Multi-replica deployments should set PROXY_SESSION_SECRET for consistent sessions.",
		);
	}

	if (onKeyReady) {
		await onKeyReady();
	}
	return cachedSessionKey;
}

/**
 * Resolves the session signing key via a 5-step priority cascade:
 * 1. `PROXY_SESSION_SECRET` env var
 * 2. `JWT_SECRET` env var
 * 3. Best-effort k8s Secret (read/create with 409 retry)
 * 4. Peer discovery (query sibling pods' internal endpoint)
 * 5. In-memory random key
 *
 * The result is cached in-memory for the process lifetime.
 */
export async function resolveSessionSecret(
	coreApi: k8s.CoreV1Api | null,
	namespace: string,
	port = config.server.internalPort,
): Promise<string> {
	const fromStore = await resolveSessionSecretFromEnvOrStore(
		coreApi,
		namespace,
	);
	if (fromStore) return fromStore;
	return resolveSessionSecretWithPeers(coreApi, namespace, port);
}

/**
 * Returns the set of active sibling controller pod IPs in `namespace`, excluding
 * workspace pods (`nogoo9/type=workspace` or `nogoo9/managed-by=nogoo9-spawner`).
 * Caches results for 15 seconds with a 2-second miss-refresh cooldown.
 */
export async function getActiveSiblingPodIps(
	coreApi: k8s.CoreV1Api,
	namespace: string,
	options?: { candidateIp?: string },
): Promise<Set<string>> {
	const candidateIp = normalizeIp(options?.candidateIp);
	const now = Date.now();
	const isFresh =
		siblingPodIpsCachedAt > 0 &&
		now - siblingPodIpsCachedAt < SIBLING_POD_IP_TTL_MS;

	if (isFresh) {
		if (
			!candidateIp ||
			cachedSiblingPodIps.has(candidateIp) ||
			now - siblingPodIpsLastMissRefreshAt < SIBLING_POD_IP_MISS_COOLDOWN_MS
		) {
			return new Set(cachedSiblingPodIps);
		}
		siblingPodIpsLastMissRefreshAt = now;
	}

	const labelSelector = await resolvePeerLabelSelector(coreApi, namespace);
	const podList = await coreApi.listNamespacedPod({
		namespace,
		labelSelector,
	});

	const nextIps = new Set<string>();
	for (const pod of podList.items ?? []) {
		if (
			pod.metadata?.deletionTimestamp ||
			pod.status?.phase !== "Running" ||
			isWorkspacePod(pod) ||
			hasFatalContainerError(pod)
		) {
			continue;
		}
		const primary = normalizeIp(pod.status?.podIP);
		if (primary) {
			nextIps.add(primary);
		}
		for (const entry of pod.status?.podIPs ?? []) {
			const extra = normalizeIp(entry.ip);
			if (extra) {
				nextIps.add(extra);
			}
		}
	}

	cachedSiblingPodIps = nextIps;
	siblingPodIpsCachedAt = Date.now();
	return new Set(cachedSiblingPodIps);
}

/**
 * Creates an HMAC-SHA256 signed session cookie value from JWT claims.
 *
 * @param jwtPayload Original JWT payload.
 * @param secret HMAC signing key.
 * @param ttlSeconds Cookie TTL in seconds.
 * @param subJsonPath JSONPath to extract `sub` from the JWT payload.
 * @param rolesJsonPath JSONPath to extract `roles` from the JWT payload.
 * @param scopeJsonPath JSONPath to extract `scopes` from the JWT payload.
 * @returns Cookie value string: `base64url(json_payload).signature`.
 */
export function createSessionCookie(
	jwtPayload: Record<string, unknown>,
	secret: string,
	ttlSeconds: number,
	subJsonPath = "$.sub",
	rolesJsonPath = "$.realm_access.roles",
	scopeJsonPath = "$.scope",
): string {
	const now = Math.floor(Date.now() / 1000);

	const sub = validateK8sLabelSub(extractUserIdentity(jwtPayload, subJsonPath));
	const roles = extractUserRoles(jwtPayload, rolesJsonPath);
	const scopes = extractUserScopes(jwtPayload, scopeJsonPath);

	const payload: SessionPayload = {
		sub,
		roles,
		scopes,
		iat: now,
		exp: now + ttlSeconds,
	};

	const payloadStr = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const signature = createHmac("sha256", secret)
		.update(payloadStr)
		.digest("base64url");

	return `${payloadStr}.${signature}`;
}

/**
 * Verifies an HMAC-signed session cookie and returns the payload if valid.
 *
 * @param cookie Raw cookie value (`payload.signature`).
 * @param secret HMAC signing key.
 * @returns Decoded session payload, or `null` if invalid/expired/tampered.
 */
export function verifySessionCookie(
	cookie: string,
	secret: string,
): SessionPayload | null {
	const dotIndex = cookie.indexOf(".");
	if (dotIndex === -1) return null;

	const payloadStr = cookie.slice(0, dotIndex);
	const receivedSig = cookie.slice(dotIndex + 1);

	const expectedSig = createHmac("sha256", secret)
		.update(payloadStr)
		.digest("base64url");

	const receivedBuf = Buffer.from(receivedSig, "utf8");
	const expectedBuf = Buffer.from(expectedSig, "utf8");
	if (
		receivedBuf.length !== expectedBuf.length ||
		!timingSafeEqual(receivedBuf, expectedBuf)
	) {
		return null;
	}

	try {
		const payload = JSON.parse(
			Buffer.from(payloadStr, "base64url").toString("utf-8"),
		) as SessionPayload;

		if (!payload || typeof payload !== "object") return null;

		const now = Math.floor(Date.now() / 1000);
		if (
			typeof payload.exp !== "number" ||
			!Number.isFinite(payload.exp) ||
			payload.exp <= now
		) {
			return null;
		}

		if (typeof payload.sub !== "string") return null;
		validateK8sLabelSub(payload.sub);

		if (!Array.isArray(payload.roles) || !Array.isArray(payload.scopes)) {
			return null;
		}

		return payload;
	} catch {
		return null;
	}
}

/**
 * Convenience: extract `sub` from a session cookie without full parsing.
 *
 * @param cookie Raw cookie value.
 * @param secret HMAC signing key.
 * @returns User subject string, or `null` if invalid.
 */
export function extractSessionCookieUserSub(
	cookie: string,
	secret: string,
): string | null {
	const payload = verifySessionCookie(cookie, secret);
	return payload?.sub ?? null;
}

/**
 * Returns the current cached session key (for the internal endpoint).
 * Returns empty string if no key has been resolved yet.
 */
export function getSessionKey(): string {
	return cachedSessionKey;
}

/**
 * Resets the cached session key and sibling IP cache. Used for testing only.
 * @internal
 */
export function _resetSessionKeyForTesting(): void {
	cachedSessionKey = "";
	cachedSessionKeySource = null;
	cachedSiblingPodIps = new Set();
	siblingPodIpsCachedAt = 0;
	siblingPodIpsLastMissRefreshAt = 0;
}

/**
 * Parses dot-notation and bracketed JSONPath property segments
 * (e.g. `$.user.id`, `$['https://example.com/roles']`, `$.a["b.c"].d`).
 */
function parseJsonPathSegments(path: string): string[] {
	const trimmed = path.trim();
	const body = trimmed.startsWith("$") ? trimmed.slice(1) : trimmed;
	const segments: string[] = [];
	let i = 0;

	while (i < body.length) {
		const ch = body[i];
		if (ch === ".") {
			i++;
			continue;
		}
		if (ch === "[") {
			const closeIdx = body.indexOf("]", i + 1);
			if (closeIdx === -1) return [];
			let inner = body.slice(i + 1, closeIdx).trim();
			if (
				(inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) ||
				(inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
			) {
				inner = inner.slice(1, -1);
			}
			if (inner) {
				segments.push(inner);
			}
			i = closeIdx + 1;
			continue;
		}
		let end = i;
		while (end < body.length && body[end] !== "." && body[end] !== "[") {
			end++;
		}
		const seg = body.slice(i, end).trim();
		if (seg) {
			segments.push(seg);
		}
		i = end;
	}

	return segments;
}

/**
 * Sets a value at a dot-separated or bracketed JSONPath on an object while
 * rejecting prototype-pollution segments (`__proto__`, `constructor`, `prototype`).
 */
export function setJsonPathValue(
	obj: Record<string, any>,
	path: string,
	value: any,
): void {
	const parts = parseJsonPathSegments(path);
	if (parts.length === 0) return;
	if (parts.some((part) => FORBIDDEN_PATH_SEGMENTS.has(part))) return;

	let current = obj;
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i];
		if (i === parts.length - 1) {
			current[part] = value;
		} else {
			if (
				!Object.hasOwn(current, part) ||
				current[part] == null ||
				typeof current[part] !== "object"
			) {
				current[part] = {};
			}
			current = current[part];
		}
	}
}

/**
 * Reconstructs a JWT-like claims object from verified session cookie fields,
 * populating standard paths, custom configured JSONPaths, and the authoritative
 * non-enumerable `[SESSION_CLAIMS_SYMBOL]` payload.
 */
export function reconstructSessionPayload(
	sub: string,
	roles: string[],
	scopes: string[] = [],
): Record<string, unknown> {
	const payload: Record<string, unknown> = {};
	const scopeStr = scopes.join(" ");

	setJsonPathValue(payload, "$.sub", sub);
	setJsonPathValue(payload, "$.realm_access.roles", roles);
	setJsonPathValue(payload, "$.scope", scopeStr);

	const subPath = config.auth.subJsonPath;
	const rolesPath = config.auth.rolesJsonPath;
	const scopePath = config.auth.scopeJsonPath;

	if (subPath !== "$.sub") {
		setJsonPathValue(payload, subPath, sub);
	}
	if (rolesPath !== "$.realm_access.roles") {
		setJsonPathValue(payload, rolesPath, roles);
	}
	if (scopePath !== "$.scope") {
		setJsonPathValue(payload, scopePath, scopeStr);
	}

	Object.defineProperty(payload, SESSION_CLAIMS_SYMBOL, {
		value: {
			sub,
			roles: [...roles],
			scopes: [...scopes],
		},
		enumerable: false,
		configurable: false,
		writable: false,
	});

	return payload;
}

/**
 * AES-256-GCM encrypts a refresh token using a key derived from the session secret.
 * Returns a dot-separated string: `base64url(iv).base64url(ciphertext).base64url(authTag)`.
 */
export function encryptRefreshToken(
	refreshToken: string,
	secret: string,
): string {
	const key = createHmac("sha256", secret)
		.update("nocr_refresh_encryption")
		.digest();
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	let ciphertext = cipher.update(refreshToken, "utf8", "base64url");
	ciphertext += cipher.final("base64url");
	const tag = cipher.getAuthTag().toString("base64url");
	const ivStr = iv.toString("base64url");
	return `${ivStr}.${ciphertext}.${tag}`;
}

/**
 * AES-256-GCM decrypts an encrypted refresh token using the session secret.
 * Returns the decrypted string, or `null` if verification/decryption fails.
 */
export function decryptRefreshToken(
	encrypted: string,
	secret: string,
): string | null {
	try {
		const parts = encrypted.split(".");
		if (parts.length !== 3) return null;
		const [ivStr, ciphertext, tagStr] = parts;
		const iv = Buffer.from(ivStr, "base64url");
		const tag = Buffer.from(tagStr, "base64url");
		const key = createHmac("sha256", secret)
			.update("nocr_refresh_encryption")
			.digest();
		const decipher = createDecipheriv("aes-256-gcm", key, iv, {
			authTagLength: 16,
		});
		decipher.setAuthTag(tag);
		let decrypted = decipher.update(ciphertext, "base64url", "utf8");
		decrypted += decipher.final("utf8");
		return decrypted;
	} catch {
		return null;
	}
}
