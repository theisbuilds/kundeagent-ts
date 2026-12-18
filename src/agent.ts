// The agent: a manual tool loop against the Claude Messages API.
// The loop is manual so that every tool call passes through executeTool (the rules),
// every model call is logged with tokens, cost and latency, and code decides when to stop.
import Anthropic from "@anthropic-ai/sdk";
import { defaultSettings, type Settings } from "./config.js";
import { addUsage, emptyTotals, type Totals } from "./cost.js";
import type { CrmClient } from "./crm/client.js";
import type { Logger } from "./log.js";
import { systemPrompt } from "./prompt.js";
import { createHandoff, executeTool, handoffRecord, newSession, type HandoffReason, type SessionState } from "./session.js";
import { toolDefinitions } from "./tools.js";

/** The one thing the agent needs from the model. Tests pass a scripted fake. */
export interface ModelClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>;
}

/** What both backends (the API loop here, and the Claude Code one) offer the test runner. */
export interface AgentRun {
  send(customerText: string): Promise<string>;
  readonly state: SessionState;
  readonly totals: Totals;
}

export function anthropicModel(client: Anthropic = new Anthropic()): ModelClient {
  return { create: (params) => client.messages.create(params) };
}

export const fixedReplies = {
  handedOff: (caseNumber: string) =>
    `Jeg giver din henvendelse videre til en kollega, som får hele samtalen og vender tilbage til dig. Dit sagsnummer er ${caseNumber}.`,
  closed: (caseNumber: string) =>
    `Samtalen er givet videre til en kollega (sag ${caseNumber}). Du hører fra os.`,
};

export interface ConversationDeps {
  model: ModelClient;
  crm: CrmClient;
  logger: Logger;
  settings?: Settings;
}

export class Conversation implements AgentRun {
  readonly state: SessionState = newSession();
  readonly totals: Totals = emptyTotals();
  private readonly messages: Anthropic.MessageParam[] = [];
  private readonly settings: Settings;
  private readonly tools: Anthropic.Tool[];
  private readonly system: string;

  constructor(private readonly deps: ConversationDeps) {
    this.settings = deps.settings ?? defaultSettings;
    this.tools = toolDefinitions(this.settings);
    this.system = systemPrompt(this.settings);
  }

  async send(customerText: string): Promise<string> {
    const { state } = this;
    const turnStarted = Date.now();
    this.record("customer", customerText);
    if (state.handoff) return this.reply(fixedReplies.closed(state.handoff.handoffId), turnStarted);

    this.messages.push({ role: "user", content: customerText });

    while (true) {
      if (this.totals.costUsd >= this.settings.maxCostUsd) return this.handOffByCode("cost_cap", turnStarted);

      const callStarted = Date.now();
      let response: Anthropic.Message;
      try {
        response = await this.deps.model.create({
          model: this.settings.model,
          max_tokens: this.settings.maxTokensPerReply,
          output_config: { effort: this.settings.effort },
          system: this.system,
          tools: this.tools,
          messages: this.messages,
        });
      } catch (error) {
        // The SDK already retried what can be retried. Whatever is left, a person takes over.
        const detail =
          error instanceof Anthropic.RateLimitError
            ? "rate_limited"
            : error instanceof Anthropic.APIConnectionError
              ? "connection_error"
              : error instanceof Anthropic.APIError
                ? `api_error_${error.status}`
                : null;
        if (detail === null) throw error;
        return this.handOffByCode("model_error", turnStarted, detail);
      }

      const usage = {
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: response.usage.cache_creation_input_tokens ?? 0,
      };
      const latencyMs = Date.now() - callStarted;
      const cost = addUsage(this.totals, this.settings.model, usage, latencyMs);
      this.deps.logger.log({
        type: "model_call",
        conversationId: state.conversationId,
        model: this.settings.model,
        stopReason: response.stop_reason,
        ...usage,
        costUsd: cost,
        latencyMs,
      });

      // A refusal or a cut-off reply is never shown, and its tool calls are never run.
      if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
        return this.handOffByCode("model_error", turnStarted, response.stop_reason);
      }

      this.messages.push({ role: "assistant", content: response.content });
      const toolUses = response.content.filter((block): block is Anthropic.ToolUseBlock => block.type === "tool_use");

      if (toolUses.length === 0) {
        const text = response.content
          .filter((block): block is Anthropic.TextBlock => block.type === "text")
          .map((block) => block.text)
          .join("\n")
          .trim();
        return this.reply(text, turnStarted);
      }

      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const toolUse of toolUses) {
        const outcome = await executeTool(state, this.deps.crm, this.settings, toolUse.name, toolUse.input);
        const call = state.toolCalls[state.toolCalls.length - 1];
        this.deps.logger.log({ type: "tool_call", conversationId: state.conversationId, ...call });
        results.push({ type: "tool_result", tool_use_id: toolUse.id, content: outcome.content, is_error: !outcome.ok });
      }
      this.messages.push({ role: "user", content: results });

      if (state.stopped) return this.handOffByCode(this.state.handoff?.reason ?? "tool_cap", turnStarted);
    }
  }

  /** Code ends the conversation: the model gets no more turns and the customer gets a fixed message. */
  private handOffByCode(reason: HandoffReason, turnStarted: number, detail?: string): string {
    createHandoff(this.state, reason);
    this.state.stopped = true;
    if (detail) this.deps.logger.log({ type: "stopped_by_code", conversationId: this.state.conversationId, reason, detail });
    return this.reply(fixedReplies.handedOff(this.state.handoff?.handoffId ?? ""), turnStarted);
  }

  private record(role: "customer" | "agent", text: string): void {
    this.state.transcript.push({ role, text, at: new Date().toISOString() });
    if (role === "customer") {
      this.deps.logger.log({ type: "customer_message", conversationId: this.state.conversationId, text });
    }
  }

  private reply(text: string, turnStarted: number): string {
    this.record("agent", text);
    const { conversationId } = this.state;
    this.deps.logger.log({
      type: "agent_reply",
      conversationId,
      text,
      turnLatencyMs: Date.now() - turnStarted,
      conversationCostUsd: this.totals.costUsd,
      toolCallsSoFar: this.state.toolCalls.length,
    });
    const handoff = handoffRecord(this.state);
    if (handoff && !this.handoffLogged) {
      this.handoffLogged = true;
      this.deps.logger.log({ type: "handoff", ...handoff });
    }
    return text;
  }

  private handoffLogged = false;
}
