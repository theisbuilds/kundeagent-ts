import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient } from "../../src/agent.js";
import { crmKeys, defaultSettings, type Settings } from "../../src/config.js";
import { createCrm, type CrmHandler } from "../../src/crm/api.js";
import { CrmClient } from "../../src/crm/client.js";

export const settings: Settings = { ...defaultSettings, model: "claude-opus-5-5" };

export function crm(): { handler: CrmHandler; agent: CrmClient; staff: CrmClient } {
  const handler = createCrm({ keys: crmKeys }); // plans in memory
  return { handler, agent: new CrmClient(handler, crmKeys.agent, 0), staff: new CrmClient(handler, crmKeys.staff, 0) };
}

type Block = { text: string } | { tool: string; input: unknown };

/** Builds a model response. No network, no key. */
export function response(
  blocks: Block[],
  options: { stopReason?: Anthropic.Message["stop_reason"]; inputTokens?: number; outputTokens?: number } = {},
): Anthropic.Message {
  const content = blocks.map((block, index) =>
    "text" in block
      ? { type: "text", text: block.text, citations: null }
      : { type: "tool_use", id: `toolu_${index}_${Math.random().toString(36).slice(2, 8)}`, name: block.tool, input: block.input },
  );
  const usesTool = blocks.some((block) => "tool" in block);
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: settings.model,
    content,
    stop_reason: options.stopReason ?? (usesTool ? "tool_use" : "end_turn"),
    stop_sequence: null,
    usage: {
      input_tokens: options.inputTokens ?? 1000,
      output_tokens: options.outputTokens ?? 100,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  } as unknown as Anthropic.Message;
}

/** A fake model that returns the given responses in order and records what it was sent. */
export function scriptedModel(responses: Array<Anthropic.Message | Error>): ModelClient & { requests: Anthropic.MessageCreateParamsNonStreaming[] } {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  return {
    requests,
    async create(params) {
      // Copy the messages: the agent keeps appending to the same array.
      requests.push({ ...params, messages: [...params.messages] });
      const next = responses[requests.length - 1];
      if (!next) throw new Error(`The script has no response number ${requests.length}`);
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

export const identifyMette = { tool: "identify_customer", input: { customer_number: "100234", postal_code: "8000" } };
