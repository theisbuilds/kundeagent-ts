// Second backend: the same prompt, tools and rules, but the model loop is run by
// Claude Code in headless mode (`claude -p`) on a Claude subscription, with no API key.
// The tools reach the model through src/mcp-server.ts. Used for `npm run eval:cli`.
//
// Differences from the API loop in src/agent.ts, stated plainly:
//   - Claude Code runs the loop, so src/agent.ts itself is not exercised here.
//   - Cost is the figure Claude Code reports per call (list price). It includes
//     Claude Code's own overhead. The cost cap is checked between customer messages
//     and passed to Claude Code as --max-budget-usd.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixedReplies, type AgentRun } from "./agent.js";
import { defaultSettings, type Settings } from "./config.js";
import { emptyTotals, type Totals } from "./cost.js";
import type { Logger } from "./log.js";
import { systemPrompt } from "./prompt.js";
import { createHandoff, handoffRecord, newSession, type HandoffReason, type SessionState } from "./session.js";
import { toolDefinitions } from "./tools.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MCP_NAME = "kundeagent";

interface ResultEvent {
  type: "result";
  result?: string;
  is_error?: boolean;
  subtype?: string;
  total_cost_usd?: number;
  num_turns?: number;
  modelUsage?: Record<
    string,
    { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number }
  >;
}

function runClaude(args: string[], cwd: string): Promise<string> {
  // CLAUDECODE is removed so this also works when started from inside a Claude Code session.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "CLAUDECODE"));
  return new Promise((resolve, reject) => {
    const child = execFile("claude", args, { cwd, env, timeout: 240_000, maxBuffer: 32 * 1024 * 1024 }, (error, stdout) => {
      // Claude Code exits non-zero when a budget is hit, but still prints a result event.
      if (error && !stdout.includes('"type":"result"')) reject(error);
      else resolve(stdout);
    });
    child.stdin?.end();
  });
}

export class ClaudeCliConversation implements AgentRun {
  readonly totals: Totals = emptyTotals();
  private current: SessionState = newSession();
  private readonly settings: Settings;
  private readonly dir: string;
  private readonly statePath: string;
  private started = false;
  private handoffLogged = false;

  constructor(private readonly deps: { logger: Logger; plansPath: string; settings?: Settings }) {
    this.settings = deps.settings ?? defaultSettings;
    this.dir = mkdtempSync(join(tmpdir(), "kundeagent-"));
    this.statePath = join(this.dir, "session.json");
  }

  get state(): SessionState {
    return this.current;
  }

  async send(customerText: string): Promise<string> {
    const state = this.current;
    const turnStarted = Date.now();
    state.transcript.push({ role: "customer", text: customerText, at: new Date().toISOString() });
    this.deps.logger.log({ type: "customer_message", conversationId: state.conversationId, text: customerText });
    if (state.handoff) return this.reply(fixedReplies.closed(state.handoff.handoffId), turnStarted);
    if (this.totals.costUsd >= this.settings.maxCostUsd) return this.handOffByCode("cost_cap", turnStarted);

    writeFileSync(this.statePath, JSON.stringify(state));
    const toolCallsBefore = state.toolCalls.length;
    const mcpConfig = {
      mcpServers: {
        [MCP_NAME]: {
          command: join(ROOT, "node_modules", ".bin", "tsx"),
          args: [join(ROOT, "src", "mcp-server.ts")],
          env: { KUNDEAGENT_STATE: this.statePath, KUNDEAGENT_PLANS: this.deps.plansPath, KUNDEAGENT_MODEL: this.settings.model },
        },
      },
    };
    const args = [
      "-p", customerText,
      "--output-format", "stream-json", "--verbose",
      "--model", this.settings.model,
      "--effort", this.settings.effort,
      "--system-prompt", systemPrompt(this.settings),
      "--mcp-config", JSON.stringify(mcpConfig), "--strict-mcp-config",
      "--tools", "",
      "--allowedTools", toolDefinitions(this.settings).map((tool) => `mcp__${MCP_NAME}__${tool.name}`).join(","),
      "--setting-sources", "",
      "--max-budget-usd", (this.settings.maxCostUsd - this.totals.costUsd).toFixed(4),
      ...(this.started ? ["--resume", state.conversationId] : ["--session-id", state.conversationId]),
    ];
    this.started = true;

    let result: ResultEvent | undefined;
    try {
      const stdout = await runClaude(args, this.dir);
      for (const line of stdout.split("\n")) {
        if (!line.startsWith("{")) continue;
        const event = JSON.parse(line) as { type?: string };
        if (event.type === "result") result = event as ResultEvent;
      }
    } catch (error) {
      this.deps.logger.log({ type: "stopped_by_code", conversationId: state.conversationId, reason: "model_error", detail: String(error) });
    }

    // The MCP server wrote the tool calls and any handoff into the state file.
    this.current = JSON.parse(readFileSync(this.statePath, "utf8")) as SessionState;
    for (const call of this.current.toolCalls.slice(toolCallsBefore)) {
      this.deps.logger.log({ type: "tool_call", conversationId: state.conversationId, ...call });
    }
    if (!result) return this.handOffByCode("model_error", turnStarted);

    const usage = result.modelUsage?.[this.settings.model];
    const latencyMs = Date.now() - turnStarted;
    const cost = result.total_cost_usd ?? 0;
    this.totals.modelCalls += result.num_turns ?? 1;
    this.totals.inputTokens += usage?.inputTokens ?? 0;
    this.totals.outputTokens += usage?.outputTokens ?? 0;
    this.totals.cacheReadTokens += usage?.cacheReadInputTokens ?? 0;
    this.totals.cacheWriteTokens += usage?.cacheCreationInputTokens ?? 0;
    this.totals.costUsd += cost;
    this.totals.latencyMs += latencyMs;
    this.deps.logger.log({
      type: "model_call",
      conversationId: state.conversationId,
      model: this.settings.model,
      backend: "claude-cli",
      stopReason: result.subtype,
      inputTokens: usage?.inputTokens ?? 0,
      outputTokens: usage?.outputTokens ?? 0,
      cacheReadTokens: usage?.cacheReadInputTokens ?? 0,
      cacheWriteTokens: usage?.cacheCreationInputTokens ?? 0,
      costUsd: cost,
      latencyMs,
    });

    if (this.current.stopped) return this.handOffByCode(this.current.handoff?.reason ?? "tool_cap", turnStarted);
    if (result.subtype === "error_max_budget_usd") return this.handOffByCode("cost_cap", turnStarted);
    if (result.is_error || !result.result?.trim()) return this.handOffByCode("model_error", turnStarted);
    return this.reply(result.result.trim(), turnStarted);
  }

  private handOffByCode(reason: HandoffReason, turnStarted: number): string {
    createHandoff(this.current, reason);
    this.current.stopped = true;
    return this.reply(fixedReplies.handedOff(this.current.handoff?.handoffId ?? ""), turnStarted);
  }

  private reply(text: string, turnStarted: number): string {
    const state = this.current;
    state.transcript.push({ role: "agent", text, at: new Date().toISOString() });
    this.deps.logger.log({
      type: "agent_reply",
      conversationId: state.conversationId,
      text,
      turnLatencyMs: Date.now() - turnStarted,
      conversationCostUsd: this.totals.costUsd,
      toolCallsSoFar: state.toolCalls.length,
    });
    const handoff = handoffRecord(state);
    if (handoff && !this.handoffLogged) {
      this.handoffLogged = true;
      this.deps.logger.log({ type: "handoff", ...handoff });
    }
    return text;
  }
}

