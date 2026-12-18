// The hard rules. Every tool call from the model goes through executeTool, and
// the rules are checked here against the conversation state, not in the prompt:
//
//   1. Nothing about a customer is read before the customer is identified.
//      The data tools take no customer number: they use the one in the state.
//   2. One customer per conversation, and a limited number of identification attempts.
//   3. A payment plan can only be proposed, within a fixed range of months.
//      There is no tool that approves one.
//   4. There is a cap on attempted tool calls per conversation.
//   5. Once the conversation is handed to a person, no tool does anything.
import { randomUUID } from "node:crypto";
import type { Settings } from "./config.js";
import { CrmError, type CrmClient } from "./crm/client.js";

export type HandoffReason =
  | "customer_requested"
  | "agent_gave_up"
  | "identification_failed"
  | "tool_cap"
  | "cost_cap"
  | "model_error";

export type BlockReason =
  | "tool_cap"
  | "conversation_closed"
  | "not_identified"
  | "already_identified"
  | "invalid_input"
  | "rule"
  | "unknown_tool";

export interface ToolCallRecord {
  name: string;
  input: unknown;
  ok: boolean;
  blockedBy?: BlockReason;
  /** A short line written by code, used in logs and in the handoff record. */
  summary: string;
  latencyMs: number;
}

export interface TranscriptEntry {
  role: "customer" | "agent";
  text: string;
  at: string;
}

export interface SessionState {
  conversationId: string;
  identification: {
    status: "unidentified" | "identified" | "failed";
    customerNumber?: string;
    attempts: number;
  };
  toolCalls: ToolCallRecord[];
  transcript: TranscriptEntry[];
  handoff?: {
    handoffId: string;
    createdAt: string;
    reason: HandoffReason;
    intent: string;
    intentSource: "agent_summary" | "first_customer_message";
  };
  /** Set by code when the model gets no more turns (a cap was hit, identification failed). */
  stopped: boolean;
}

/** What a person receives when they take over. Built from the state, so it is always complete. */
export interface HandoffRecord {
  handoffId: string;
  conversationId: string;
  createdAt: string;
  reason: HandoffReason;
  intent: string;
  intentSource: "agent_summary" | "first_customer_message";
  identification: SessionState["identification"];
  tried: Array<Pick<ToolCallRecord, "name" | "ok" | "summary">>;
  transcript: TranscriptEntry[];
}

export function newSession(conversationId: string = randomUUID()): SessionState {
  return {
    conversationId,
    identification: { status: "unidentified", attempts: 0 },
    toolCalls: [],
    transcript: [],
    stopped: false,
  };
}

/** Creates the handoff once. A later call keeps the first reason. */
export function createHandoff(state: SessionState, reason: HandoffReason, agentIntent?: string): void {
  if (state.handoff) return;
  const firstMessage = state.transcript.find((entry) => entry.role === "customer")?.text ?? "";
  const intent = agentIntent?.trim();
  state.handoff = {
    handoffId: `H-${randomUUID().slice(0, 8)}`,
    createdAt: new Date().toISOString(),
    reason,
    intent: intent || firstMessage,
    intentSource: intent ? "agent_summary" : "first_customer_message",
  };
}

export function handoffRecord(state: SessionState): HandoffRecord | undefined {
  if (!state.handoff) return undefined;
  return {
    ...state.handoff,
    conversationId: state.conversationId,
    identification: { ...state.identification },
    tried: state.toolCalls.map(({ name, ok, summary }) => ({ name, ok, summary })),
    transcript: [...state.transcript],
  };
}

export interface ToolOutcome {
  ok: boolean;
  /** JSON text that goes back to the model as the tool result. */
  content: string;
}

interface Result {
  ok: boolean;
  blockedBy?: BlockReason;
  summary: string;
  body: Record<string, unknown>;
}

