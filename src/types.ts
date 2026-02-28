export type SessionStatus =
  | "CREATED"
  | "CONTAINER_STARTED"
  | "PROJECT_UPLOADED"
  | "SERVER_RUNNING"
  | "TOOLS_DISCOVERED"
  | "ACTIVE"
  | "EXPIRED"
  | "DESTROYED";

export type ToolSchema = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
};

export type ModelConfig = {
  model: string;
  temperature: number;
  maxTokens: number;
};

export type McpConfig = {
  server: {
    port: number;
    discoveryEndpoint: string;
    invokeEndpoint: string;
  };
  client: ModelConfig;
};

export type TraceEvent =
  | { type: "trace"; payload: unknown }
  | { type: "token"; payload: string }
  | { type: "error"; payload: { message: string; detail?: unknown } };

export type SessionRecord = {
  sessionId: string;
  userId: string;
  containerId?: string;
  workspacePath?: string;
  createdAt: string;
  lastActivity: string;
  status: SessionStatus;
  mcpTools?: ToolSchema[];
  serverPort?: number;
  discoveryEndpoint?: string;
  invokeEndpoint?: string;
  mcpConfig?: McpConfig;
  modelConfig?: ModelConfig;
  trace: TraceEvent[];
};
