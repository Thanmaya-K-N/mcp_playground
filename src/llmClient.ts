import type { ModelConfig, ToolSchema } from "./types.js";

type LlmMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
};

type StreamHandlers = {
  onToken: (token: string) => void;
};

export async function streamModelResponse({
  modelConfig,
  messages,
  tools,
  onToken,
}: {
  modelConfig: ModelConfig;
  messages: LlmMessage[];
  tools: ToolSchema[];
  onToken: (token: string) => void;
}): Promise<{ text: string; toolCalls: Array<{ name: string; arguments: string }> }> {
  const baseUrl = process.env.NEMOTRON_API_URL ?? "https://integrate.api.nvidia.com/v1";
  const apiKey = process.env.NEMOTRON_API_KEY;
  if (!apiKey) throw new Error("NEMOTRON_API_KEY missing");

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelConfig.model,
      temperature: modelConfig.temperature,
      max_tokens: modelConfig.maxTokens,
      stream: true,
      messages,
      tools: tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      })),
    }),
    signal: AbortSignal.timeout(25_000),
  });

  if (!response.ok || !response.body) {
    throw new Error(`LLM request failed (${response.status})`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  const toolCalls: Array<{ name: string; arguments: string }> = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      const parsed = JSON.parse(payload) as {
        choices?: Array<{
          delta?: {
            content?: string;
            tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
          };
        }>;
      };

      const delta = parsed.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) {
        text += delta.content;
        onToken(delta.content);
      }

      for (const call of delta.tool_calls ?? []) {
        const name = call.function?.name;
        const args = call.function?.arguments ?? "{}";
        if (name) {
          toolCalls.push({ name, arguments: args });
        }
      }
    }
  }

  return { text, toolCalls };
}

export type { LlmMessage, StreamHandlers };
