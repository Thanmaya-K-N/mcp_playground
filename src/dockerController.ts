import Docker from "dockerode";
import { createWriteStream } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import tar from "tar-stream";
import yauzl from "yauzl";
import { z } from "zod";
import type { McpConfig } from "./types.js";

const docker = new Docker();
const baseImage = process.env.SANDBOX_IMAGE ?? "mcp-playground-base:latest";
const mockRoot = path.join(process.cwd(), ".mock-sandboxes");

const mcpSchema = z.object({
  server: z.object({
    port: z.number().int().min(1).max(65535),
    discoveryEndpoint: z.string().min(1),
    invokeEndpoint: z.string().min(1),
  }),
  client: z.object({
    model: z.string().min(1),
    temperature: z.number().min(0).max(2),
    maxTokens: z.number().int().min(1).max(8192),
  }),
});

export function isMockSandboxEnabled(): boolean {
  return process.env.MOCK_SANDBOX === "true";
}

export async function createMockWorkspace(sessionId: string): Promise<{ containerId: string; workspacePath: string }> {
  const workspacePath = path.join(mockRoot, sessionId);
  await fs.mkdir(workspacePath, { recursive: true });
  return { containerId: `mock-${sessionId}`, workspacePath };
}

export async function destroyMockWorkspace(workspacePath?: string): Promise<void> {
  if (!workspacePath) return;
  await fs.rm(workspacePath, { recursive: true, force: true });
}

export async function createSandboxSession(sessionId: string): Promise<string> {
  const container = await docker.createContainer({
    Image: baseImage,
    Cmd: ["bash", "-lc", "sleep infinity"],
    Tty: true,
    WorkingDir: "/workspace",
    User: "sandbox",
    Labels: {
      "mcp.session": sessionId,
      "mcp.ttl": String(Date.now() + 30 * 60 * 1000),
    },
    HostConfig: {
      Memory: 1024 * 1024 * 1024,
      NanoCpus: 1_000_000_000,
      Privileged: false,
      AutoRemove: true,
      ReadonlyRootfs: false,
    },
  });
  await container.start();
  return container.id;
}

export async function destroySandboxSession(containerId: string): Promise<void> {
  const container = docker.getContainer(containerId);
  try {
    await container.stop({ t: 0 });
  } catch {
    // already stopped
  }
  try {
    await container.remove({ force: true });
  } catch {
    // already removed
  }
}

async function runExec(containerId: string, cmd: string[]): Promise<string> {
  const container = docker.getContainer(containerId);
  const exec = await container.exec({
    Cmd: cmd,
    AttachStdout: true,
    AttachStderr: true,
    WorkingDir: "/workspace",
  });

  const stream = await exec.start({});
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  container.modem.demuxStream(stream, stdout, stderr);

  const outChunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  stdout.on("data", (chunk) => outChunks.push(chunk));
  stderr.on("data", (chunk) => errChunks.push(chunk));

  await new Promise<void>((resolve) => stream.on("end", () => resolve()));
  const inspect = await exec.inspect();
  const output = Buffer.concat([...outChunks, ...errChunks]).toString("utf8");
  if (inspect.ExitCode !== 0) {
    throw new Error(output || `Command failed: ${cmd.join(" ")}`);
  }
  return output;
}

async function validateZipNoTraversal(zipPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zipFile) => {
      if (openErr || !zipFile) return reject(openErr ?? new Error("Invalid zip"));

      zipFile.readEntry();
      zipFile.on("entry", (entry) => {
        const name = entry.fileName.replaceAll("\\", "/");
        if (name.startsWith("/") || name.includes("../")) {
          zipFile.close();
          return reject(new Error("Zip contains invalid paths"));
        }
        zipFile.readEntry();
      });
      zipFile.on("end", () => resolve());
      zipFile.on("error", reject);
    });
  });
}

function safeZipName(name: string): string {
  const normalized = path.posix.normalize(name.replaceAll("\\", "/")).replace(/^\.\//, "");
  if (!normalized || normalized === ".") return "";
  if (normalized.startsWith("../") || normalized.includes("/../") || normalized === ".." || normalized.startsWith("/")) {
    throw new Error("Zip contains invalid paths");
  }
  return normalized;
}

async function extractZipToLocalWorkspace(zipPath: string, workspacePath: string): Promise<void> {
  await fs.mkdir(workspacePath, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (openErr, zipFile) => {
      if (openErr || !zipFile) return reject(openErr ?? new Error("Invalid zip"));

      zipFile.readEntry();
      zipFile.on("entry", (entry) => {
        let safeName = "";
        try {
          safeName = safeZipName(entry.fileName);
        } catch (error) {
          zipFile.close();
          reject(error);
          return;
        }

        if (!safeName) {
          zipFile.readEntry();
          return;
        }

        const target = path.join(workspacePath, safeName);
        const targetResolved = path.resolve(target);
        const rootResolved = path.resolve(workspacePath);
        if (!targetResolved.startsWith(rootResolved)) {
          zipFile.close();
          reject(new Error("Zip contains invalid paths"));
          return;
        }

        if (/\/$/.test(entry.fileName)) {
          void fs.mkdir(targetResolved, { recursive: true }).then(() => zipFile.readEntry()).catch(reject);
          return;
        }

        void (async () => {
          await fs.mkdir(path.dirname(targetResolved), { recursive: true });
          zipFile.openReadStream(entry, (streamErr, readStream) => {
            if (streamErr || !readStream) {
              reject(streamErr ?? new Error("Failed to read zip entry"));
              return;
            }
            void pipeline(readStream, createWriteStream(targetResolved)).then(() => zipFile.readEntry()).catch(reject);
          });
        })().catch(reject);
      });

      zipFile.on("end", () => resolve());
      zipFile.on("error", reject);
    });
  });
}

