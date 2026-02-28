import { callMcpServer } from "./mcpProxy.js";
import { streamModelResponse } from "./llmClient.js";
import type { SessionManager } from "./sessionManager.js";
import type { TraceEvent } from "./types.js";

export async function runPrompt({
  sessionId,
  prompt,
  sessionManager,
  onEvent,
}: {
  sessionId: string;
  prompt: string;
  sessionManager: SessionManager;
  onEvent: (event: TraceEvent) => void;
}): Promise<void> {
  const session = await sessionManager.getSession(sessionId);
  if (!session?.modelConfig) throw new Error("mcp.json not found");

  const tools = session.mcpTools ?? [];

  const push = async (event: TraceEvent) => {
    await sessionManager.appendTrace(sessionId, event);
    onEvent(event);
  };

  await push({ type: "trace", payload: { stage: "User Prompt", prompt } });

  let firstPass;
  try {
    firstPass = await streamModelResponse({
      modelConfig: session.modelConfig,
      messages: [{ role: "user", content: prompt }],
      tools,
      onToken: (token) => onEvent({ type: "token", payload: token }),
    });
  } catch (error) {
    firstPass = await streamModelResponse({
      modelConfig: session.modelConfig,
      messages: [{ role: "user", content: prompt }],
      tools,
      onToken: (token) => onEvent({ type: "token", payload: token }),
    }).catch(() => {
      throw error;
    });
  }

  await push({
    type: "trace",
    payload: {
      stage: "LLM Initial Response",
      text: firstPass.text,
      toolCalls: firstPass.toolCalls,
    },
  });

  if (!firstPass.toolCalls.length) return;

  const invokeEndpoint = session.invokeEndpoint ?? "/invoke";

  for (const toolCall of firstPass.toolCalls) {
    const input = safeParseJson(toolCall.arguments);
    await push({
      type: "trace",
      payload: { stage: "Tool Invocation", toolName: toolCall.name, input },
    });

    try {
      const output = await callMcpServer(
        sessionId,
        invokeEndpoint,
        { toolName: toolCall.name, input },
        sessionManager,
        "POST",
      );

      await push({
        type: "trace",
        payload: { stage: "Tool Output", toolName: toolCall.name, output },
      });

      const finalPass = await streamModelResponse({
        modelConfig: session.modelConfig,
        messages: [
          { role: "user", content: prompt },
          { role: "assistant", content: firstPass.text },
          { role: "tool", content: JSON.stringify(output) },
        ],
        tools,
        onToken: (token) => onEvent({ type: "token", payload: token }),
      });

      await push({
        type: "trace",
        payload: { stage: "LLM Final Response", text: finalPass.text },
      });
    } catch (error) {
      await push({
        type: "error",
        payload: { message: "Tool call failed", detail: String(error) },
      });
      throw error;
    }
  }
}

function safeParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}
