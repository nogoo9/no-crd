import { buildSanitizedUpstreamHeaders } from "./proxy-common.js";

/**
 * Builds header dictionary for proxy forwarding to upstream workspace containers.
 * Injects `x-workspace-jwt` and user context headers when `AUTH_INJECT_WORKSPACE_JWT` is enabled.
 *
 * @param incomingHeaders Raw request headers dictionary.
 * @param jwtPayload Decrypted JWT payload of the caller.
 * @param rawToken Raw bearer token or session JWT string.
 * @returns Modifiable headers object for upstream proxying.
 */
export function buildUpstreamAuthHeaders(
	incomingHeaders: Record<string, string | string[] | undefined>,
	jwtPayload?: Record<string, unknown>,
	rawToken?: string,
): Record<string, string> {
	return buildSanitizedUpstreamHeaders({
		incomingHeaders,
		annotations: { "nogoo9/workspace-auth-mode": "inject-headers" },
		jwtPayload,
		rawToken,
	});
}
