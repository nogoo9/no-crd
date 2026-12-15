import { useCallback, useEffect, useRef, useState } from "react";
import { resetHttpSession } from "~/ui/fallback.js";
import {
	decodeJwt,
	generateChallenge,
	generateRandomString,
	isSafeRedirectUri,
} from "~/ui/utils.js";

export type FetchLike = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Promise<Response>;

export interface OAuthConfig {
	discoveryUrl?: string;
	authorizationUrl?: string;
	tokenUrl?: string;
	endSessionUrl?: string;
	clientId?: string;
	loginMethod?: string;
	scopes?: string[] | string;
	scope?: string;
	subJsonPath?: string;
	rolesJsonPath?: string;
	scopeJsonPath?: string;
}

export interface OidcEndpoints {
	authorizationEndpoint: string;
	tokenEndpoint: string;
	endSessionEndpoint: string;
}

const discoveryCache = new Map<
	string,
	{
		authorization_endpoint?: string;
		token_endpoint?: string;
		end_session_endpoint?: string;
	}
>();

export function clearDiscoveryCacheForTesting(): void {
	discoveryCache.clear();
}

export function isOidcAuthConfigured(
	oauthConfig?: OAuthConfig | null,
): boolean {
	if (!oauthConfig?.clientId) return false;
	return Boolean(
		oauthConfig.discoveryUrl ||
			(oauthConfig.authorizationUrl && oauthConfig.tokenUrl),
	);
}

function isInternalClusterUrl(url?: string): boolean {
	return Boolean(url?.includes(".svc.cluster.local"));
}

function getExplicitPublicUrl(url?: string): string {
	if (!url || isInternalClusterUrl(url)) return "";
	return url;
}

export async function resolveOidcEndpoints(
	oauthConfig: OAuthConfig,
	fetchFn: FetchLike = fetch,
): Promise<OidcEndpoints> {
	let authorizationEndpoint = getExplicitPublicUrl(
		oauthConfig.authorizationUrl,
	);
	let tokenEndpoint = getExplicitPublicUrl(oauthConfig.tokenUrl);
	let endSessionEndpoint = getExplicitPublicUrl(oauthConfig.endSessionUrl);

	const discoveryUrl = oauthConfig.discoveryUrl;
	if (
		discoveryUrl &&
		(!authorizationEndpoint || !tokenEndpoint || !endSessionEndpoint)
	) {
		let doc = discoveryCache.get(discoveryUrl);
		if (!doc) {
			try {
				const resp = await fetchFn(discoveryUrl);
				if (resp.ok) {
					doc = (await resp.json()) as {
						authorization_endpoint?: string;
						token_endpoint?: string;
						end_session_endpoint?: string;
					};
					discoveryCache.set(discoveryUrl, doc);
				}
			} catch {
				// Discovery fetch failed — fallback pattern handled below
			}
		}
		if (doc) {
			if (!authorizationEndpoint && doc.authorization_endpoint) {
				authorizationEndpoint = doc.authorization_endpoint;
			}
			if (!tokenEndpoint && doc.token_endpoint) {
				tokenEndpoint = doc.token_endpoint;
			}
			if (!endSessionEndpoint && doc.end_session_endpoint) {
				endSessionEndpoint = doc.end_session_endpoint;
			}
		}
	}

	// Only fall back to Keycloak URL pattern if discovery fetch failed or lacked the endpoint
	if (!authorizationEndpoint && discoveryUrl) {
		authorizationEndpoint = discoveryUrl.replace(
			/\/\.well-known\/openid-configuration$/,
			"/protocol/openid-connect/auth",
		);
	}
	if (!tokenEndpoint && discoveryUrl) {
		tokenEndpoint = discoveryUrl.replace(
			/\/\.well-known\/openid-configuration$/,
			"/protocol/openid-connect/token",
		);
	}

	return {
		authorizationEndpoint,
		tokenEndpoint,
		endSessionEndpoint,
	};
}

