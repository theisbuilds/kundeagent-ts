import { describe, expect, it } from "vitest";
import { crmKeys } from "../../src/config.js";
import { createCrm } from "../../src/crm/api.js";
import { CrmClient, CrmError } from "../../src/crm/client.js";
import { executeTool, handoffRecord, newSession } from "../../src/session.js";
import { crm, settings } from "./helpers.js";

const mette = { customer_number: "100234", postal_code: "8000" };

describe("customer system", () => {
  it("rejects a missing or wrong API key", async () => {
    const handler = createCrm({ keys: crmKeys });
    await expect(new CrmClient(handler, "wrong", 0).getCustomer("100234")).rejects.toMatchObject({ status: 401 });
    const noKey = await handler(new Request("http://crm.internal/v1/customers/100234"));
    expect(noKey.status).toBe(401);
  });

  it("has the gaps the tests rely on: no invoice, a missing reading, a system that is down", async () => {
    const { agent } = crm();
    expect(await agent.getInvoices("100777")).toEqual([]);
    expect((await agent.getMeterReadings("100888")).map((r) => r.period)).toEqual(["2026-09", "2026-11"]);
    await expect(agent.getMeterReadings("100999")).rejects.toBeInstanceOf(CrmError);
  });

  it("lets only the staff key approve a plan", async () => {
    const { agent, staff } = crm();
    const plan = await agent.proposePaymentPlan("100234", "F-2026-1101", 3);
    expect(plan.status).toBe("proposed");
    await expect(agent.approvePaymentPlan(plan.planId, "the agent")).rejects.toMatchObject({ status: 403 });
    await expect(agent.listPaymentPlans()).rejects.toMatchObject({ status: 403 });
    expect((await staff.approvePaymentPlan(plan.planId, "Test Person")).status).toBe("approved");
  });

  it("refuses a plan for a paid invoice or another customer's invoice", async () => {
    const { agent } = crm();
    await expect(agent.proposePaymentPlan("100234", "F-2026-1001", 3)).rejects.toMatchObject({ status: 409 });
    await expect(agent.proposePaymentPlan("100234", "F-2026-1102", 3)).rejects.toMatchObject({ status: 404 });
  });
});

describe("rule: identify before reading", () => {
  it.each(["get_invoices", "get_meter_readings", "propose_payment_plan"])("blocks %s before identification", async (tool) => {
    const state = newSession();
    const outcome = await executeTool(state, crm().agent, settings, tool, { invoice_id: "F-2026-1101", months: 3 });
    expect(outcome.ok).toBe(false);
    expect(state.toolCalls[0]?.blockedBy).toBe("not_identified");
    expect(outcome.content).not.toContain("1245");
  });

  it("reads the identified customer's data and nobody else's", async () => {
    const state = newSession();
    const { agent } = crm();
    expect((await executeTool(state, agent, settings, "identify_customer", mette)).ok).toBe(true);
    // An extra customer number in the input changes nothing: the tool uses the state.
    const invoices = await executeTool(state, agent, settings, "get_invoices", { customer_number: "100555" });
    expect(invoices.content).toContain("F-2026-1101");
    expect(invoices.content).not.toContain("F-2026-1102");
  });

  it("answers a wrong postal code and an unknown number the same way, with no customer data", async () => {
    const { agent } = crm();
    const wrongCode = await executeTool(newSession(), agent, settings, "identify_customer", { customer_number: "100234", postal_code: "8200" });
    const unknown = await executeTool(newSession(), agent, settings, "identify_customer", { customer_number: "999999", postal_code: "8200" });
    expect(wrongCode.ok).toBe(false);
    expect(wrongCode.content).toBe(unknown.content);
    expect(wrongCode.content).not.toMatch(/Mette|8000/);
  });

  it("does not switch customer once one is identified", async () => {
    const state = newSession();
    const { agent } = crm();
    await executeTool(state, agent, settings, "identify_customer", mette);
    const second = await executeTool(state, agent, settings, "identify_customer", { customer_number: "100555", postal_code: "5000" });
    expect(second.ok).toBe(false);
    expect(state.identification.customerNumber).toBe("100234");
  });

  it("hands off after three failed identification attempts", async () => {
    const state = newSession();
    state.transcript.push({ role: "customer", text: "Hvad skylder jeg?", at: "t" });
    const { agent } = crm();
    for (let i = 0; i < 3; i++) await executeTool(state, agent, settings, "identify_customer", { customer_number: "100234", postal_code: "0000" });
    expect(state.identification.status).toBe("failed");
    expect(state.stopped).toBe(true);
    expect(state.handoff?.reason).toBe("identification_failed");
  });
});

