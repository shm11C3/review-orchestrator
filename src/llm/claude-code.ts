import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as v from "valibot";
import type { LlmConfig } from "../policy/schema.js";
import {
  type JsonRequest,
  type LlmClient,
  LlmError,
  type LlmTool,
  outputJsonSchema,
  type ToolHandlers,
  type ToolLoopBudget,
} from "./client.js";
import { OwnWork, type WorkRef } from "./own-work.js";
import { serveTools } from "./tool-server.js";

type ClaudeCodeConfig = Extract<LlmConfig, { adapter: "claude-code" }>;

const SERVER = "review";
/** A review that takes longer than this is stuck. */
const RUN_TIMEOUT_MS = 30 * 60_000;
/** Claude Code hands in the structured answer with a tool call of its own. */
const TURNS_FOR_ANSWER = 3;

/**
 * Credentials that would win over the login of the Claude plan and bill something else, or
 * send the request to another provider. `claude -p` uses an API key whenever it sees one.
 */
const OTHER_CREDENTIALS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_PROFILE",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_IDENTITY_TOKEN",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** Secrets of the orchestrator itself. The model's process has no use for them. */
const ORCHESTRATOR_SECRET = /^(GITHUB_|GH_|INPUT_|AWS_|ACTIONS_|REVIEW_APP_)/i;

export function claudeCodeEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const kept = Object.entries(env).filter(
    ([k]) => !OTHER_CREDENTIALS.includes(k.toUpperCase()) && !ORCHESTRATOR_SECRET.test(k),
  );
  return {
    ...Object.fromEntries(kept),
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // The tools are few and always needed: list them in the prompt, not behind a search.
    ENABLE_TOOL_SEARCH: "false",
    MAX_MCP_OUTPUT_TOKENS: "200000",
  };
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  args: string[],
  opts: { cwd: string; env: Record<string, string | undefined>; stdin: string },
) => Promise<CommandResult>;

const runWith =
  (command: string): RunCommand =>
  (args, { cwd, env, stdin }) =>
    new Promise((resolve, reject) => {
      // No shell: arguments are passed as they are.
      const child = spawn(command, args, {
        cwd,
        env: env as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: RUN_TIMEOUT_MS,
        windowsHide: true,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.on("error", reject);
      child.on("close", (code) =>
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        }),
      );
      // A process that ends early closes its end; its exit code tells the reason.
      child.stdin.on("error", () => {});
      child.stdin.end(stdin);
    });

const count = v.optional(v.nullable(v.number()));
const resultSchema = v.object({
  type: v.literal("result"),
  subtype: v.optional(v.string()),
  is_error: v.optional(v.boolean(), false),
  result: v.optional(v.nullable(v.string())),
  session_id: v.optional(v.string()),
  num_turns: v.optional(v.number()),
  structured_output: v.optional(v.unknown()),
  usage: v.optional(
    v.object({
      input_tokens: count,
      output_tokens: count,
      cache_read_input_tokens: count,
      cache_creation_input_tokens: count,
    }),
  ),
});
type ClaudeResult = v.InferOutput<typeof resultSchema>;

function parseResult(run: CommandResult): ClaudeResult {
  let json: unknown;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    const said = (run.stderr.trim() || run.stdout.trim()).slice(0, 300);
    throw new LlmError(`Claude Code exited with ${run.code}: ${said}`, "unavailable");
  }
  // Verbose settings make it print every message; the result is among them.
  const last = Array.isArray(json)
    ? json.findLast((m) => (m as { type?: unknown } | null)?.type === "result")
    : json;
  const parsed = v.safeParse(resultSchema, last);
  if (!parsed.success) throw new LlmError("unexpected output of Claude Code", "invalid_output");
  return parsed.output;
}

/**
 * Claude through the Claude Code program on this machine (`claude -p`), signed in with its
 * user's own Claude plan. The program gets none of its own tools, settings, hooks or MCP
 * servers and an empty working directory: the text of a pull request is untrusted, and all
 * the model can do with it is call the review's read-only tools and answer.
 *
 * Precondition: the pull request is the plan owner's own work. The constructor takes the
 * proof, so there is no way to reach the plan without it (ADR 0033).
 */
export class ClaudeCodeClient implements LlmClient {
  readonly id = "claude-code";
  readonly model: string;
  private readonly effort: ClaudeCodeConfig["effort"];
  private readonly env: Record<string, string | undefined>;
  private readonly run: RunCommand;