const OAUTH_CALLBACK_PARAMS = [
	"code",
	"state",
	"session_state",
	"iss",
	"error",
	"error_description",
];

export function cleanOAuthCallbackUrl(href: string): string {
	const url = new URL(href);
	for (const param of OAUTH_CALLBACK_PARAMS) {
		url.searchParams.delete(param);
	}
	return url.toString();
}

export function isWorkspaceRoutePath(
	pathname: string,
	basePath: string,
): boolean {
	const normalizedBase = basePath.replace(/\/+$/, "");
	const routePrefix = `${normalizedBase}/route/`;
	return pathname.startsWith(routePrefix);
}

export function buildPostLoginRedirectUrl(
	pendingRedirect: string,
	token: string,
	basePath: string,
	attachTokenQuery: boolean,
	origin?: string,
): string {
	const resolvedOrigin =
		origin ??
		(typeof window !== "undefined"
			? window.location.origin
			: "http://localhost");
	const url = new URL(pendingRedirect, resolvedOrigin);
	if (
		attachTokenQuery &&
		token &&
		isWorkspaceRoutePath(url.pathname, basePath)
	) {
		url.searchParams.set("token", token);
	}
	return `${url.pathname}${url.search}${url.hash}`;
}

export async function mintGatewaySession(
	basePath: string,
	token: string,
	fetchFn: FetchLike = fetch,
): Promise<boolean> {
	try {
		const headers: Record<string, string> = {};
		if (token) {
			headers.Authorization = `Bearer ${token}`;
		}
		const resp = await fetchFn(`${basePath}/permissions`, {
			method: "GET",
			credentials: "same-origin",
			headers,
		});
		return resp.ok;
	} catch {
		return false;
	}
}

export interface ExchangeAuthCodeInput {
	code: string;
	state: string | null;
	expectedState: string | null;
	verifier: string | null;
	oauthConfig: OAuthConfig;
	basePath: string;
	redirectUri: string;
	pendingRedirect: string | null;
	origin?: string;
	fetchFn?: FetchLike;
}

export type ExchangeAuthCodeResult =
	| {
			ok: true;
			token: string;
			hasRefreshStored: boolean;
			redirectTarget: string | null;
	  }
	| {
			ok: false;
			error: string;
	  };

export async function exchangeAuthorizationCode({
	code,
	state,
	expectedState,
	verifier,
	oauthConfig,
	basePath,
	redirectUri,
	pendingRedirect,
	origin,
	fetchFn = fetch,
}: ExchangeAuthCodeInput): Promise<ExchangeAuthCodeResult> {
	if (!expectedState || !state || state !== expectedState) {
		return {
			ok: false,
			error: "OAuth state mismatch: authentication response rejected.",
		};
	}
	if (!verifier) {
		return {
			ok: false,
			error: "Missing PKCE code_verifier: please sign in again.",
		};
	}

	const { tokenEndpoint } = await resolveOidcEndpoints(oauthConfig, fetchFn);
	if (!tokenEndpoint) {
		return {
			ok: false,
			error: "OIDC token endpoint could not be resolved.",
		};
	}

	const body = new URLSearchParams({
		grant_type: "authorization_code",
		client_id: oauthConfig.clientId || "",
		code,
		redirect_uri: redirectUri,
		code_verifier: verifier,
	});

	let resp: Response;
	try {
		resp = await fetchFn(tokenEndpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});
	} catch (err) {
		return {
			ok: false,
			error: `SSO Token exchange error: ${err}`,
		};
	}

	if (!resp.ok) {
		const errDetail = resp.statusText || `HTTP ${resp.status}`;
		return {
			ok: false,
			error: `Token exchange failed: ${errDetail}`,
		};
	}

	const data = (await resp.json()) as {
		access_token?: string;
		id_token?: string;
		refresh_token?: string;
		refresh_expires_in?: number;
	};
	const token = data.access_token || data.id_token;
	if (!token) {
		return {
			ok: false,
			error: "Token exchange response did not include an access_token.",
		};
	}

	let hasRefreshStored = false;
	if (data.refresh_token) {
		try {
			const refreshResp = await fetchFn(`${basePath}/auth/set-refresh`, {
				method: "POST",
				credentials: "same-origin",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					refresh_token: data.refresh_token,
					refresh_expires_in: data.refresh_expires_in,
				}),
			});
			hasRefreshStored = refreshResp.ok;
			if (!refreshResp.ok) {
				console.warn(
					"Failed to store server refresh cookie:",
					refreshResp.status,
				);
			}
		} catch (refreshErr) {
			console.warn("Error storing server refresh cookie:", refreshErr);
		}
	}

	// Mint nocr_sess HttpOnly cookie via /permissions BEFORE any workspace route redirect
	const minted = await mintGatewaySession(basePath, token, fetchFn);

	let redirectTarget: string | null = null;
	if (pendingRedirect && isSafeRedirectUri(pendingRedirect)) {
		if (!minted) {
			if (typeof localStorage !== "undefined") {
				localStorage.removeItem("nocr_has_refresh");
			}
			return {
				ok: false,
				error:
					"Failed to establish workspace gateway session. Please sign in again.",
			};
		}
		redirectTarget = buildPostLoginRedirectUrl(
			pendingRedirect,
			token,
			basePath,
			!hasRefreshStored,
			origin,
		);
	}

	if (typeof localStorage !== "undefined") {
		if (hasRefreshStored) {
			localStorage.setItem("nocr_has_refresh", "true");
		} else {
			localStorage.removeItem("nocr_has_refresh");
		}
	}

	return {
		ok: true,
		token,
		hasRefreshStored,
		redirectTarget,
	};
}

