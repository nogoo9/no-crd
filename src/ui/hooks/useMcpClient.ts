import { useCallback, useEffect, useRef, useState } from "react";
import {
	callServerToolFallback,
	initHttpFallback,
	lastHttpFallbackError,
	resetHttpSession,
} from "~/ui/fallback.js";

export interface McpAppBridge {
	connect: () => Promise<void>;
	callServerTool: (params: {
		name: string;
		arguments?: Record<string, unknown>;
	}) => Promise<any>;
}

export interface ConnectMcpWithFallbackOptions {
	mcpApp: McpAppBridge;
	getActiveToken: () => string;
	isAuthRequired: boolean;
	basePath?: string;
	onUpdateToken: (token: string) => void;
	onUnauthorized: () => void;
	onAuthErrorToast?: (message: string) => void;
}

export type ConnectMcpResult =
	| { ok: true; mode: "bridge" | "http-fallback" }
	| { ok: false; unauthorized: boolean; error: string };

export async function connectMcpWithFallback({
	mcpApp,
	getActiveToken,
	isAuthRequired,
	basePath,
	onUpdateToken,
	onUnauthorized,
	onAuthErrorToast,
}: ConnectMcpWithFallbackOptions): Promise<ConnectMcpResult> {
	try {
		await mcpApp.connect();
		return { ok: true, mode: "bridge" };
	} catch (err) {
		const initialToken = getActiveToken();
		const fallbackResult = await initHttpFallback(
			initialToken,
			onUnauthorized,
			onUpdateToken,
			basePath,
		);
		if (fallbackResult.ok) {
			mcpApp.callServerTool = async (params) => {
				const storedToken =
					typeof localStorage !== "undefined"
						? localStorage.getItem("nocr_token")
						: null;
				const currentToken = storedToken || getActiveToken() || "";
				if (isAuthRequired && !currentToken) {
					const msg =
						"Authentication required: Please sign in to perform this action.";
					onAuthErrorToast?.(msg);
					return { isError: true, error: msg };
				}
				return callServerToolFallback(
					params.name,
					params.arguments || {},
					currentToken,
					onUpdateToken,
					onUnauthorized,
					basePath,
				);
			};
			return { ok: true, mode: "http-fallback" };
		}

		const errorMsg = `Failed to connect to MCP Host client: ${err}${
			lastHttpFallbackError ? ` (HTTP Fallback: ${lastHttpFallbackError})` : ""
		}`;
		return {
			ok: false,
			unauthorized: fallbackResult.unauthorized,
			error: errorMsg,
		};
	}
}

export interface UseMcpClientOptions {
	mcpApp: McpAppBridge;
	activeToken: string;
	isAuthRequired: boolean;
	basePath: string;
	onUpdateToken: (token: string) => void;
	onClearToken: () => void;
	onAuthErrorToast: (message: string) => void;
}

export function useMcpClient({
	mcpApp,
	activeToken,
	isAuthRequired,
	basePath,
	onUpdateToken,
	onClearToken,
	onAuthErrorToast,
}: UseMcpClientOptions) {
	const [isInitialized, setIsInitialized] = useState(false);
	const [connectionError, setConnectionError] = useState<string | null>(null);

	const activeTokenRef = useRef(activeToken);
	activeTokenRef.current = activeToken;

	const onUpdateTokenRef = useRef(onUpdateToken);
	onUpdateTokenRef.current = onUpdateToken;

	const onClearTokenRef = useRef(onClearToken);
	onClearTokenRef.current = onClearToken;

	const onAuthErrorToastRef = useRef(onAuthErrorToast);
	onAuthErrorToastRef.current = onAuthErrorToast;

	const canConnect = !isAuthRequired || Boolean(activeToken);

	const handleUnauthorized = useCallback(() => {
		onClearTokenRef.current();
		setIsInitialized(false);
		setConnectionError(null);
	}, []);

	const resetConnection = useCallback(() => {
		resetHttpSession();
		setIsInitialized(false);
		setConnectionError(null);
	}, []);

	useEffect(() => {
		if (!canConnect) {
			setIsInitialized(false);
			return;
		}
		if (isInitialized) return;

		let isMounted = true;
		const init = async () => {
			const res = await connectMcpWithFallback({
				mcpApp,
				getActiveToken: () => activeTokenRef.current,
				isAuthRequired,
				basePath,
				onUpdateToken: (token) => {
					if (isMounted) onUpdateTokenRef.current(token);
				},
				onUnauthorized: () => {
					if (isMounted) handleUnauthorized();
				},
				onAuthErrorToast: (msg) => {
					onAuthErrorToastRef.current(msg);
				},
			});

			if (!isMounted) return;
			if (res.ok) {
				setConnectionError(null);
				setIsInitialized(true);
			} else if (res.unauthorized) {
				// Do not strand user on connectionError screen when 401 occurs under OIDC
				if (isAuthRequired) {
					setConnectionError(null);
				} else {
					setConnectionError(res.error);
				}
				setIsInitialized(false);
			} else {
				console.error(res.error);
				setConnectionError(res.error);
			}
		};

		void init();
		return () => {
			isMounted = false;
		};
	}, [
		canConnect,
		isInitialized,
		isAuthRequired,
		basePath,
		mcpApp,
		handleUnauthorized,
	]);

	return {
		isInitialized,
		connectionError,
		canConnect,
		setConnectionError,
		setIsInitialized,
		resetConnection,
	};
}
