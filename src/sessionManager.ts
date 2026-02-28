import { Redis } from "ioredis";
import { v4 as uuid } from "uuid";
import type { SessionRecord, SessionStatus, TraceEvent } from "./types.js";

const SESSION_KEY_PREFIX = "mcp:session:";

export function createSessionManager({ redisUrl }: { redisUrl: string }) {
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, lazyConnect: false });

  const key = (sessionId: string) => `${SESSION_KEY_PREFIX}${sessionId}`;

  return {
    async createSession(userId: string): Promise<SessionRecord> {
      const now = new Date().toISOString();
      const session: SessionRecord = {
        sessionId: uuid(),
        userId,
        createdAt: now,
        lastActivity: now,
        status: "CREATED",
        trace: [],
      };
      await redis.set(key(session.sessionId), JSON.stringify(session));
      return session;
    },

    async getSession(sessionId: string): Promise<SessionRecord | null> {
      const raw = await redis.get(key(sessionId));
      if (!raw) return null;
      return JSON.parse(raw) as SessionRecord;
    },

    async updateSession(sessionId: string, patch: Partial<SessionRecord>): Promise<SessionRecord> {
      const current = await this.getSession(sessionId);
      if (!current) throw new Error("Session not found");
      const next: SessionRecord = {
        ...current,
        ...patch,
        lastActivity: new Date().toISOString(),
      };
      await redis.set(key(sessionId), JSON.stringify(next));
      return next;
    },

    async appendTrace(sessionId: string, event: TraceEvent): Promise<void> {
      const current = await this.getSession(sessionId);
      if (!current) return;
      current.trace = [...current.trace, event].slice(-200);
      current.lastActivity = new Date().toISOString();
      await redis.set(key(sessionId), JSON.stringify(current));
    },

    async setStatus(sessionId: string, status: SessionStatus): Promise<void> {
      await this.updateSession(sessionId, { status });
    },

    async getAllSessions(): Promise<SessionRecord[]> {
      const keys = await redis.keys(`${SESSION_KEY_PREFIX}*`);
      if (!keys.length) return [];
      const values = await redis.mget(...keys);
      return values.filter(Boolean).map((v: string | null) => JSON.parse(v!) as SessionRecord);
    },

    async countActiveSessionsByUser(userId: string): Promise<number> {
      const sessions = await this.getAllSessions();
      return sessions.filter(
        (session) =>
          session.userId === userId &&
          !["EXPIRED", "DESTROYED"].includes(session.status),
      ).length;
    },

    async getExpiredSessions(): Promise<SessionRecord[]> {
      const sessions = await this.getAllSessions();
      const now = Date.now();
      return sessions.filter((session) => {
        const ageMs = now - new Date(session.createdAt).getTime();
        const idleMs = now - new Date(session.lastActivity).getTime();
        return ageMs > 30 * 60 * 1000 || idleMs > 5 * 60 * 1000;
      });
    },

    async markExpired(sessionId: string): Promise<void> {
      await this.updateSession(sessionId, { status: "EXPIRED" });
    },

    async destroySession(sessionId: string): Promise<void> {
      const existing = await this.getSession(sessionId);
      if (!existing) return;
      existing.status = "DESTROYED";
      existing.lastActivity = new Date().toISOString();
      await redis.set(key(sessionId), JSON.stringify(existing));
      await redis.expire(key(sessionId), 60);
    },
  };
}

export type SessionManager = ReturnType<typeof createSessionManager>;