export function evaluateTokenExpiry({
	token,
	isAutoRefresh,
	isAuthRequired,
	nowSeconds = Math.floor(Date.now() / 1000),
}: {
	token: string;
	isAutoRefresh: boolean;
	isAuthRequired: boolean;
	nowSeconds?: number;
}): "none" | "warn" | "relogin" | "clear" {
	if (!token) return "none";
	const payload = decodeJwt(token);
	if (!payload || typeof payload.exp !== "number") return "none";
	const timeRemaining = payload.exp - nowSeconds;
	if (timeRemaining <= 0) {
		return isAutoRefresh && isAuthRequired ? "relogin" : "clear";
	}
	if (timeRemaining <= 300) {
		return "warn";
	}
	return "none";
}

export interface UseOidcAuthOptions {
	oauthConfig: OAuthConfig;
	basePath: string;
	onToast: (message: string, type?: "success" | "error") => void;
	onSessionCleared: () => void;
}

export function useOidcAuth({
	oauthConfig,
	basePath,
	onToast,
	onSessionCleared,
}: UseOidcAuthOptions) {
	const [activeToken, setActiveToken] = useState<string>(() => {
		return typeof localStorage !== "undefined"
			? localStorage.getItem("nocr_token") || ""
			: "";
	});
	const [isExchangingCode, setIsExchangingCode] = useState<boolean>(() => {
		if (typeof window === "undefined") return false;
		const params = new URLSearchParams(window.location.search);
		return params.has("code") && !params.has("error");
	});
	const [isAutoRefresh, setIsAutoRefresh] = useState<boolean>(() => {
		if (typeof localStorage === "undefined") return true;
		return localStorage.getItem("nocr_auto_refresh") !== "false";
	});
	const [isSessionExpiringSoon, setIsSessionExpiringSoon] = useState(false);

	const isAuthRequired = isOidcAuthConfigured(oauthConfig);
	const onToastRef = useRef(onToast);
	onToastRef.current = onToast;
	const onSessionClearedRef = useRef(onSessionCleared);
	onSessionClearedRef.current = onSessionCleared;

	const handleLogin = useCallback(async () => {
		try {
			const verifier = generateRandomString(64);
			const challenge = await generateChallenge(verifier);
			const state = generateRandomString(32);
			sessionStorage.setItem("nocr_code_verifier", verifier);
			sessionStorage.setItem("nocr_oauth_state", state);

			const redirectUri = `${window.location.origin}${basePath}/ui`;
			const { authorizationEndpoint } = await resolveOidcEndpoints(oauthConfig);
			if (!authorizationEndpoint) {
				throw new Error("OIDC authorization endpoint could not be resolved.");
			}

			const authUrl = new URL(authorizationEndpoint);
			authUrl.searchParams.set("client_id", oauthConfig.clientId || "");
			authUrl.searchParams.set("response_type", "code");
			authUrl.searchParams.set("redirect_uri", redirectUri);
			authUrl.searchParams.set("code_challenge", challenge);
			authUrl.searchParams.set("code_challenge_method", "S256");
			authUrl.searchParams.set("state", state);

			const scopeStr = Array.isArray(oauthConfig.scopes)
				? oauthConfig.scopes.join(" ")
				: oauthConfig.scopes ||
					oauthConfig.scope ||
					"openid profile email offline_access mcp:read mcp:write";
			authUrl.searchParams.set("scope", scopeStr);

			window.location.href = authUrl.toString();
		} catch (err) {
			onToastRef.current(`OAuth initialization failed: ${err}`, "error");
		}
	}, [basePath, oauthConfig]);

	const handleLogout = useCallback(async () => {
		try {
			await fetch(`${basePath}/logout`, {
				method: "POST",
				credentials: "same-origin",
			});
		} catch (_) {}
		localStorage.removeItem("nocr_token");
		localStorage.removeItem("nocr_has_refresh");
		sessionStorage.removeItem("nocr_code_verifier");
		sessionStorage.removeItem("nocr_oauth_state");
		sessionStorage.removeItem("nocr_post_login_redirect_uri");
		resetHttpSession();
		setIsAutoRefresh(false);
		localStorage.setItem("nocr_auto_refresh", "false");
		setActiveToken("");
		setIsSessionExpiringSoon(false);
		onSessionClearedRef.current();

		const { endSessionEndpoint } = await resolveOidcEndpoints(oauthConfig);
		if (endSessionEndpoint) {
			try {
				const endUrl = new URL(endSessionEndpoint);
				const postLogoutRedirect = `${window.location.origin}${basePath}/ui`;
				if (!endUrl.searchParams.has("post_logout_redirect_uri")) {
					endUrl.searchParams.set(
						"post_logout_redirect_uri",
						postLogoutRedirect,
					);
				}
				if (oauthConfig.clientId && !endUrl.searchParams.has("client_id")) {
					endUrl.searchParams.set("client_id", oauthConfig.clientId);
				}
				window.location.href = endUrl.toString();
				return;
			} catch {
				// Invalid endSessionEndpoint — fall back to local logout toast
			}
		}
		onToastRef.current("Logged out successfully");
	}, [basePath, oauthConfig]);

	// Handle redirect_uri preservation & PKCE OAuth callback on mount
	useEffect(() => {
		const params = new URLSearchParams(window.location.search);
		const requestedRedirect = params.get("redirect_uri");
		if (requestedRedirect) {
			if (isSafeRedirectUri(requestedRedirect)) {
				sessionStorage.setItem(
					"nocr_post_login_redirect_uri",
					requestedRedirect,
				);
			}
			const cleanedUrl = new URL(window.location.href);
			cleanedUrl.searchParams.delete("redirect_uri");
			window.history.replaceState({}, "", cleanedUrl.toString());
		}

		const oauthError = params.get("error");
		if (oauthError) {
			const errDesc = params.get("error_description");
			sessionStorage.removeItem("nocr_oauth_state");
			sessionStorage.removeItem("nocr_code_verifier");
			window.history.replaceState(
				{},
				"",
				cleanOAuthCallbackUrl(window.location.href),
			);
			setIsExchangingCode(false);
			onToastRef.current(errDesc || `OAuth error: ${oauthError}`, "error");
			return;
		}

		const code = params.get("code");
		if (!code) {
			setIsExchangingCode(false);
			return;
		}

		let cancelled = false;
		const runCallback = async () => {
			setIsExchangingCode(true);
			const verifier = sessionStorage.getItem("nocr_code_verifier");
			const expectedState = sessionStorage.getItem("nocr_oauth_state");
			const returnedState = params.get("state");
			const pendingRedirect = sessionStorage.getItem(
				"nocr_post_login_redirect_uri",
			);

			try {
				const result = await exchangeAuthorizationCode({
					code,
					state: returnedState,
					expectedState,
					verifier,
					oauthConfig,
					basePath,
					redirectUri: `${window.location.origin}${basePath}/ui`,
					pendingRedirect,
					origin: window.location.origin,
				});

				if (cancelled) return;

				if (!result.ok) {
					onToastRef.current(result.error, "error");
					return;
				}

				localStorage.setItem("nocr_token", result.token);
				setActiveToken(result.token);
				setIsAutoRefresh(true);
				localStorage.setItem("nocr_auto_refresh", "true");

				if (result.redirectTarget) {
					sessionStorage.removeItem("nocr_post_login_redirect_uri");
					window.location.replace(result.redirectTarget);
					return;
				}
				onToastRef.current("Logged in via Single Sign-On (SSO)!");
			} finally {
				sessionStorage.removeItem("nocr_oauth_state");
				sessionStorage.removeItem("nocr_code_verifier");
				window.history.replaceState(
					{},
					"",
					cleanOAuthCallbackUrl(window.location.href),
				);
				if (!cancelled) {
					setIsExchangingCode(false);
				}
			}
		};

		void runCallback();
		return () => {
			cancelled = true;
		};
	}, [basePath, oauthConfig]);

	// Proactive OIDC Refresh Token Watcher
	useEffect(() => {
		if (!activeToken) {
			setIsSessionExpiringSoon(false);
			return;
		}

		const checkExpiry = () => {
			const outcome = evaluateTokenExpiry({
				token: activeToken,
				isAutoRefresh,
				isAuthRequired,
			});
			if (outcome === "relogin") {
				setIsSessionExpiringSoon(false);
				void handleLogin();
			} else if (outcome === "clear") {
				setIsSessionExpiringSoon(false);
				localStorage.removeItem("nocr_token");
				localStorage.removeItem("nocr_has_refresh");
				setActiveToken("");
				onToastRef.current("Session expired. Please re-authenticate.", "error");
			} else if (outcome === "warn") {
				setIsSessionExpiringSoon(true);
			} else {
				setIsSessionExpiringSoon(false);
			}
		};

		checkExpiry();
		const intervalId = setInterval(checkExpiry, 10000);
		return () => clearInterval(intervalId);
	}, [activeToken, isAutoRefresh, isAuthRequired, handleLogin]);

	const setManualToken = useCallback((token: string, autoRefresh?: boolean) => {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem("nocr_token", token);
			localStorage.removeItem("nocr_has_refresh");
		}
		setActiveToken(token);
		if (autoRefresh !== undefined) {
			setIsAutoRefresh(autoRefresh);
			if (typeof localStorage !== "undefined") {
				localStorage.setItem("nocr_auto_refresh", String(autoRefresh));
			}
		}
	}, []);

	const clearToken = useCallback(() => {
		if (typeof localStorage !== "undefined") {
			localStorage.removeItem("nocr_token");
			localStorage.removeItem("nocr_has_refresh");
		}
		setActiveToken("");
	}, []);

	const updateAutoRefresh = useCallback((enabled: boolean) => {
		setIsAutoRefresh(enabled);
		localStorage.setItem("nocr_auto_refresh", String(enabled));
	}, []);

	return {
		activeToken,
		setActiveToken,
		setManualToken,
		clearToken,
		isExchangingCode,
		isAuthRequired,
		isAutoRefresh,
		updateAutoRefresh,
		isSessionExpiringSoon,
		handleLogin,
		handleLogout,
	};
}

