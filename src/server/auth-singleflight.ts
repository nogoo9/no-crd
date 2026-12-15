import { createHash } from "node:crypto";
import { getLogger } from "@logtape/logtape";

const logger = getLogger(["nogoo9", "auth", "singleflight"]);

const RECENT_REFRESH_GRACE_MS = 5000;

export type RefreshResult = {
	jwtPayload: any;
	token: string;
	rotatedRefreshToken: string;
	refreshExpiresIn?: number;
};

/**
 * Typed error raised during an OIDC refresh token exchange, distinguishing
 * definitive token rejection (`invalid_grant`, `invalid_token`, 400, 401)
 * from transient IdP/network failures (5xx, timeout, connection errors).
 */
export class OidcRefreshError extends Error {
	readonly statusCode?: number;
	readonly errorCode?: string;
	readonly isDefinitiveRejection: boolean;

	constructor(
		message: string,
		options: {
			statusCode?: number;
			errorCode?: string;
			isDefinitiveRejection: boolean;
		},
	) {
		super(message);
		this.name = "OidcRefreshError";
		this.statusCode = options.statusCode;
		this.errorCode = options.errorCode;
		this.isDefinitiveRejection = options.isDefinitiveRejection;
	}
}

function hashRefreshToken(decryptedRefresh: string): string {
	return createHash("sha256").update(decryptedRefresh).digest("hex");
}

/**
 * In-flight refresh promises keyed by SHA-256 digest of the decrypted refresh token.
 * Ensures concurrent requests for the same token coalesce into
 * a single IdP round-trip (singleflight pattern).
 */
const inflightRefreshes = new Map<string, Promise<RefreshResult>>();

/**
 * Short-lived (~5s) post-settlement grace cache keyed by SHA-256 digest of the
 * decrypted refresh token so sequential/delayed requests carrying the pre-rotation
 * token do not fail with `invalid_grant` against single-use IdP rotation.
 */
const recentRefreshes = new Map<
	string,
	{ result: RefreshResult; expiresAt: number }
>();

// Exported for testing only
export const _testInflightRefreshes = inflightRefreshes;
export const _testRecentRefreshes = recentRefreshes;

export function _resetRefreshCachesForTesting(): void {
	inflightRefreshes.clear();
	recentRefreshes.clear();
}

function getValidGraceEntry(tokenHash: string): RefreshResult | null {
	const cached = recentRefreshes.get(tokenHash);
	if (!cached) return null;
	if (cached.expiresAt <= Date.now()) {
		recentRefreshes.delete(tokenHash);
		return null;
	}
	const exp = cached.result.jwtPayload?.exp;
	if (typeof exp === "number" && exp <= Math.floor(Date.now() / 1000)) {
		recentRefreshes.delete(tokenHash);
		return null;
	}
	return cached.result;
}

/**
 * Singleflight wrapper for refresh token exchange.
 * Coalesces concurrent calls sharing the same refresh token into a single request
 * and serves settled results for a short grace window (~5s).
 */
export function deduplicateRefreshCall(
	decryptedRefresh: string,
	executor: () => Promise<RefreshResult>,
): Promise<RefreshResult> {
	const tokenHash = hashRefreshToken(decryptedRefresh);
	const existing = inflightRefreshes.get(tokenHash);
	if (existing) {
		logger.debug("Coalescing concurrent refresh request (singleflight hit)");
		return existing;
	}

	const graceResult = getValidGraceEntry(tokenHash);
	if (graceResult) {
		logger.debug("Serving settled refresh result from grace cache");
		return Promise.resolve(graceResult);
	}

	const promise = executor()
		.then((result) => {
			const expiresAt = Date.now() + RECENT_REFRESH_GRACE_MS;
			recentRefreshes.set(tokenHash, { result, expiresAt });
			const timer = setTimeout(() => {
				const current = recentRefreshes.get(tokenHash);
				if (current && current.expiresAt <= Date.now()) {
					recentRefreshes.delete(tokenHash);
				}
			}, RECENT_REFRESH_GRACE_MS);
			if (typeof timer === "object" && typeof timer.unref === "function") {
				timer.unref();
			}
			return result;
		})
		.finally(() => {
			inflightRefreshes.delete(tokenHash);
		});

	inflightRefreshes.set(tokenHash, promise);
	return promise;
}