async function putFileIntoContainer(containerId: string, sourcePath: string, targetName: string): Promise<void> {
  const content = await fs.readFile(sourcePath);
  const pack = tar.pack();
  pack.entry({ name: targetName }, content);
  pack.finalize();

  const container = docker.getContainer(containerId);
  await container.putArchive(pack, { path: "/workspace" });
}

export async function getWorkspaceFileTree(containerId: string): Promise<string[]> {
  const output = await runExec(containerId, ["bash", "-lc", "cd /workspace && find . -maxdepth 5 -type f | sed 's#^./##'"]);
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export async function readWorkspaceFile(containerId: string, relativePath: string): Promise<string> {
  if (relativePath.includes("..") || relativePath.startsWith("/")) {
    throw new Error("Invalid path");
  }
  return runExec(containerId, ["bash", "-lc", `cd /workspace && cat "${relativePath.replaceAll('"', '\\"')}"`]);
}

export async function uploadAndExtractZip({
  containerId,
  zipPath,
}: {
  containerId: string;
  zipPath: string;
}): Promise<{ tree: string[]; mcpConfig?: McpConfig }> {
  await validateZipNoTraversal(zipPath);
  await putFileIntoContainer(containerId, zipPath, "project.zip");
  await runExec(containerId, ["bash", "-lc", "cd /workspace && unzip -o project.zip && rm -f project.zip"]);
  const tree = await getWorkspaceFileTree(containerId);

  let mcpConfig: McpConfig | undefined;
  if (tree.includes("mcp.json")) {
    const raw = await readWorkspaceFile(containerId, "mcp.json");
    const json = JSON.parse(raw) as unknown;
    mcpConfig = mcpSchema.parse(json);
  }

  return { tree, mcpConfig };
}

export async function uploadAndExtractZipLocal({
  workspacePath,
  zipPath,
}: {
  workspacePath: string;
  zipPath: string;
}): Promise<{ tree: string[]; mcpConfig?: McpConfig }> {
  await validateZipNoTraversal(zipPath);
  await extractZipToLocalWorkspace(zipPath, workspacePath);
  const tree = await getLocalWorkspaceFileTree(workspacePath);

  let mcpConfig: McpConfig | undefined;
  const mcpPath = path.join(workspacePath, "mcp.json");
  try {
    const raw = await fs.readFile(mcpPath, "utf8");
    mcpConfig = mcpSchema.parse(JSON.parse(raw) as unknown);
  } catch {
    mcpConfig = undefined;
  }

  return { tree, mcpConfig };
}

function assertSafeLocalPath(workspacePath: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\0")) {
    throw new Error("Invalid path");
  }
  const normalized = relativePath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.includes("../") || normalized === "..") {
    throw new Error("Invalid path");
  }
  const resolved = path.resolve(workspacePath, normalized);
  const rootResolved = path.resolve(workspacePath);
  if (!resolved.startsWith(rootResolved)) {
    throw new Error("Invalid path");
  }
  return resolved;
}

export async function getLocalWorkspaceFileTree(workspacePath: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (currentPath: string, depth: number): Promise<void> => {
    if (depth > 5) return;
    const entries = await fs.readdir(currentPath, { withFileTypes: true });
    for (const entry of entries) {
      const nextPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await walk(nextPath, depth + 1);
      } else if (entry.isFile()) {
        files.push(path.relative(workspacePath, nextPath).replaceAll("\\", "/"));
      }
    }
  };
  await walk(workspacePath, 0);
  return files.sort();
}

export async function readLocalWorkspaceFile(workspacePath: string, relativePath: string): Promise<string> {
  const target = assertSafeLocalPath(workspacePath, relativePath);
  return fs.readFile(target, "utf8");
}

export async function getContainerInternalIP(containerId: string): Promise<string> {
  const inspect = await docker.getContainer(containerId).inspect();
  const networks = inspect.NetworkSettings.Networks as Record<string, { IPAddress?: string }>;
  const firstNetwork = Object.values(networks)[0];
  if (!firstNetwork?.IPAddress) {
    throw new Error("Container IP not found");
  }
  return firstNetwork.IPAddress;
}
