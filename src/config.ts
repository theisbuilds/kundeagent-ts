// Every limit the agent runs under lives here, in code. None of it is in the prompt alone.
export interface Settings {
  model: string;
  effort: "low" | "medium" | "high";
  maxTokensPerReply: number;
  /** Attempted tool calls per conversation, blocked ones included. */
  maxToolCalls: number;
  /** Model cost per conversation at list price, in USD. */
  maxCostUsd: number;
  maxIdentificationAttempts: number;
  paymentPlanMonths: { min: number; max: number };
  /** The fixture data is frozen around this date, so the agent is told this is "today". */
  today: string;
}

export const defaultSettings: Settings = {
  model: process.env["KUNDEAGENT_MODEL"] || "claude-opus-5-5",
  effort: "low",
  maxTokensPerReply: 8000,
  maxToolCalls: 8,
  maxCostUsd: 0.5,
  maxIdentificationAttempts: 3,
  paymentPlanMonths: { min: 2, max: 6 },
  today: "2026-12-01",
};

/** Keys for the mock customer system. Not secrets: the system only exists in this repo. */
export const crmKeys = { agent: "agent-key-demo", staff: "staff-key-demo" };

export const COMPANY = "Klitrose Energi";
