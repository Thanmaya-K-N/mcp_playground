import type { SessionManager } from "./sessionManager.js";
import { getContainerInternalIP } from "./dockerController.js";
import type { ToolSchema } from "./types.js";

export async function callMcpServer(
  sessionId: string,
  path: string,
  body: unknown,
  sessionManager: SessionManager,
  method: "GET" | "POST" = "POST",
): Promise<unknown> {
  const session = await sessionManager.getSession(sessionId);
  if (!session?.serverPort) {
    throw new Error("Server not detected");
  }
  const isMockSandbox = process.env.MOCK_SANDBOX === "true";
  const host = isMockSandbox
    ? "127.0.0.1"
    : session.containerId
      ? await getContainerInternalIP(session.containerId)
      : null;

  if (!host) {
    throw new Error("Server not detected");
  }

  const response = await fetch(`http://${host}:${session.serverPort}${path}`, {
    method,
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    headers: { "Content-Type": "application/json" },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`MCP server call failed (${response.status})`);
  }

  return response.json();
}

export async function discoverTools(sessionId: string, sessionManager: SessionManager): Promise<ToolSchema[]> {
  const session = await sessionManager.getSession(sessionId);
  if (!session) throw new Error("Session not found");

  const endpoint = session.discoveryEndpoint ?? "/tools";
  const result = await callMcpServer(sessionId, endpoint, undefined, sessionManager, "GET");
  if (!Array.isArray(result)) throw new Error("Invalid tools payload");

  return result as ToolSchema[];
}
