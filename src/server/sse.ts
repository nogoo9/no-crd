import { getLogger } from "@logtape/logtape";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

const logger = getLogger(["nogoo9", "server", "sse"]);

const DEFAULT_MAX_SESSIONS = 1000;
const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1000;

export interface McpSession {
	server: McpServer;
	transport: WebStandardStreamableHTTPServerTransport;
	ownerSub?: string;
	lastActivityAt?: number;
}

export class McpSessionManager {
	private readonly sessions = new Map<string, McpSession>();
	private readonly maxSessions: number;
	private readonly idleTtlMs: number;

	constructor(options?: { maxSessions?: number; idleTtlMs?: number }) {
		this.maxSessions = options?.maxSessions ?? DEFAULT_MAX_SESSIONS;
		this.idleTtlMs = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
	}

	public get size(): number {
		return this.sessions.size;
	}

	private isExpired(session: McpSession, now: number): boolean {
		if (this.idleTtlMs <= 0) return false;
		const lastActive = session.lastActivityAt ?? now;
		return now - lastActive > this.idleTtlMs;
	}

	public pruneIdleSessions(now = Date.now()): void {
		for (const [id, session] of this.sessions.entries()) {
			if (this.isExpired(session, now)) {
				this.sessions.delete(id);
				void session.server.close().catch(() => {});
			}
		}
	}

	public get(sessionId: string): McpSession | undefined {
		const session = this.sessions.get(sessionId);
		if (!session) return undefined;
		const now = Date.now();
		if (this.isExpired(session, now)) {
			this.sessions.delete(sessionId);
			void session.server.close().catch(() => {});
			return undefined;
		}
		session.lastActivityAt = now;
		return session;
	}

	public has(sessionId: string): boolean {
		const session = this.sessions.get(sessionId);
		if (!session) return false;
		if (this.isExpired(session, Date.now())) {
			this.sessions.delete(sessionId);
			void session.server.close().catch(() => {});
			return false;
		}
		return true;
	}

	public set(sessionId: string, session: McpSession): void {
		const now = Date.now();
		this.pruneIdleSessions(now);
		if (
			!this.sessions.has(sessionId) &&
			this.sessions.size >= this.maxSessions
		) {
			let oldestId: string | null = null;
			let oldestAt = Number.POSITIVE_INFINITY;
			for (const [id, s] of this.sessions.entries()) {
				const ts = s.lastActivityAt ?? 0;
				if (ts < oldestAt) {
					oldestAt = ts;
					oldestId = id;
				}
			}
			if (oldestId !== null) {
				const evicted = this.sessions.get(oldestId);
				this.sessions.delete(oldestId);
				if (evicted) {
					void evicted.server.close().catch(() => {});
				}
				logger.warn(
					"Evicted idle MCP session due to max capacity: {sessionId}",
					{
						sessionId: oldestId,
					},
				);
			}
		}
		logger.info("Session initialized: {sessionId}", { sessionId });
		this.sessions.set(sessionId, {
			...session,
			lastActivityAt: session.lastActivityAt ?? now,
		});
	}

	public async closeSession(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (session) {
			logger.info("Session closed: {sessionId}", { sessionId });
			this.sessions.delete(sessionId);
			try {
				await session.server.close();
			} catch (_) {}
		}
	}

	public async closeAll(): Promise<void> {
		const closing: Promise<void>[] = [];
		for (const session of this.sessions.values()) {
			closing.push(session.server.close().catch(() => {}));
		}
		this.sessions.clear();
		await Promise.all(closing);
	}

	public async resetAll(): Promise<void> {
		await this.closeAll();
	}
}

export const sessionManager = new McpSessionManager();
