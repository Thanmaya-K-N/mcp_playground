"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useRef, useState } from "react";
import "xterm/css/xterm.css";

const Monaco = dynamic(() => import("@monaco-editor/react"), { ssr: false });

type SessionStatus =
  | "CREATED"
  | "CONTAINER_STARTED"
  | "PROJECT_UPLOADED"
  | "SERVER_RUNNING"
  | "TOOLS_DISCOVERED"
  | "ACTIVE"
  | "EXPIRED"
  | "DESTROYED";

type TraceEvent = {
  type: "trace" | "token" | "error";
  payload: unknown;
};

type ToolSchema = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
};

type SessionResponse = {
  sessionId: string;
  status: SessionStatus;
  modelConfig?: { model: string; temperature: number; maxTokens: number };
  mcpTools?: ToolSchema[];
};

const apiBase = process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:8080";

export default function Home() {
  const [session, setSession] = useState<SessionResponse | null>(null);
  const [terminalStarted, setTerminalStarted] = useState(false);
  const [tree, setTree] = useState<string[]>([]);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [fileContent, setFileContent] = useState<string>("");
  const [prompt, setPrompt] = useState("");
  const [chat, setChat] = useState<string[]>([]);
  const [trace, setTrace] = useState<TraceEvent[]>([]);
  const [error, setError] = useState<string>("");
  const terminalContainerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<{ write: (data: string) => void; dispose: () => void } | null>(null);

  const statusColor = useMemo(() => {
    if (!session) return "#6b7280";
    if (["ACTIVE", "TOOLS_DISCOVERED", "SERVER_RUNNING"].includes(session.status)) return "#22c55e";
    if (["EXPIRED", "DESTROYED"].includes(session.status)) return "#ef4444";
    return "#f59e0b";
  }, [session]);

  const canStartTerminal = useMemo(() => {
    if (!session) return false;
    return ["PROJECT_UPLOADED", "SERVER_RUNNING", "TOOLS_DISCOVERED", "ACTIVE"].includes(session.status);
  }, [session]);

  useEffect(() => {
    if (!terminalStarted) return;

    let disposed = false;
    let term: import("xterm").Terminal | null = null;
    let fit: import("@xterm/addon-fit").FitAddon | null = null;

    const start = async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("xterm"),
        import("@xterm/addon-fit"),
      ]);
      if (disposed) return;

      term = new Terminal({ convertEol: true, cursorBlink: true, theme: { background: "#0b1220" } });
      fit = new FitAddon();
      term.loadAddon(fit);
      termRef.current = term;

      if (terminalContainerRef.current) {
        term.open(terminalContainerRef.current);
        fit.fit();
        term.writeln("Sandbox terminal ready. Run your MCP server manually here.");
      }

      term.onData((data) => {
        wsRef.current?.send(JSON.stringify({ type: "terminal-input", data }));
      });
    };

    void start();

    const onResize = () => fit?.fit();
    window.addEventListener("resize", onResize);

    return () => {
      disposed = true;
      window.removeEventListener("resize", onResize);
      termRef.current?.dispose();
      termRef.current = null;
    };
  }, [terminalStarted]);

  useEffect(() => {
    if (!session || !terminalStarted) return;
    const ws = new WebSocket(`${apiBase.replace("http", "ws")}/ws?sessionId=${session.sessionId}`);
    wsRef.current = ws;

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "terminal-output") {
          termRef.current?.write(msg.data);
        }
        if (msg.type === "status") {
          setSession((old) => (old ? { ...old, status: msg.status } : old));
        }
        if (msg.type === "llm") {
          if (msg.event?.type === "token") {
            setChat((prev) => {
              const next = [...prev];
              if (!next.length || !next[next.length - 1].startsWith("assistant: ")) {
                next.push(`assistant: ${msg.event.payload}`);
              } else {
                next[next.length - 1] += msg.event.payload;
              }
              return next;
            });
          }
          setTrace((prev) => [...prev, msg.event]);
        }
      } catch {
        // ignore malformed events
      }
    };

    ws.onclose = () => {
      wsRef.current = null;
    };

    return () => ws.close();
  }, [session?.sessionId, terminalStarted]);

  const createSession = async () => {
    setError("");
    const response = await fetch(`${apiBase}/api/session`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) {
      setError(data.error ?? "Failed to create session");
      return;
    }
    setSession(data);
    setTree([]);
    setSelectedPath("");
    setFileContent("");
    setChat([]);
    setTrace([]);
    setTerminalStarted(false);
  };

  const killSession = async () => {
    if (!session) return;
    await fetch(`${apiBase}/api/session/${session.sessionId}/kill`, { method: "POST" });
    setSession((old) => (old ? { ...old, status: "DESTROYED" } : old));
    setTerminalStarted(false);
  };

  const uploadZip = async (file: File) => {
    if (!session) return;
    const formData = new FormData();
    formData.append("project", file);

    const response = await fetch(`${apiBase}/api/session/${session.sessionId}/upload`, {
      method: "POST",
      body: formData,
    });

    const data = await response.json();
    if (!response.ok) {
      setError(data.error ?? "Upload failed");
      if (data.tree) setTree(data.tree);
      return;
    }

    setSession(data.session);
    setTree(data.tree ?? []);
    setError("");
    setTerminalStarted(false);
  };

  const startTerminal = () => {
    if (!canStartTerminal) {
      setError("Upload project first, then start terminal");
      return;
    }
    setError("");
    setTerminalStarted(true);
  };

  const discover = async () => {
    if (!session) return;
    const response = await fetch(`${apiBase}/api/session/${session.sessionId}/tools/discover`, { method: "POST" });
    const data = await response.json();
    if (!response.ok) {
      setError(data.error ?? "Server not detected");
      return;
    }
    setSession((old) => (old ? { ...old, mcpTools: data.tools, status: "TOOLS_DISCOVERED" } : old));
  };

  const sendPrompt = async () => {
    if (!session || !prompt.trim()) return;
    setChat((prev) => [...prev, `user: ${prompt}`]);
    const current = prompt;
    setPrompt("");
    const response = await fetch(`${apiBase}/api/session/${session.sessionId}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: current }),
    });
    if (!response.ok) {
      const data = await response.json();
      setError(data.error ?? "Prompt failed");
    }
  };

  const loadFile = async (targetPath: string) => {
    if (!session) return;
    setSelectedPath(targetPath);
    const response = await fetch(
      `${apiBase}/api/session/${session.sessionId}/file?path=${encodeURIComponent(targetPath)}`,
    );
    const data = await response.json();
    if (!response.ok) {
      setError(data.error ?? "Failed to read file");
      return;
    }
    setFileContent(data.content ?? "");
  };

  return (
    <main>
      <header className="row" style={{ padding: 12, borderBottom: "1px solid #2a2f3a" }}>
        <button onClick={createSession}>New Session</button>
        <button onClick={createSession}>Restart</button>
        <button onClick={killSession}>Kill Session</button>
        <span>Session ID: {session?.sessionId ?? "-"}</span>
        <span style={{ color: statusColor }}>Status: {session?.status ?? "-"}</span>
        <button onClick={discover} disabled={!session}>Refresh Tools</button>
        <input
          type="file"
          accept=".zip"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file) uploadZip(file);
          }}
        />
      </header>

      <div className="grid">
        <section className="panel">
          <h3>Chat</h3>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {chat.map((line, index) => (
              <pre key={`${line}-${index}`}>{line}</pre>
            ))}
          </div>

          <div className="row" style={{ marginTop: 10 }}>
            <input value={prompt} onChange={(event) => setPrompt(event.target.value)} style={{ flex: 1 }} />
            <button onClick={sendPrompt}>Send</button>
          </div>

          <h3>Tool Trace</h3>
          {trace.map((entry, index) => (
            <details key={index}>
              <summary>{entry.type}</summary>
              <pre>{JSON.stringify(entry.payload, null, 2)}</pre>
            </details>
          ))}

          <h3>Model Settings</h3>
          <pre>{JSON.stringify(session?.modelConfig ?? {}, null, 2)}</pre>
          {error ? <pre style={{ color: "#f87171" }}>{error}</pre> : null}
        </section>

        <section className="panel" style={{ display: "grid", gridTemplateRows: "280px 1fr", gap: 10 }}>
          <div>
            {!terminalStarted ? (
              <>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <h3 style={{ margin: 0 }}>File Tree</h3>
                  <button onClick={startTerminal} disabled={!canStartTerminal}>Start Terminal</button>
                </div>
                <div style={{ maxHeight: 220, overflow: "auto", marginTop: 10 }}>
                  {tree.map((item) => (
                    <button key={item} onClick={() => loadFile(item)} style={{ display: "block", marginBottom: 4, width: "100%" }}>
                      {item}
                    </button>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="row" style={{ justifyContent: "space-between" }}>
                  <h3 style={{ margin: 0 }}>Sandbox Terminal</h3>
                  <button onClick={() => setTerminalStarted(false)}>Back to File Tree</button>
                </div>
                <div
                  ref={terminalContainerRef}
                  style={{ height: 230, width: "100%", border: "1px solid #374151", marginTop: 10 }}
                />
              </>
            )}
          </div>

          <div>
            <h3>Monaco Viewer {selectedPath ? `- ${selectedPath}` : ""}</h3>
            <Monaco
              height="100%"
              defaultLanguage="javascript"
              value={fileContent}
              options={{ readOnly: true, minimap: { enabled: false } }}
            />
          </div>
        </section>
      </div>
    </main>
  );
}
