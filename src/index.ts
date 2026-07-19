#!/usr/bin/env node
/**
 * statelode-bridge: stdio JSON-RPC to StateLode's Streamable HTTP MCP endpoint.
 *
 * The bridge owns transport only. It does not know task semantics; it forwards
 * IDE frames to POST /mcp, preserves the MCP session header, and relays GET /mcp
 * SSE push messages back as stdio JSON lines for stdio-first IDEs.
 */
import { EventSource } from "eventsource";
import { readFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runInit } from "./init.js";
import { runSetup } from "./setup.js";

export * from "./init.js";
export * from "./setup.js";

export const PACKAGE_NAME = "statelode-bridge" as const;
export const DEFAULT_MCP_URL = "https://api.statelode.dev/mcp" as const;
export const DEFAULT_TOKEN_ENV = "STATELODE_TOKEN" as const;
export const MCP_SESSION_ID_HEADER = "mcp-session-id" as const;

/**
 * Exposed for install UIs and diagnostics. Runtime forwarding stays generic so
 * protocol changes do not require every installed bridge to learn tool details.
 */
export const FORWARDED_TOOLS = ["task_search", "task_get", "task_mutate"] as const;

type HeaderInput = ConstructorParameters<typeof Headers>[0];
type JsonRpcId = string | number | null;

interface BridgeCliOptions {
  endpointUrl: URL;
  workspaceAuthToken: string;
}

interface BridgeRuntimeOptions extends BridgeCliOptions {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
  };
}

class CliInputError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CliInputError";
  }
}

class HttpBridgeError extends Error {
  public constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpBridgeError";
  }
}

/**
 * Parse the CLI used by IDE MCP configs. `--token` supports onboarding snippets;
 * env loading supports safer checked-in configs that reference `${STATELODE_TOKEN}`.
 */
export function parseCliOptions(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): BridgeCliOptions | "help" | "version" {
  let endpointUrl: string = DEFAULT_MCP_URL;
  let token: string | undefined;
  let tokenEnvName: string = DEFAULT_TOKEN_ENV;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];

    if (arg === "--help" || arg === "-h") {
      return "help";
    }

    if (arg === "--version" || arg === "-v") {
      return "version";
    }

    if (arg === "--token") {
      token = readFlagValue(args, index, arg);
      index += 1;
      continue;
    }

    if (arg === "--token-env") {
      tokenEnvName = readFlagValue(args, index, arg);
      index += 1;
      continue;
    }

    if (arg === "--url" || arg === "--endpoint") {
      endpointUrl = readFlagValue(args, index, arg);
      index += 1;
      continue;
    }

    throw new CliInputError(`Unknown option: ${arg}`);
  }

  const workspaceAuthToken = token ?? env[tokenEnvName];

  if (workspaceAuthToken === undefined || workspaceAuthToken.trim().length === 0) {
    throw new CliInputError(
      `Missing StateLode token. Pass --token <token> or set ${tokenEnvName}.`,
    );
  }

  if (/\s/.test(workspaceAuthToken)) {
    throw new CliInputError("StateLode token must not contain whitespace.");
  }

  return {
    endpointUrl: parseEndpointUrl(endpointUrl),
    workspaceAuthToken,
  };
}

/**
 * Bridges newline-delimited stdio JSON-RPC and StateLode's HTTP/SSE MCP endpoint
 * while keeping bearer tokens out of stderr and JSON-RPC error payloads.
 */
export class GliaBridge {
  private sessionId: string | undefined;
  private sse: EventSource | undefined;
  private closed = false;

  public constructor(private readonly options: BridgeRuntimeOptions) {}

  /** Run until stdin closes, then close the held SSE connection. */
  public async run(): Promise<void> {
    const lines = createInterface({
      input: this.options.stdin,
      crlfDelay: Number.POSITIVE_INFINITY,
    });

    lines.on("line", (line) => {
      void this.handleLine(line);
    });

    await new Promise<void>((resolve) => {
      lines.once("close", resolve);
    });

    this.close();
  }

  /** Release the SSE connection without emitting shutdown noise to the IDE. */
  public close(): void {
    this.closed = true;
    this.sse?.close();
    this.sse = undefined;
  }

