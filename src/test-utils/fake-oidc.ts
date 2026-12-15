import { Buffer } from "node:buffer";
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type net from "node:net";

// ─── Base64url & JWT Helpers ──────────────────────────────────────────────────

function toBase64Url(input: ArrayBuffer | Uint8Array | string): string {
	const buf =
		typeof input === "string"
			? Buffer.from(input, "utf8")
			: input instanceof Uint8Array
				? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
				: Buffer.from(input);
	return buf.toString("base64url");
}

function fromBase64Url(str: string): Uint8Array {
	const buf = Buffer.from(str, "base64url");
	return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Signs an HS256 JWT payload synchronously using `node:crypto`.
 * Runtime-neutral across Node.js, Bun, and Deno.
 */
export function signHs256Jwt(
	payload: Record<string, unknown>,
	secret: string,
	headerExtra: Record<string, unknown> = {},
): string {
	const header = Buffer.from(
		JSON.stringify({ alg: "HS256", typ: "JWT", ...headerExtra }),
	).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	const sig = createHmac("sha256", secret)
		.update(`${header}.${body}`)
		.digest("base64url");
	return `${header}.${body}.${sig}`;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export type OidcAlg = "RS256" | "ES256";

export type OidcEndpoint =
	| "discovery"
	| "jwks"
	| "token"
	| "introspect"
	| (string & {});

export type OidcFault =
	| {
			status: number;
			body?: unknown;
			headers?: Record<string, string>;
			times?: number;
	  }
	| {
			networkError: true;
			times?: number;
	  };

export interface RecordedOidcRequest {
	method: string;
	url: string;
	pathname: string;
	headers: http.IncomingHttpHeaders;
	body: string;
	form?: Record<string, string>;
}

export interface FakeOidcOptions {
	issuer?: string;
	alg?: OidcAlg;
	accessTokenTtlSeconds?: number;
	refreshTokenTtlSeconds?: number;
	refreshExpiresIn?: number | null;
	singleUseRefreshTokens?: boolean;
	rotateRefreshTokens?: boolean;
	clientId?: string;
	clientSecret?: string;
	clients?: Record<string, string>;
}

export interface SignJwtOptions {
	kid?: string;
	expiresInSeconds?: number | null;
	headerExtra?: Record<string, unknown>;
}

export interface IssueSessionOptions {
	expiresInSeconds?: number;
	refreshExpiresInSeconds?: number;
	refreshExpiresIn?: number | null;
	scope?: string;
	clientId?: string;
	opaque?: boolean;
}

export interface IssuedSession {
	accessToken: string;
	refreshToken: string;
	expiresIn: number;
	refreshExpiresIn?: number;
}

export interface IssueAuthCodeOptions {
	sub?: string;
	claims?: Record<string, unknown>;
	clientId?: string;
	redirectUri?: string;
	codeChallenge?: string;
	codeChallengeMethod?: "S256" | "plain";
	scope?: string;
	expiresInSeconds?: number;
	refreshExpiresInSeconds?: number;
	refreshExpiresIn?: number | null;
}

export interface PublicJwk extends JsonWebKey {
	kid: string;
	use: string;
	alg: OidcAlg;
}

export interface FakeOidc {
	port: number;
	url: string;
	issuer: string;
	discoveryUrl: string;
	jwksUrl: string;
	tokenUrl: string;
	introspectionUrl: string;
	requests: RecordedOidcRequest[];

	signJwt(
		claims: Record<string, unknown>,
		options?: SignJwtOptions,
	): Promise<string>;
	issueSession(
		claims?: Record<string, unknown>,
		options?: IssueSessionOptions,
	): Promise<IssuedSession>;
	issueAuthCode(options?: IssueAuthCodeOptions): string;
	rotateKey(options?: { keepPrevious?: boolean }): Promise<{
		kid: string;
		publicJwk: PublicJwk;
	}>;
	revokeToken(token: string): void;
	injectFault(endpoint: OidcEndpoint | "*", fault: OidcFault): void;
	clearFaults(): void;
	clearRequests(): void;
	close(): Promise<void>;
}

// ─── Internal Records ─────────────────────────────────────────────────────────

interface KeyEntry {
	kid: string;
	alg: OidcAlg;
	privateKey: CryptoKey;
	publicKey: CryptoKey;
	publicJwk: PublicJwk;
}

interface RefreshTokenRecord {
	token: string;
	claims: Record<string, unknown>;
	scope?: string;
	clientId?: string;
	expiresAt: number | null;
	refreshTtlSeconds: number;
	refreshExpiresIn?: number | null;
	used: boolean;
	revoked: boolean;
	familyId: string;
}

interface AuthCodeRecord {
	code: string;
	claims: Record<string, unknown>;
	clientId?: string;
	redirectUri?: string;
	codeChallenge?: string;
	codeChallengeMethod: "S256" | "plain";
	scope?: string;
	expiresAt: number;
	refreshTtlSeconds: number;
	refreshExpiresIn?: number | null;
	used: boolean;
}

function stripTimestampClaims(
	claims: Record<string, unknown>,
): Record<string, unknown> {
	const cloned = structuredClone(claims);
	delete cloned.exp;
	delete cloned.iat;
	return cloned;
}

interface OpaqueTokenRecord {
	claims: Record<string, unknown>;
	exp: number | null;
}

interface InternalFault {
	pathname: string | "*";
	fault: OidcFault;
	remaining?: number;
}

// ─── Key Generation & Signing ─────────────────────────────────────────────────

async function generateSigningKey(
	alg: OidcAlg,
	kid: string,
): Promise<KeyEntry> {
	const keyPair =
		alg === "ES256"
			? ((await crypto.subtle.generateKey(
					{ name: "ECDSA", namedCurve: "P-256" },
					true,
					["sign", "verify"],
				)) as CryptoKeyPair)
			: ((await crypto.subtle.generateKey(
					{
						name: "RSASSA-PKCS1-v1_5",
						modulusLength: 2048,
						publicExponent: new Uint8Array([1, 0, 1]),
						hash: "SHA-256",
					},
					true,
					["sign", "verify"],
				)) as CryptoKeyPair);

	const exported = (await crypto.subtle.exportKey(
		"jwk",
		keyPair.publicKey,
	)) as JsonWebKey;
	const publicJwk: PublicJwk = {
		...exported,
		kid,
		use: "sig",
		alg,
	};

	return {
		kid,
		alg,
		privateKey: keyPair.privateKey,
		publicKey: keyPair.publicKey,
		publicJwk,
	};
}

async function signWithKey(
	entry: KeyEntry,
	payload: Record<string, unknown>,
	headerExtra: Record<string, unknown> = {},
): Promise<string> {
	const header = {
		alg: entry.alg,
		typ: "JWT",
		kid: entry.kid,
		...headerExtra,
	};
	const headerB64 = toBase64Url(JSON.stringify(header));
	const payloadB64 = toBase64Url(JSON.stringify(payload));
	const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

	const algorithm: AlgorithmIdentifier | EcdsaParams =
		entry.alg === "ES256"
			? { name: "ECDSA", hash: "SHA-256" }
			: { name: "RSASSA-PKCS1-v1_5" };

	const signature = await crypto.subtle.sign(
		algorithm,
		entry.privateKey,
		signingInput,
	);
	return `${headerB64}.${payloadB64}.${toBase64Url(signature)}`;
}

async function verifyJwtWithKey(
	entry: KeyEntry,
	headerB64: string,
	payloadB64: string,
	signatureB64: string,
): Promise<boolean> {
	const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
	const sigBytes = fromBase64Url(signatureB64);
	const algorithm: AlgorithmIdentifier | EcdsaParams =
		entry.alg === "ES256"
			? { name: "ECDSA", hash: "SHA-256" }
			: { name: "RSASSA-PKCS1-v1_5" };

	return crypto.subtle.verify(
		algorithm,
		entry.publicKey,
		sigBytes as BufferSource,
		signingInput,
	);
}

// ─── Request Helpers ──────────────────────────────────────────────────────────

function normalizeEndpointPath(endpoint: OidcEndpoint | "*"): string | "*" {
	if (endpoint === "*") return "*";
	if (endpoint === "discovery") return "/.well-known/openid-configuration";
	if (endpoint === "jwks") return "/jwks";
	if (endpoint === "token") return "/token";
	if (endpoint === "introspect") return "/introspect";
	return endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
}

function parseBasicAuth(
	authHeader: string | undefined,
): { clientId: string; clientSecret: string } | null {
	if (!authHeader?.toLowerCase().startsWith("basic ")) {
		return null;
	}
	const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString(
		"utf8",
	);
	const colonIdx = decoded.indexOf(":");
	if (colonIdx === -1) return null;
	const rawId = decoded.slice(0, colonIdx);
	const rawSecret = decoded.slice(colonIdx + 1);
	try {
		return {
			clientId: decodeURIComponent(rawId),
			clientSecret: decodeURIComponent(rawSecret),
		};
	} catch {
		return { clientId: rawId, clientSecret: rawSecret };
	}
}

function sendJson(
	res: http.ServerResponse,
	status: number,
	body: unknown,
	extraHeaders?: Record<string, string>,
): void {
	res.writeHead(status, {
		"content-type": "application/json",
		"cache-control": "no-store",
		...extraHeaders,
	});
	res.end(JSON.stringify(body));
}

// ─── FakeOidc Factory ─────────────────────────────────────────────────────────

/**
 * Starts a real ephemeral OIDC / OAuth2 HTTP server on `127.0.0.1:0` backed by
 * Web Crypto (`crypto.subtle`) and `node:http`. Supports Discovery, JWKS + key rotation,
 * `/token` (`refresh_token` single-use rotation & `authorization_code` + PKCE), and
 * `/introspect` (RFC 7662).
 */
export async function createFakeOidc(
	options: FakeOidcOptions = {},
): Promise<FakeOidc> {
	const alg: OidcAlg = options.alg ?? "RS256";
	const defaultAccessTtl = options.accessTokenTtlSeconds ?? 3600;
	const defaultRefreshTtl = options.refreshTokenTtlSeconds ?? 86400;
	const defaultRefreshExpiresIn = options.refreshExpiresIn;
	const singleUseRefresh = options.singleUseRefreshTokens ?? true;
	const rotateRefresh = options.rotateRefreshTokens ?? true;

	const configuredClients = new Map<string, string>();
	if (options.clients) {
		for (const [id, secret] of Object.entries(options.clients)) {
			configuredClients.set(id, secret);
		}
	}
	if (options.clientId) {
		configuredClients.set(options.clientId, options.clientSecret ?? "");
	}

	let keySeq = 1;
	let currentKey = await generateSigningKey(alg, `key-${keySeq}`);
	const allKeysByKid = new Map<string, KeyEntry>([
		[currentKey.kid, currentKey],
	]);
	let activeJwksKeys: KeyEntry[] = [currentKey];

	const refreshTokens = new Map<string, RefreshTokenRecord>();
	const authCodes = new Map<string, AuthCodeRecord>();
	const opaqueTokens = new Map<string, OpaqueTokenRecord>();
	const revokedTokens = new Set<string>();
	const requests: RecordedOidcRequest[] = [];
	const faults: InternalFault[] = [];

	let serverUrl = "";
	let issuer = options.issuer ?? "";

	function authenticateClient(
		req: http.IncomingMessage,
		form: Record<string, string>,
	): { ok: true; clientId?: string } | { ok: false; error: string } {
		const basic = parseBasicAuth(req.headers.authorization);
		const bodyClientId = form.client_id;
		const bodyClientSecret = form.client_secret;

		if (basic && bodyClientId && basic.clientId !== bodyClientId) {
			return { ok: false, error: "Conflicting client_id credentials" };
		}

		const clientId = basic?.clientId ?? bodyClientId;
		const clientSecret = basic?.clientSecret ?? bodyClientSecret;

		if (configuredClients.size === 0) {
			return { ok: true, clientId };
		}

		if (!clientId || !configuredClients.has(clientId)) {
			return { ok: false, error: "Unknown client_id" };
		}
		const expectedSecret = configuredClients.get(clientId) ?? "";
		if (expectedSecret && clientSecret !== expectedSecret) {
			return { ok: false, error: "Invalid client_secret" };
		}
		return { ok: true, clientId };
	}

	async function signAccessJwt(
		claims: Record<string, unknown>,
		opts: SignJwtOptions = {},
	): Promise<string> {
		const entry = opts.kid ? allKeysByKid.get(opts.kid) : currentKey;
		if (!entry) {
			throw new Error(`Unknown signing key kid: ${opts.kid}`);
		}
		const now = Math.floor(Date.now() / 1000);
		const payload: Record<string, unknown> = {
			iss: issuer,
			iat: now,
			...claims,
		};
		if (opts.expiresInSeconds === null) {
			delete payload.exp;
		} else if (!("exp" in claims)) {
			payload.exp = now + (opts.expiresInSeconds ?? defaultAccessTtl);
		}
		return signWithKey(entry, payload, opts.headerExtra);
	}

	async function handleTokenRequest(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		form: Record<string, string>,
	): Promise<void> {
		const auth = authenticateClient(req, form);
		if (!auth.ok) {
			sendJson(res, 401, {
				error: "invalid_client",
				error_description: auth.error,
			});
			return;
		}

		const grantType = form.grant_type;

		if (grantType === "refresh_token") {
			const token = form.refresh_token;
			if (!token) {
				sendJson(res, 400, {
					error: "invalid_request",
					error_description: "Missing refresh_token",
				});
				return;
			}
			const record = refreshTokens.get(token);
			if (!record || record.revoked || revokedTokens.has(token)) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Refresh token is invalid or revoked",
				});
				return;
			}
			if (record.used && singleUseRefresh) {
				// Replay detected: revoke the entire token family
				for (const entry of refreshTokens.values()) {
					if (entry.familyId === record.familyId) {
						entry.revoked = true;
					}
				}
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Refresh token has already been used",
				});
				return;
			}
			const now = Math.floor(Date.now() / 1000);
			if (record.expiresAt !== null && now >= record.expiresAt) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Refresh token has expired",
				});
				return;
			}
			if (
				record.clientId &&
				auth.clientId &&
				record.clientId !== auth.clientId
			) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Refresh token client_id mismatch",
				});
				return;
			}

			if (singleUseRefresh) {
				record.used = true;
			}

			const accessClaims: Record<string, unknown> = {
				...record.claims,
				...(record.scope ? { scope: record.scope } : {}),
			};
			const accessToken = await signAccessJwt(accessClaims);

			let nextRefreshToken = token;
			if (rotateRefresh) {
				nextRefreshToken = `rt_${randomBytes(24).toString("base64url")}`;
				const ttl = record.refreshTtlSeconds;
				refreshTokens.set(nextRefreshToken, {
					token: nextRefreshToken,
					claims: stripTimestampClaims(record.claims),
					scope: record.scope,
					clientId: record.clientId ?? auth.clientId,
					expiresAt: now + ttl,
					refreshTtlSeconds: record.refreshTtlSeconds,
					refreshExpiresIn: record.refreshExpiresIn,
					used: false,
					revoked: false,
					familyId: record.familyId,
				});
			}

			const effectiveRefreshExpiresIn =
				record.refreshExpiresIn !== undefined
					? record.refreshExpiresIn
					: defaultRefreshExpiresIn;

			sendJson(res, 200, {
				access_token: accessToken,
				token_type: "Bearer",
				expires_in: defaultAccessTtl,
				refresh_token: nextRefreshToken,
				...(typeof effectiveRefreshExpiresIn === "number"
					? { refresh_expires_in: effectiveRefreshExpiresIn }
					: {}),
				...(record.scope ? { scope: record.scope } : {}),
			});
			return;
		}

		if (grantType === "authorization_code") {
			const code = form.code;
			if (!code) {
				sendJson(res, 400, {
					error: "invalid_request",
					error_description: "Missing code",
				});
				return;
			}
			const record = authCodes.get(code);
			if (!record || record.used) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Authorization code is invalid or already used",
				});
				return;
			}
			const now = Math.floor(Date.now() / 1000);
			if (now >= record.expiresAt) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "Authorization code has expired",
				});
				return;
			}
			if (record.redirectUri && form.redirect_uri !== record.redirectUri) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "redirect_uri mismatch",
				});
				return;
			}
			if (
				record.clientId &&
				auth.clientId &&
				record.clientId !== auth.clientId
			) {
				sendJson(res, 400, {
					error: "invalid_grant",
					error_description: "client_id mismatch",
				});
				return;
			}
			if (record.codeChallenge) {
				const verifier = form.code_verifier;
				if (!verifier) {
					sendJson(res, 400, {
						error: "invalid_grant",
						error_description: "Missing code_verifier",
					});
					return;
				}
				let computedChallenge = verifier;
				if (record.codeChallengeMethod === "S256") {
					const digest = await crypto.subtle.digest(
						"SHA-256",
						new TextEncoder().encode(verifier),
					);
					computedChallenge = toBase64Url(digest);
				}
				if (computedChallenge !== record.codeChallenge) {
					sendJson(res, 400, {
						error: "invalid_grant",
						error_description: "PKCE code_verifier verification failed",
					});
					return;
				}
			}

			record.used = true;

			const accessClaims: Record<string, unknown> = {
				...record.claims,
				...(record.scope ? { scope: record.scope } : {}),
			};
			const accessToken = await signAccessJwt(accessClaims);
			const idToken = await signAccessJwt(accessClaims);
			const refreshToken = `rt_${randomBytes(24).toString("base64url")}`;
			const effectiveRefreshExpiresIn =
				record.refreshExpiresIn !== undefined
					? record.refreshExpiresIn
					: defaultRefreshExpiresIn;
			const refreshTtlSeconds = record.refreshTtlSeconds;

			refreshTokens.set(refreshToken, {
				token: refreshToken,
				claims: stripTimestampClaims(record.claims),
				scope: record.scope,
				clientId: record.clientId ?? auth.clientId,
				expiresAt: now + refreshTtlSeconds,
				refreshTtlSeconds,
				refreshExpiresIn: record.refreshExpiresIn,
				used: false,
				revoked: false,
				familyId: randomBytes(12).toString("base64url"),
			});

			sendJson(res, 200, {
				access_token: accessToken,
				id_token: idToken,
				token_type: "Bearer",
				expires_in: defaultAccessTtl,
				refresh_token: refreshToken,
				...(typeof effectiveRefreshExpiresIn === "number"
					? { refresh_expires_in: effectiveRefreshExpiresIn }
					: {}),
				...(record.scope ? { scope: record.scope } : {}),
			});
			return;
		}

		sendJson(res, 400, {
			error: "unsupported_grant_type",
			error_description: `Unsupported grant_type: ${grantType ?? ""}`,
		});
	}

	async function handleIntrospectRequest(
		req: http.IncomingMessage,
		res: http.ServerResponse,
		form: Record<string, string>,
	): Promise<void> {
		const auth = authenticateClient(req, form);
		if (!auth.ok) {
			sendJson(res, 401, {
				error: "invalid_client",
				error_description: auth.error,
			});
			return;
		}

		const token = form.token;
		if (!token || revokedTokens.has(token)) {
			sendJson(res, 200, { active: false });
			return;
		}

		const now = Math.floor(Date.now() / 1000);

		const opaque = opaqueTokens.get(token);
		if (opaque) {
			if (opaque.exp !== null && opaque.exp <= now) {
				sendJson(res, 200, { active: false });
				return;
			}
			sendJson(res, 200, {
				active: true,
				token_type: "Bearer",
				...opaque.claims,
			});
			return;
		}

		const parts = token.split(".");
		if (parts.length !== 3) {
			sendJson(res, 200, { active: false });
			return;
		}

		try {
			const header = JSON.parse(
				Buffer.from(parts[0], "base64url").toString("utf8"),
			) as { kid?: string; alg?: string };
			const payload = JSON.parse(
				Buffer.from(parts[1], "base64url").toString("utf8"),
			) as Record<string, unknown>;

			const candidateKeys =
				header.kid && allKeysByKid.has(header.kid)
					? [allKeysByKid.get(header.kid)!]
					: Array.from(allKeysByKid.values());

			let verified = false;
			for (const entry of candidateKeys) {
				if (header.alg && entry.alg !== header.alg) continue;
				if (await verifyJwtWithKey(entry, parts[0], parts[1], parts[2])) {
					verified = true;
					break;
				}
			}

			if (!verified) {
				sendJson(res, 200, { active: false });
				return;
			}
			if (typeof payload.exp === "number" && payload.exp <= now) {
				sendJson(res, 200, { active: false });
				return;
			}
			if (typeof payload.nbf === "number" && now + 30 < payload.nbf) {
				sendJson(res, 200, { active: false });
				return;
			}

			sendJson(res, 200, {
				active: true,
				token_type: "Bearer",
				...payload,
			});
		} catch {
			sendJson(res, 200, { active: false });
		}
	}

	function matchAndConsumeFault(pathname: string): OidcFault | null {
		for (let i = 0; i < faults.length; i++) {
			const entry = faults[i];
			if (entry.pathname !== "*" && entry.pathname !== pathname) continue;
			if (entry.remaining !== undefined) {
				if (entry.remaining <= 0) continue;
				entry.remaining -= 1;
				if (entry.remaining <= 0) {
					faults.splice(i, 1);
				}
			}
			return entry.fault;
		}
		return null;
	}

	const activeSockets = new Set<net.Socket>();
	let closePromise: Promise<void> | null = null;

	const server = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			void (async () => {
				const rawUrl = req.url ?? "/";
				const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
				const pathname = parsedUrl.pathname;
				const body = Buffer.concat(chunks).toString("utf8");
				const contentType = String(req.headers["content-type"] ?? "");
				let form: Record<string, string> | undefined;
				if (
					contentType.includes("application/x-www-form-urlencoded") ||
					(req.method === "POST" && body.includes("="))
				) {
					form = Object.fromEntries(new URLSearchParams(body).entries());
				}

				requests.push({
					method: req.method ?? "GET",
					url: rawUrl,
					pathname,
					headers: req.headers,
					body,
					...(form ? { form } : {}),
				});

				const fault = matchAndConsumeFault(pathname);
				if (fault) {
					if ("networkError" in fault) {
						req.socket.destroy();
						return;
					}
					if (typeof fault.body === "string") {
						res.writeHead(fault.status, {
							"content-type": "text/plain",
							...fault.headers,
						});
						res.end(fault.body);
					} else {
						sendJson(
							res,
							fault.status,
							fault.body ?? { error: "injected_fault" },
							fault.headers,
						);
					}
					return;
				}

				if (
					req.method === "GET" &&
					pathname === "/.well-known/openid-configuration"
				) {
					sendJson(res, 200, {
						issuer,
						authorization_endpoint: `${serverUrl}/authorize`,
						token_endpoint: `${serverUrl}/token`,
						jwks_uri: `${serverUrl}/jwks`,
						introspection_endpoint: `${serverUrl}/introspect`,
						response_types_supported: ["code"],
						grant_types_supported: ["authorization_code", "refresh_token"],
						code_challenge_methods_supported: ["S256", "plain"],
						token_endpoint_auth_methods_supported: [
							"client_secret_basic",
							"client_secret_post",
							"none",
						],
					});
					return;
				}

				if (req.method === "GET" && pathname === "/jwks") {
					sendJson(res, 200, {
						keys: activeJwksKeys.map((k) => k.publicJwk),
					});
					return;
				}

				if (req.method === "POST" && pathname === "/token") {
					await handleTokenRequest(req, res, form ?? {});
					return;
				}

				if (req.method === "POST" && pathname === "/introspect") {
					await handleIntrospectRequest(req, res, form ?? {});
					return;
				}

				sendJson(res, 404, { error: "not_found", path: pathname });
			})().catch((err) => {
				if (!res.headersSent) {
					sendJson(res, 500, {
						error: "server_error",
						message: err instanceof Error ? err.message : String(err),
					});
				}
			});
		});
	});

	server.on("connection", (socket: net.Socket) => {
		activeSockets.add(socket);
		socket.once("close", () => {
			activeSockets.delete(socket);
		});
	});

	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	serverUrl = `http://127.0.0.1:${port}`;
	if (!issuer) {
		issuer = serverUrl;
	}

	return {
		port,
		url: serverUrl,
		issuer,
		discoveryUrl: `${serverUrl}/.well-known/openid-configuration`,
		jwksUrl: `${serverUrl}/jwks`,
		tokenUrl: `${serverUrl}/token`,
		introspectionUrl: `${serverUrl}/introspect`,
		requests,

		signJwt(claims, opts) {
			return signAccessJwt(claims, opts);
		},

		async issueSession(claims = { sub: "user-1" }, opts = {}) {
			const now = Math.floor(Date.now() / 1000);
			const expiresIn = opts.expiresInSeconds ?? defaultAccessTtl;
			const refreshExpiresIn =
				opts.refreshExpiresIn !== undefined
					? opts.refreshExpiresIn
					: defaultRefreshExpiresIn;
			const refreshTtlSeconds =
				opts.refreshExpiresInSeconds ?? defaultRefreshTtl;
			const fullClaims: Record<string, unknown> = {
				...claims,
				...(opts.scope ? { scope: opts.scope } : {}),
			};

			let accessToken: string;
			if (opts.opaque) {
				accessToken = `at_${randomBytes(24).toString("base64url")}`;
				opaqueTokens.set(accessToken, {
					claims: {
						iss: issuer,
						iat: now,
						exp: now + expiresIn,
						...fullClaims,
					},
					exp: now + expiresIn,
				});
			} else {
				accessToken = await signAccessJwt(fullClaims, {
					expiresInSeconds: expiresIn,
				});
			}

			const refreshToken = `rt_${randomBytes(24).toString("base64url")}`;
			refreshTokens.set(refreshToken, {
				token: refreshToken,
				claims: stripTimestampClaims(claims),
				scope: opts.scope,
				clientId: opts.clientId,
				expiresAt: now + refreshTtlSeconds,
				refreshTtlSeconds,
				refreshExpiresIn: opts.refreshExpiresIn,
				used: false,
				revoked: false,
				familyId: randomBytes(12).toString("base64url"),
			});

			return {
				accessToken,
				refreshToken,
				expiresIn,
				...(typeof refreshExpiresIn === "number" ? { refreshExpiresIn } : {}),
			};
		},

		issueAuthCode(opts = {}) {
			const code = `ac_${randomBytes(20).toString("base64url")}`;
			const now = Math.floor(Date.now() / 1000);
			const claims: Record<string, unknown> = {
				sub: opts.sub ?? "user-1",
				...(opts.claims ?? {}),
			};
			authCodes.set(code, {
				code,
				claims,
				clientId: opts.clientId,
				redirectUri: opts.redirectUri,
				codeChallenge: opts.codeChallenge,
				codeChallengeMethod: opts.codeChallengeMethod ?? "S256",
				scope: opts.scope,
				expiresAt: now + (opts.expiresInSeconds ?? 300),
				refreshTtlSeconds: opts.refreshExpiresInSeconds ?? defaultRefreshTtl,
				refreshExpiresIn: opts.refreshExpiresIn,
				used: false,
			});
			return code;
		},

		async rotateKey(opts = {}) {
			keySeq += 1;
			const nextEntry = await generateSigningKey(alg, `key-${keySeq}`);
			allKeysByKid.set(nextEntry.kid, nextEntry);
			currentKey = nextEntry;
			if (opts.keepPrevious) {
				activeJwksKeys = [...activeJwksKeys, nextEntry];
			} else {
				activeJwksKeys = [nextEntry];
			}
			return {
				kid: nextEntry.kid,
				publicJwk: structuredClone(nextEntry.publicJwk),
			};
		},

		revokeToken(token: string) {
			revokedTokens.add(token);
			const rt = refreshTokens.get(token);
			if (rt) {
				rt.revoked = true;
			}
		},

		injectFault(endpoint, fault) {
			faults.push({
				pathname: normalizeEndpointPath(endpoint),
				fault,
				remaining: fault.times,
			});
		},

		clearFaults() {
			faults.length = 0;
		},

		clearRequests() {
			requests.length = 0;
		},

		close() {
			if (!closePromise) {
				closePromise = new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections?.();
					for (const socket of activeSockets) {
						socket.destroy();
					}
					activeSockets.clear();
				});
			}
			return closePromise;
		},
	};
}