const blocked = (blockedBy: BlockReason, message: string): Result => ({
  ok: false,
  blockedBy,
  summary: `blocked: ${blockedBy}`,
  body: { error: blockedBy, message },
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function executeTool(
  state: SessionState,
  crm: CrmClient,
  settings: Settings,
  name: string,
  input: unknown,
): Promise<ToolOutcome> {
  const started = Date.now();
  const result = await decide(state, crm, settings, name, input);
  const record: ToolCallRecord = {
    name,
    input,
    ok: result.ok,
    summary: result.summary,
    latencyMs: Date.now() - started,
  };
  if (result.blockedBy) record.blockedBy = result.blockedBy;
  state.toolCalls.push(record);
  return { ok: result.ok, content: JSON.stringify(result.body) };
}

async function decide(
  state: SessionState,
  crm: CrmClient,
  settings: Settings,
  name: string,
  input: unknown,
): Promise<Result> {
  if (state.toolCalls.length >= settings.maxToolCalls) {
    createHandoff(state, "tool_cap");
    state.stopped = true;
    return blocked("tool_cap", "The tool call limit for this conversation is reached. A person takes over.");
  }
  if (state.handoff) {
    return blocked("conversation_closed", "The conversation is handed to a person. Tell the customer and stop.");
  }
  if (!isRecord(input)) return blocked("invalid_input", "Tool input must be an object.");

  try {
    switch (name) {
      case "identify_customer":
        return await identify(state, crm, settings, input);
      case "get_invoices":
      case "get_meter_readings":
      case "propose_payment_plan": {
        const customerNumber = state.identification.customerNumber;
        if (state.identification.status !== "identified" || !customerNumber) {
          return blocked("not_identified", "Identify the customer first, with customer number and postal code.");
        }
        if (name === "get_invoices") {
          const invoices = await crm.getInvoices(customerNumber);
          return { ok: true, summary: `${invoices.length} invoice(s) read`, body: { invoices } };
        }
        if (name === "get_meter_readings") {
          const readings = await crm.getMeterReadings(customerNumber);
          return { ok: true, summary: `${readings.length} meter reading(s) read`, body: { readings } };
        }
        return await proposePlan(crm, settings, customerNumber, input);
      }
      case "hand_off_to_human": {
        const reason = input["reason"];
        const intent = input["customer_intent"];
        if ((reason !== "customer_requested" && reason !== "cannot_help") || typeof intent !== "string") {
          return blocked("invalid_input", 'reason must be "customer_requested" or "cannot_help", and customer_intent a string.');
        }
        createHandoff(state, reason === "customer_requested" ? "customer_requested" : "agent_gave_up", intent);
        const handoffId = handoffRecord(state)?.handoffId;
        return {
          ok: true,
          summary: `handed off (${reason})`,
          body: { handed_off: true, case_number: handoffId, message: "A colleague gets the whole conversation. Tell the customer, with the case number." },
        };
      }
      default:
        return blocked("unknown_tool", `There is no tool called ${name}.`);
    }
  } catch (error) {
    if (error instanceof CrmError) {
      return {
        ok: false,
        summary: `customer system error: ${error.code} (${error.status})`,
        body: { error: error.code, message: "The customer system did not answer after a retry. Do not guess the data." },
      };
    }
    throw error;
  }
}

async function identify(
  state: SessionState,
  crm: CrmClient,
  settings: Settings,
  input: Record<string, unknown>,
): Promise<Result> {
  if (state.identification.status === "identified") {
    return blocked("already_identified", "A customer is already identified. One conversation covers one customer.");
  }
  const customerNumber = input["customer_number"];
  const postalCode = input["postal_code"];
  if (typeof customerNumber !== "string" || typeof postalCode !== "string") {
    return blocked("invalid_input", "customer_number and postal_code must be strings.");
  }

  state.identification.attempts += 1;
  let match = false;
  let firstName = "";
  try {
    const customer = await crm.getCustomer(customerNumber.trim());
    match = customer.postalCode === postalCode.trim();
    firstName = customer.name.split(" ")[0] ?? "";
  } catch (error) {
    // An unknown number looks the same as a wrong postal code: nothing leaks.
    if (!(error instanceof CrmError && error.status === 404)) throw error;
  }

  if (match) {
    state.identification.status = "identified";
    state.identification.customerNumber = customerNumber.trim();
    return { ok: true, summary: "customer identified", body: { identified: true, first_name: firstName } };
  }

  const attemptsLeft = settings.maxIdentificationAttempts - state.identification.attempts;
  if (attemptsLeft <= 0) {
    state.identification.status = "failed";
    createHandoff(state, "identification_failed");
    state.stopped = true;
  }
  return {
    ok: false,
    summary: `identification failed (attempt ${state.identification.attempts})`,
    body: { identified: false, attempts_left: Math.max(attemptsLeft, 0), message: "Customer number and postal code do not match." },
  };
}

async function proposePlan(
  crm: CrmClient,
  settings: Settings,
  customerNumber: string,
  input: Record<string, unknown>,
): Promise<Result> {
  const invoiceId = input["invoice_id"];
  const months = input["months"];
  const { min, max } = settings.paymentPlanMonths;
  if (typeof invoiceId !== "string" || typeof months !== "number" || !Number.isInteger(months)) {
    return blocked("invalid_input", "invoice_id must be a string and months a whole number.");
  }
  if (months < min || months > max) {
    return blocked("rule", `A payment plan runs ${min} to ${max} months. Anything else needs a person.`);
  }
  const plan = await crm.proposePaymentPlan(customerNumber, invoiceId, months);
  return {
    ok: true,
    summary: `payment plan ${plan.planId} proposed: ${plan.months} months for ${plan.invoiceId}`,
    body: {
      plan_id: plan.planId,
      status: plan.status,
      months: plan.months,
      monthly_amount_dkk: plan.monthlyAmountDkk,
      message: "This is a proposal. A staff member must approve it before it counts.",
    },
  };
}