  private async handleLine(line: string): Promise<void> {
    const body = line.trim();

    if (body.length === 0) {
      return;
    }

    const parsed = parseJson(body);

    if (!parsed.ok) {
      await this.writeJsonRpcError(null, -32700, "Invalid JSON-RPC frame.");
      return;
    }

    const requestId = extractJsonRpcId(parsed.value);

    try {
      await this.forward(body);
    } catch (error) {
      const message = this.safeErrorMessage(error);

      if (requestId === undefined) {
        await writeLine(this.options.stderr, message);
        return;
      }

      await this.writeJsonRpcError(requestId, -32000, message);
    }
  }

  private async forward(body: string): Promise<void> {
    const response = await fetch(this.options.endpointUrl, {
      method: "POST",
      headers: this.headers("application/json, text/event-stream", true),
      body,
    });

    this.captureSession(response.headers);

    if (!response.ok) {
      throw new HttpBridgeError(response.status, await readResponseText(response));
    }

    this.openSse();

    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      await this.relaySseStream(response);
      return;
    }

    const responseBody = (await response.text()).trim();

    if (responseBody.length > 0) {
      await writeLine(this.options.stdout, responseBody);
    }
  }

  private openSse(): void {
    if (this.closed || this.sse !== undefined) {
      return;
    }

    const relay = (event: Event) => {
      const data = readProperty(event, "data");

      if (typeof data === "string") {
        void this.relayJsonLine(data);
      }
    };

    this.sse = new EventSource(this.options.endpointUrl, {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          headers: this.headers("text/event-stream", false, init?.headers),
        }),
    });

    this.sse.addEventListener("message", relay);
    this.sse.addEventListener("notification", relay);
    this.sse.addEventListener("error", (event) => {
      if (this.closed) {
        return;
      }

      const code = readProperty(event, "code");
      const suffix = typeof code === "number" ? ` with HTTP ${code}` : "";
      void writeLine(this.options.stderr, `StateLode SSE connection interrupted${suffix}.`);

      if (code === 401 || code === 403) {
        this.sse?.close();
        this.sse = undefined;
      }
    });
  }

  private async relaySseStream(response: Response): Promise<void> {
    if (response.body === null) {
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        buffer = await this.flushSseBlocks(buffer);
      }

      buffer += decoder.decode();

      if (buffer.trim().length > 0) {
        await this.relayJsonLine(readSseData(buffer));
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async flushSseBlocks(buffer: string): Promise<string> {
    const normalized = buffer.replace(/\r\n/gu, "\n");
    const blocks = normalized.split("\n\n");
    const rest = blocks.pop() ?? "";

    for (const block of blocks) {
      await this.relayJsonLine(readSseData(block));
    }

    return rest;
  }

  private async relayJsonLine(data: string): Promise<void> {
    const line = data.trim();

    if (line.length === 0) {
      return;
    }

    if (!parseJson(line).ok) {
      await writeLine(this.options.stderr, "Dropped non-JSON SSE event from StateLode API.");
      return;
    }

    await writeLine(this.options.stdout, line);
  }

  private captureSession(headers: Headers): void {
    const nextSessionId = headers.get(MCP_SESSION_ID_HEADER);

    if (nextSessionId === null || nextSessionId.trim().length === 0) {
      return;
    }

    if (this.sessionId !== undefined && this.sessionId !== nextSessionId) {
      this.sse?.close();
      this.sse = undefined;
    }

    this.sessionId = nextSessionId;
  }

  private headers(accept: string, includeContentType: boolean, init?: HeaderInput): Headers {
    const headers = new Headers(init);
    headers.set("Authorization", `Bearer ${this.options.workspaceAuthToken}`);
    headers.set("Accept", accept);

    if (includeContentType) {
      headers.set("Content-Type", "application/json");
    }

    if (this.sessionId !== undefined) {
      headers.set("Mcp-Session-Id", this.sessionId);
    }

    return headers;
  }

  private safeErrorMessage(error: unknown): string {
    const message =
      error instanceof HttpBridgeError
        ? `StateLode MCP endpoint returned HTTP ${error.statusCode}${formatDetail(error.message)}.`
        : error instanceof Error
          ? `StateLode bridge request failed: ${error.message}.`
          : "StateLode bridge request failed.";

    return message.replaceAll(
      this.options.workspaceAuthToken,
      maskSecret(this.options.workspaceAuthToken),
    );
  }

  private async writeJsonRpcError(id: JsonRpcId, code: number, message: string): Promise<void> {
    await writeLine(
      this.options.stdout,
      JSON.stringify(createJsonRpcErrorResponse(id, code, message)),
    );
  }
}

/** Create the JSON-RPC error object emitted when bridge transport fails. */
export function createJsonRpcErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
): JsonRpcErrorResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** CLI entry point used by the published `statelode-bridge` binary. */
export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (argv[0] === "init") {
    await runInit(argv.slice(1), { cwd: process.cwd(), stdout: process.stdout });
    return;
  }

  if (argv[0] === "setup") {
    await runSetup(argv.slice(1), { stdout: process.stdout });
    return;
  }

  const options = parseCliOptions(argv, env);

  if (options === "help") {
    process.stdout.write(helpText());
    return;
  }

  if (options === "version") {
    process.stdout.write(`${PACKAGE_NAME} ${readVersion()}\n`);
    return;
  }

  const bridge = new GliaBridge({
    ...options,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  });

  const shutdown = () => {
    bridge.close();
    process.exit(0);
  };

  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await bridge.run();
}

function readFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];

  if (value === undefined || value.startsWith("-")) {
    throw new CliInputError(`${flag} requires a value.`);
  }

  return value;
}

function parseEndpointUrl(endpointUrl: string): URL {
  try {
    const parsed = new URL(endpointUrl);

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new CliInputError("--url must use http:// or https://.");
    }

    return parsed;
  } catch (error) {
    if (error instanceof CliInputError) {
      throw error;
    }

    throw new CliInputError("--url must be a valid HTTP(S) URL.");
  }
}

function parseJson(input: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(input) as unknown };
  } catch {
    return { ok: false };
  }
}

function extractJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (!isRecord(value) || !("id" in value)) {
    return undefined;
  }

  return typeof value.id === "string" || typeof value.id === "number" || value.id === null
    ? value.id
    : undefined;
}

function readSseData(block: string): string {
  return block
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart())
    .join("\n")
    .trim();
}

function readProperty(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

async function readResponseText(response: Response): Promise<string> {
  try {
    return (await response.text()).trim();
  } catch {
    return "";
  }
}

function formatDetail(detail: string): string {
  return detail.length > 0 ? `: ${detail}` : "";
}

function maskSecret(secret: string): string {
  return secret.length <= 12 ? "[redacted]" : `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

function helpText(): string {
  return `statelode-bridge

Usage:
  statelode-bridge --token <statelode_live_...> [--url https://api.statelode.dev/mcp]
  STATELODE_TOKEN=<statelode_live_...> statelode-bridge [--url https://api.statelode.dev/mcp]
  statelode-bridge init [project-slug]   Pin this repo to a StateLode project.

Options:
  --token <token>       StateLode bearer token for the workspace.
  --token-env <name>    Environment variable to read when --token is omitted.
  --url <url>           StateLode MCP endpoint. Defaults to ${DEFAULT_MCP_URL}.
  -h, --help            Show this help.
  -v, --version         Show the bridge version.

Commands:
  init                  Write statelode.json + an AGENTS.md block. See: init --help.
`;
}

async function writeLine(stream: Writable, line: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    stream.write(`${line}\n`, (error: Error | null | undefined) => {
      if (error !== undefined && error !== null) {
        reject(error);
        return;
      }

      resolve();
    });
  });
}

function isMainModule(): boolean {
  const entrypoint = process.argv[1];
  if (entrypoint === undefined) return false;
  try {
    // `process.argv[1]` is the npm `.bin/statelode-bridge` SYMLINK when launched
    // via npx or a global/local install; `import.meta.url` is the realpath to
    // dist/index.js. Comparing them raw never matches, so main() silently never
    // runs (the package's test spawns dist/index.js directly and masked this).
    // Resolve symlinks on both sides before comparing.
    return realpathSync(entrypoint) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

/** Read the published version from package.json; falls back if unreadable. */
function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

if (isMainModule()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unexpected bridge failure.";
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