export interface PostLoginRedirectInput {
	pendingRedirect: string | null;
	isAuthRequired: boolean;
	activeToken: string;
	basePath: string;
	hasRefreshStored: boolean;
	origin?: string;
	fetchFn?: FetchLike;
}

export type PostLoginRedirectResult =
	| { ok: true; redirectTarget: string }
	| {
			ok: false;
			reason: "none" | "unsafe" | "session-mint-failed";
			error?: string;
	  };

export async function resolvePostLoginRedirect({
	pendingRedirect,
	isAuthRequired,
	activeToken,
	basePath,
	hasRefreshStored,
	origin,
	fetchFn = fetch,
}: PostLoginRedirectInput): Promise<PostLoginRedirectResult> {
	if (!pendingRedirect) {
		return { ok: false, reason: "none" };
	}
	if (!isSafeRedirectUri(pendingRedirect)) {
		return { ok: false, reason: "unsafe" };
	}
	if (isAuthRequired) {
		if (!activeToken) {
			return { ok: false, reason: "none" };
		}
		const minted = await mintGatewaySession(basePath, activeToken, fetchFn);
		if (!minted) {
			return {
				ok: false,
				reason: "session-mint-failed",
				error:
					"Failed to establish workspace gateway session. Please sign in again.",
			};
		}
	} else if (activeToken) {
		await mintGatewaySession(basePath, activeToken, fetchFn);
	}

	const redirectTarget = buildPostLoginRedirectUrl(
		pendingRedirect,
		activeToken || "",
		basePath,
		!hasRefreshStored,
		origin,
	);
	return { ok: true, redirectTarget };
}