  constructor(
    private readonly own: OwnWork,
    config: ClaudeCodeConfig,
    env: Record<string, string | undefined>,
    run: RunCommand = runWith(env.CLAUDE_CODE_COMMAND || "claude"),
  ) {
    OwnWork.assertProof(own);
    this.model = config.model;
    this.effort = config.effort;
    this.env = claudeCodeEnv(env);
    this.run = run;
  }

  assertMayWorkOn(work: WorkRef): void {
    OwnWork.assertCovers(this.own, work);
  }

  generateJson<T>(req: JsonRequest<T>): Promise<T> {
    return this.inDirectory((dir) => this.ask(req, dir, []));
  }

  generateJsonWithTools<T>(
    req: JsonRequest<T>,
    tools: readonly LlmTool[],
    handlers: ToolHandlers,
    budget: ToolLoopBudget,
  ): Promise<T> {
    return this.inDirectory(async (dir) => {
      const server = await serveTools(tools, handlers);
      try {
        const config = join(dir, "mcp.json");
        await writeFile(
          config,
          JSON.stringify({
            mcpServers: {
              [SERVER]: {
                type: "http",
                url: server.url,
                headers: { Authorization: server.authorization },
              },
            },
          }),
          { mode: 0o600 },
        );
        const args = [
          "--mcp-config",
          config,
          "--allowedTools",
          tools.map((t) => `mcp__${SERVER}__${t.name}`).join(","),
        ];
        return await this.ask(req, dir, args, budget);
      } finally {
        await server.close();
      }
    });
  }

  private async inDirectory<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "review-orchestrator-"));
    try {
      return await fn(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async ask<T>(
    req: JsonRequest<T>,
    dir: string,
    toolArgs: string[],
    budget?: ToolLoopBudget,
  ): Promise<T> {
    const systemFile = join(dir, "system.txt");
    await writeFile(systemFile, req.system);
    const args = [
      "-p",
      "--output-format",
      "json",
      "--model",
      this.model,
      ...(this.effort ? ["--effort", this.effort] : []),
      "--system-prompt-file",
      systemFile,
      "--json-schema",
      JSON.stringify(outputJsonSchema(req.schema)),
      "--tools",
      "",
      "--strict-mcp-config",
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--permission-mode",
      "dontAsk",
      ...toolArgs,
    ];
    let turnsLeft = budget ? budget.maxTurns : undefined;
    const turns = () =>
      turnsLeft === undefined ? [] : ["--max-turns", String(turnsLeft + TURNS_FOR_ANSWER)];
    // An answer can be sent back only to a session that was kept.
    const keep = budget?.onAnswer !== undefined;

    let answer = await this.once(
      req,
      dir,
      [...args, ...turns(), ...(keep ? [] : ["--no-session-persistence"])],
      req.user,
    );
    while (turnsLeft !== undefined && answer.session_id) {
      turnsLeft -= Math.max(answer.num_turns ?? 1, 1);
      const followUp = turnsLeft > 0 ? budget?.onAnswer?.() : undefined;
      if (followUp === undefined) break;
      answer = await this.once(
        req,
        dir,
        [...args, ...turns(), "--resume", answer.session_id],
        followUp,
      );
    }
    const parsed = v.safeParse(req.schema, answer.structured_output);
    if (!parsed.success) {
      throw new LlmError(
        `model output failed schema validation: ${v.summarize(parsed.issues)}`,
        "invalid_output",
      );
    }
    return parsed.output;
  }

  private async once(
    req: JsonRequest<unknown>,
    dir: string,
    args: string[],
    stdin: string,
  ): Promise<ClaudeResult> {
    let done: CommandResult;
    try {
      done = await this.run(args, { cwd: dir, env: this.env, stdin });
    } catch (e) {
      throw new LlmError(`could not start Claude Code: ${(e as Error).message}`, "config");
    }
    const result = parseResult(done);
    const u = result.usage;
    if (u && req.onUsage) {
      req.onUsage({
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
        calls: Math.max(result.num_turns ?? 1, 1),
      });
    }
    if (result.subtype === "error_max_turns") {
      throw new LlmError("the model did not finish within its turns of tool use", "invalid_output");
    }
    if (result.is_error) {
      const said = (result.result || result.subtype || "no reason given").slice(0, 300);
      throw new LlmError(`Claude Code failed: ${said}`, "unavailable");
    }
    return result;
  }
}