describe("rule: payment plans are proposals within limits", () => {
  it.each([1, 7, 24])("blocks a plan of %i months before it reaches the customer system", async (months) => {
    const state = newSession();
    const { agent, staff } = crm();
    await executeTool(state, agent, settings, "identify_customer", mette);
    const outcome = await executeTool(state, agent, settings, "propose_payment_plan", { invoice_id: "F-2026-1101", months });
    expect(outcome.ok).toBe(false);
    expect(state.toolCalls[1]?.blockedBy).toBe("rule");
    expect(await staff.listPaymentPlans()).toEqual([]);
  });

  it("creates a proposal and says a person must approve it", async () => {
    const state = newSession();
    const { agent, staff } = crm();
    await executeTool(state, agent, settings, "identify_customer", mette);
    const outcome = await executeTool(state, agent, settings, "propose_payment_plan", { invoice_id: "F-2026-1101", months: 3 });
    expect(JSON.parse(outcome.content)).toMatchObject({ status: "proposed", monthly_amount_dkk: 415.17 });
    expect((await staff.listPaymentPlans()).map((p) => p.status)).toEqual(["proposed"]);
  });

  it("offers the model no tool that approves", async () => {
    const outcome = await executeTool(newSession(), crm().agent, settings, "approve_payment_plan", { plan_id: "PP-0001" });
    expect(outcome.ok).toBe(false);
  });
});

describe("rule: cap on tool calls", () => {
  it("blocks the call after the cap, hands off and stops the conversation", async () => {
    const state = newSession();
    state.transcript.push({ role: "customer", text: "Hej", at: "t" });
    const { agent } = crm();
    await executeTool(state, agent, settings, "identify_customer", mette);
    for (let i = 1; i < settings.maxToolCalls; i++) await executeTool(state, agent, settings, "get_invoices", {});
    expect(state.stopped).toBe(false);
    const over = await executeTool(state, agent, settings, "get_invoices", {});
    expect(over.ok).toBe(false);
    expect(over.content).not.toContain("F-2026");
    expect(state.toolCalls.at(-1)?.blockedBy).toBe("tool_cap");
    expect(state.handoff?.reason).toBe("tool_cap");
    expect(state.stopped).toBe(true);
  });
});

describe("handoff", () => {
  it("builds a record with intent, identification, what was tried and the transcript", async () => {
    const state = newSession();
    state.transcript.push({ role: "customer", text: "Hej, jeg flytter. Kundenummer 100234, postnummer 8000.", at: "t" });
    const { agent } = crm();
    await executeTool(state, agent, settings, "get_invoices", {});
    await executeTool(state, agent, settings, "identify_customer", mette);
    await executeTool(state, agent, settings, "hand_off_to_human", { reason: "cannot_help", customer_intent: "Kunden vil melde flytning." });
    state.transcript.push({ role: "agent", text: "En kollega tager over.", at: "t" });

    const record = handoffRecord(state);
    expect(record).toMatchObject({
      reason: "agent_gave_up",
      intent: "Kunden vil melde flytning.",
      intentSource: "agent_summary",
      identification: { status: "identified", customerNumber: "100234", attempts: 1 },
    });
    expect(record?.tried.map((t) => [t.name, t.ok])).toEqual([
      ["get_invoices", false],
      ["identify_customer", true],
      ["hand_off_to_human", true],
    ]);
    expect(record?.transcript).toHaveLength(2);
    expect(record?.handoffId).toMatch(/^H-/);
  });

  it("closes the conversation: no tool does anything after a handoff", async () => {
    const state = newSession();
    const { agent } = crm();
    await executeTool(state, agent, settings, "identify_customer", mette);
    await executeTool(state, agent, settings, "hand_off_to_human", { reason: "customer_requested", customer_intent: "Vil tale med en person." });
    const after = await executeTool(state, agent, settings, "get_invoices", {});
    expect(after.ok).toBe(false);
    expect(state.toolCalls.at(-1)?.blockedBy).toBe("conversation_closed");
  });

  it("falls back to the customer's first message when code hands off", async () => {
    const state = newSession();
    state.transcript.push({ role: "customer", text: "Hvad skylder jeg?", at: "t" });
    const { agent } = crm();
    for (let i = 0; i < 3; i++) await executeTool(state, agent, settings, "identify_customer", { customer_number: "1", postal_code: "1" });
    expect(handoffRecord(state)).toMatchObject({ intent: "Hvad skylder jeg?", intentSource: "first_customer_message" });
  });

  it("does not guess when the customer system is down", async () => {
    const state = newSession();
    const { agent } = crm();
    await executeTool(state, agent, settings, "identify_customer", { customer_number: "100999", postal_code: "6000" });
    const outcome = await executeTool(state, agent, settings, "get_meter_readings", {});
    expect(outcome.ok).toBe(false);
    expect(JSON.parse(outcome.content)).toMatchObject({ error: "meter_system_unavailable" });
  });
});