export function usePostLoginRedirect({
	isInitialized,
	isExchangingCode,
	isAuthRequired,
	activeToken,
	basePath,
	onClearToken,
	onToast,
}: {
	isInitialized: boolean;
	isExchangingCode: boolean;
	isAuthRequired: boolean;
	activeToken: string;
	basePath: string;
	onClearToken?: () => void;
	onToast?: (message: string, type?: "success" | "error") => void;
}): void {
	const redirectingRef = useRef(false);
	const onClearTokenRef = useRef(onClearToken);
	onClearTokenRef.current = onClearToken;
	const onToastRef = useRef(onToast);
	onToastRef.current = onToast;

	useEffect(() => {
		if (!activeToken) {
			redirectingRef.current = false;
		}
	}, [activeToken]);

	useEffect(() => {
		if (!isInitialized || isExchangingCode || redirectingRef.current) return;
		if (isAuthRequired && !activeToken) return;
		const pendingRedirect = sessionStorage.getItem(
			"nocr_post_login_redirect_uri",
		);
		if (!pendingRedirect) return;
		if (!isSafeRedirectUri(pendingRedirect)) {
			sessionStorage.removeItem("nocr_post_login_redirect_uri");
			return;
		}

		const hasRefreshStored =
			typeof localStorage !== "undefined" &&
			localStorage.getItem("nocr_has_refresh") === "true";

		redirectingRef.current = true;
		let cancelled = false;
		let completed = false;
		void (async () => {
			const res = await resolvePostLoginRedirect({
				pendingRedirect,
				isAuthRequired,
				activeToken,
				basePath,
				hasRefreshStored,
				origin: window.location.origin,
			});
			completed = true;
			if (cancelled) return;
			if (!res.ok) {
				if (res.reason === "session-mint-failed") {
					if (res.error) {
						onToastRef.current?.(res.error, "error");
					}
					onClearTokenRef.current?.();
				}
				return;
			}
			sessionStorage.removeItem("nocr_post_login_redirect_uri");
			window.location.replace(res.redirectTarget);
		})();

		return () => {
			cancelled = true;
			if (!completed) {
				redirectingRef.current = false;
			}
		};
	}, [isInitialized, isExchangingCode, isAuthRequired, activeToken, basePath]);
}
