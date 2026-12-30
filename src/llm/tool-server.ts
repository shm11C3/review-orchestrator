import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { LlmTool, ToolHandlers, ToolResult } from "./client.js";

/** Largest request accepted; a tool call's arguments are a few hundred bytes. */
const MAX_BODY = 1024 * 1024;
const PROTOCOL_VERSION = "2025-06-18";
/** Claude Code moves a larger tool result to a file, which the review has no tool to read. */
const MAX_RESULT_CHARS = 500_000;

export interface ToolServer {
  url: string;
  /** Value of the Authorization header a caller must send. */
  authorization: string;
  close(): Promise<void>;
}

interface RpcRequest {
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sameSecret(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Serves a review's tools over MCP (streamable HTTP, JSON responses only) to a program on
 * this machine, so that a model run by that program uses the same handlers, budgets and
 * evidence record as the tool loop of the API clients. It listens on 127.0.0.1 only and
 * answers only requests with the random token. Calls run one at a time, in order.
 */
export async function serveTools(
  tools: readonly LlmTool[],
  handlers: ToolHandlers,
): Promise<ToolServer> {
  const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
  let queue: Promise<unknown> = Promise.resolve();

  const call = async (name: unknown, input: unknown): Promise<ToolResult> => {
    const handler =
      typeof name === "string" && Object.hasOwn(handlers, name) ? handlers[name] : undefined;
    if (!handler) return { text: `Unknown tool "${String(name)}".`, isError: true };
    try {
      return await handler(input);
    } catch (e) {
      return { text: `Tool failed: ${(e as Error).message}`, isError: true };
    }
  };

  const answer = async (rpc: RpcRequest): Promise<Record<string, unknown>> => {
    switch (rpc.method) {
      case "initialize":
        return {
          result: {
            protocolVersion: rpc.params?.protocolVersion ?? PROTOCOL_VERSION,
            capabilities: { tools: {} },
            serverInfo: { name: "review-orchestrator", version: "1" },
          },
        };
      case "ping":
        return { result: {} };
      case "tools/list":
        return {
          result: {
            tools: tools.map((t) => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
              annotations: { readOnlyHint: true },
              _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
            })),
          },
        };
      case "tools/call": {
        const run = queue.then(() => call(rpc.params?.name, rpc.params?.arguments ?? {}));
        queue = run;
        const { text, isError } = await run;
        return { result: { content: [{ type: "text", text }], isError: isError ?? false } };
      }
      default:
        return { error: { code: -32601, message: "method not found" } };
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, body === undefined ? {} : { "content-type": "application/json" });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (!sameSecret(req.headers.authorization, authorization)) return send(401);
    // No server-initiated messages, so there is no stream to open.
    if (req.method !== "POST") return send(405);
    let rpc: RpcRequest;
    try {
      rpc = JSON.parse(await readBody(req)) as RpcRequest;
    } catch {
      return send(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "bad JSON" } });
    }
    // A notification gets no answer.
    if (rpc.id === undefined || rpc.id === null) return send(202);
    send(200, { jsonrpc: "2.0", id: rpc.id, ...(await answer(rpc)) });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    authorization,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
