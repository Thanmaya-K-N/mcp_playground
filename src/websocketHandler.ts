import { WebSocketServer, type WebSocket } from "ws";
import type { Server } from "node:http";
import Docker from "dockerode";
import { spawn } from "node:child_process";
import type { SessionManager } from "./sessionManager.js";
import type { SessionStatus, TraceEvent } from "./types.js";

const docker = new Docker();

type WsMessage =
  | { type: "terminal-input"; data: string }
  | { type: "ping" }
  | { type: string; [key: string]: unknown };

export function createWebsocketHandler({
  httpServer,
  sessionManager,
}: {
  httpServer: Server;
  sessionManager: SessionManager;
}) {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });
  const roomMap = new Map<string, Set<WebSocket>>();

  const join = (sessionId: string, socket: WebSocket) => {
    const room = roomMap.get(sessionId) ?? new Set<WebSocket>();
    room.add(socket);
    roomMap.set(sessionId, room);
  };

  const leave = (sessionId: string, socket: WebSocket) => {
    const room = roomMap.get(sessionId);
    room?.delete(socket);
    if (room && room.size === 0) roomMap.delete(sessionId);
  };

  const broadcast = (sessionId: string, payload: unknown) => {
    const room = roomMap.get(sessionId);
    if (!room) return;
    const json = JSON.stringify(payload);
    for (const socket of room) {
      if (socket.readyState === socket.OPEN) {
        socket.send(json);
      }
    }
  };

  wss.on("connection", async (socket, req) => {
    const url = new URL(req.url ?? "", "http://localhost");
    const sessionId = url.searchParams.get("sessionId");
    if (!sessionId) {
      socket.close();
      return;
    }

    const session = await sessionManager.getSession(sessionId);
    if (!session?.containerId) {
      socket.close();
      return;
    }

    join(sessionId, socket);
    await sessionManager.updateSession(sessionId, { lastActivity: new Date().toISOString() });

    const isMockSandbox = process.env.MOCK_SANDBOX === "true";

    if (isMockSandbox) {
      const shell = process.platform === "win32" ? "powershell.exe" : "bash";
      const proc = spawn(shell, [], {
        cwd: session.workspacePath ?? process.cwd(),
        stdio: "pipe",
      });

      proc.stdout.on("data", (chunk: Buffer) => {
        broadcast(sessionId, { type: "terminal-output", data: chunk.toString("utf8") });
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        broadcast(sessionId, { type: "terminal-output", data: chunk.toString("utf8") });
      });

      socket.on("message", async (data) => {
        const msg = JSON.parse(data.toString()) as WsMessage;
        if (msg.type === "terminal-input" && typeof msg.data === "string") {
          proc.stdin.write(msg.data);
          await sessionManager.updateSession(sessionId, { status: "SERVER_RUNNING" });
        }
        if (msg.type === "ping") {
          await sessionManager.updateSession(sessionId, {});
        }
      });

      socket.on("close", () => {
        leave(sessionId, socket);
        proc.kill();
      });

      return;
    }

    const container = docker.getContainer(session.containerId);
    const exec = await container.exec({
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: ["bash"],
      WorkingDir: "/workspace",
      User: "sandbox",
    });

    const stream = await exec.start({ hijack: true, stdin: true });
    stream.on("data", (chunk: Buffer) => {
      broadcast(sessionId, { type: "terminal-output", data: chunk.toString("utf8") });
    });

    socket.on("message", async (data) => {
      const msg = JSON.parse(data.toString()) as WsMessage;
      if (msg.type === "terminal-input" && typeof msg.data === "string") {
        stream.write(msg.data);
        await sessionManager.updateSession(sessionId, { status: "SERVER_RUNNING" });
      }
      if (msg.type === "ping") {
        await sessionManager.updateSession(sessionId, {});
      }
    });

    socket.on("close", () => {
      leave(sessionId, socket);
      stream.end();
    });
  });

  return {
    broadcastSessionStatus(sessionId: string, status: SessionStatus) {
      broadcast(sessionId, { type: "status", status });
    },
    broadcastLlmEvent(sessionId: string, event: TraceEvent) {
      broadcast(sessionId, { type: "llm", event });
    },
  };
}
