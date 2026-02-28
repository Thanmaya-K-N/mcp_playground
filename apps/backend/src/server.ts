import cors from "cors";
import express from "express";
import multer from "multer";
import { createServer } from "node:http";
import path from "node:path";
import { promises as fs } from "node:fs";
import { createSessionManager } from "../../../src/sessionManager.js";
import {
  createMockWorkspace,
  createSandboxSession,
  destroyMockWorkspace,
  destroySandboxSession,
  getLocalWorkspaceFileTree,
  getWorkspaceFileTree,
  isMockSandboxEnabled,
  readLocalWorkspaceFile,
  readWorkspaceFile,
  uploadAndExtractZipLocal,
  uploadAndExtractZip,
} from "../../../src/dockerController.js";
import { discoverTools } from "../../../src/mcpProxy.js";
import { runPrompt } from "../../../src/toolRuntime.js";
import { createWebsocketHandler } from "../../../src/websocketHandler.js";
import type { SessionStatus } from "../../../src/types.js";

const app = express();
const httpServer = createServer(app);
const isMockSandbox = isMockSandboxEnabled();

const upload = multer({
  dest: path.join(process.cwd(), "tmp"),
  limits: { fileSize: 50 * 1024 * 1024 },
});

app.use(cors());
app.use(express.json({ limit: "2mb" }));

const sessionManager = createSessionManager({
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
});

const wsHandler = createWebsocketHandler({ httpServer, sessionManager });

app.post("/api/session", async (req, res) => {
  const userId = String(req.headers["x-user-id"] ?? req.ip ?? "anonymous");
  const activeCount = await sessionManager.countActiveSessionsByUser(userId);
  if (activeCount >= 3) {
    return res.status(429).json({ error: "Max 3 concurrent sessions per user" });
  }

  const session = await sessionManager.createSession(userId);
  try {
    const sandbox = isMockSandbox
      ? await createMockWorkspace(session.sessionId)
      : { containerId: await createSandboxSession(session.sessionId), workspacePath: undefined };

    const updated = await sessionManager.updateSession(session.sessionId, {
      containerId: sandbox.containerId,
      workspacePath: sandbox.workspacePath,
      status: "CONTAINER_STARTED",
    });
    wsHandler.broadcastSessionStatus(session.sessionId, "CONTAINER_STARTED");
    return res.json(updated);
  } catch (error) {
    await sessionManager.markExpired(session.sessionId);
    return res.status(500).json({ error: "Failed to start sandbox", details: String(error) });
  }
});

app.get("/api/session/:sessionId", async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  return res.json(session);
});

app.post("/api/session/:sessionId/upload", upload.single("project"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Missing zip file" });

  const { sessionId } = req.params;
  const session = await sessionManager.getSession(sessionId);
  if (!session || (!session.containerId && !session.workspacePath)) {
    return res.status(404).json({ error: "Session not found" });
  }

  try {
    const result = isMockSandbox && session.workspacePath
      ? await uploadAndExtractZipLocal({ workspacePath: session.workspacePath, zipPath: req.file.path })
      : await uploadAndExtractZip({
          containerId: session.containerId!,
          zipPath: req.file.path,
        });

    if (!result.mcpConfig) {
      await sessionManager.updateSession(sessionId, { status: "PROJECT_UPLOADED" });
      return res.status(400).json({ error: "mcp.json not found", tree: result.tree });
    }

    const updated = await sessionManager.updateSession(sessionId, {
      status: "PROJECT_UPLOADED",
      mcpConfig: result.mcpConfig,
      serverPort: result.mcpConfig.server.port,
      discoveryEndpoint: result.mcpConfig.server.discoveryEndpoint,
      invokeEndpoint: result.mcpConfig.server.invokeEndpoint,
      modelConfig: result.mcpConfig.client,
    });

    wsHandler.broadcastSessionStatus(sessionId, "PROJECT_UPLOADED");
    return res.json({ session: updated, tree: result.tree });
  } catch (error) {
    return res.status(400).json({ error: String(error) });
  } finally {
    await fs.rm(req.file.path, { force: true });
  }
});

app.get("/api/session/:sessionId/tree", async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session || (!session.containerId && !session.workspacePath)) {
    return res.status(404).json({ error: "Session not found" });
  }
  const tree = isMockSandbox && session.workspacePath
    ? await getLocalWorkspaceFileTree(session.workspacePath)
    : await getWorkspaceFileTree(session.containerId!);
  res.json({ tree });
});

app.get("/api/session/:sessionId/file", async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session || (!session.containerId && !session.workspacePath)) {
    return res.status(404).json({ error: "Session not found" });
  }
  const targetPath = String(req.query.path ?? "");
  if (!targetPath) return res.status(400).json({ error: "Path is required" });

  try {
    const content = isMockSandbox && session.workspacePath
      ? await readLocalWorkspaceFile(session.workspacePath, targetPath)
      : await readWorkspaceFile(session.containerId!, targetPath);
    return res.json({ content });
  } catch (error) {
    return res.status(400).json({ error: String(error) });
  }
});

app.post("/api/session/:sessionId/tools/discover", async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });
  if (!session.serverPort) return res.status(400).json({ error: "Server not detected" });

  try {
    const tools = await discoverTools(session.sessionId, sessionManager);
    const nextStatus: SessionStatus = tools.length > 0 ? "TOOLS_DISCOVERED" : session.status;
    await sessionManager.updateSession(session.sessionId, { status: nextStatus, mcpTools: tools });
    wsHandler.broadcastSessionStatus(session.sessionId, nextStatus);
    return res.json({ tools });
  } catch (error) {
    return res.status(502).json({ error: "Server not detected", details: String(error) });
  }
});

app.post("/api/session/:sessionId/prompt", async (req, res) => {
  const { prompt } = req.body as { prompt?: string };
  if (!prompt) return res.status(400).json({ error: "Prompt is required" });
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });

  try {
    await runPrompt({
      sessionId: session.sessionId,
      prompt,
      sessionManager,
      onEvent: (event) => wsHandler.broadcastLlmEvent(session.sessionId, event),
    });

    await sessionManager.updateSession(session.sessionId, { status: "ACTIVE" });
    wsHandler.broadcastSessionStatus(session.sessionId, "ACTIVE");
    return res.json({ ok: true });
  } catch (error) {
    return res.status(502).json({ error: String(error) });
  }
});

app.post("/api/session/:sessionId/kill", async (req, res) => {
  const session = await sessionManager.getSession(req.params.sessionId);
  if (!session) return res.status(404).json({ error: "Session not found" });

  if (isMockSandbox) {
    await destroyMockWorkspace(session.workspacePath);
  } else if (session.containerId) {
    await destroySandboxSession(session.containerId);
  }
  await sessionManager.destroySession(session.sessionId);
  wsHandler.broadcastSessionStatus(session.sessionId, "DESTROYED");
  res.json({ ok: true });
});

setInterval(async () => {
  const expired = await sessionManager.getExpiredSessions();
  for (const session of expired) {
    if (isMockSandbox) {
      await destroyMockWorkspace(session.workspacePath).catch(() => undefined);
    } else if (session.containerId) {
      await destroySandboxSession(session.containerId).catch(() => undefined);
    }
    await sessionManager.destroySession(session.sessionId);
    wsHandler.broadcastSessionStatus(session.sessionId, "DESTROYED");
  }
}, 2 * 60 * 1000);

const port = Number(process.env.PORT ?? 8080);
httpServer.listen(port, () => {
  console.log(`Backend listening on :${port}`);
});
