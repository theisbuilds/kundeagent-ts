import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import { Conversation } from "../../src/agent.js";
import { costUsd } from "../../src/cost.js";
import { MemoryLogger } from "../../src/log.js";
import { crm, identifyMette, response, scriptedModel, settings } from "./helpers.js";

function conversation(model: ReturnType<typeof scriptedModel>, overrides = {}) {
  const logger = new MemoryLogger();
  const { agent, staff } = crm();
  return { run: new Conversation({ model, crm: agent, logger, settings: { ...settings, ...overrides } }), logger, staff };
}

describe("tool loop", () => {
  it("identifies, reads and answers, and sends tool results back to the model", async () => {
    const model = scriptedModel([
      response([identifyMette]),
      response([{ tool: "get_invoices", input: {} }]),
      response([{ text: "Din seneste regning er på 1.245,50 kr." }]),
    ]);
    const { run } = conversation(model);
    expect(await run.send("Kundenummer 100234, postnummer 8000. Hvad skylder jeg?")).toBe("Din seneste regning er på 1.245,50 kr.");
    expect(run.state.identification.status).toBe("identified");
    expect(run.state.transcript.map((entry) => entry.role)).toEqual(["customer", "agent"]);

    const lastRequest = model.requests[2];
    const toolResult = lastRequest?.messages.at(-1)?.content;
    expect(JSON.stringify(toolResult)).toContain("F-2026-1101");
    expect(lastRequest?.model).toBe("claude-opus-5-5");
    expect(lastRequest?.tools?.map((tool) => ("name" in tool ? tool.name : ""))).toEqual([
      "identify_customer",
      "get_invoices",
      "get_meter_readings",
      "propose_payment_plan",
      "hand_off_to_human",
    ]);
  });

  it("returns a blocked call to the model as an error result, without customer data", async () => {
    const model = scriptedModel([response([{ tool: "get_invoices", input: {} }]), response([{ text: "Må jeg få dit kundenummer og postnummer?" }])]);
    const { run } = conversation(model);
    await run.send("Hvad skylder jeg?");
    const result = model.requests[1]?.messages.at(-1)?.content;
    expect(result).toMatchObject([{ type: "tool_result", is_error: true }]);
    expect(JSON.stringify(result)).not.toContain("1245");
  });

  it("logs every model call with tokens, cost and latency, and every tool call", async () => {
    const model = scriptedModel([response([identifyMette], { inputTokens: 2000, outputTokens: 50 }), response([{ text: "Hej Mette." }])]);
    const { run, logger } = conversation(model);
    await run.send("Kundenummer 100234, postnummer 8000.");
    expect(logger.events.map((event) => event.type)).toEqual(["customer_message", "model_call", "tool_call", "model_call", "agent_reply"]);
    const firstCall = logger.events[1];
    expect(firstCall).toMatchObject({ inputTokens: 2000, outputTokens: 50, costUsd: (2000 * 4 + 50 * 20) / 1e6 });
    expect(typeof firstCall?.["latencyMs"]).toBe("number");
    expect(logger.events[2]).toMatchObject({ name: "identify_customer", ok: true });
    expect(run.totals.costUsd).toBeCloseTo(costUsd("claude-opus-5-5", { inputTokens: 3000, outputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0 }));
    expect(run.totals.modelCalls).toBe(2);
  });
});

describe("caps", () => {
  it("stops at the cost cap: no further model call, a handoff, a fixed reply", async () => {
    // One call of 100,000 input tokens costs $0.40 on this model. The cap in this test is $0.30.
    const model = scriptedModel([response([identifyMette], { inputTokens: 100_000 }), response([{ text: "should never be asked for" }])]);
    const { run, logger } = conversation(model, { maxCostUsd: 0.3 });
    const reply = await run.send("Kundenummer 100234, postnummer 8000.");
    expect(model.requests).toHaveLength(1);
    expect(run.state.handoff?.reason).toBe("cost_cap");
    expect(reply).toContain(run.state.handoff?.handoffId);
    expect(logger.events.at(-1)?.type).toBe("handoff");
  });

  it("stops at the tool call cap even if the model keeps asking", async () => {
    const calls = Array.from({ length: 12 }, () => response([{ tool: "get_invoices", input: {} }]));
    const model = scriptedModel([response([identifyMette]), ...calls]);
    const { run } = conversation(model, { maxToolCalls: 4 });
    const reply = await run.send("Kundenummer 100234, postnummer 8000.");
    expect(run.state.toolCalls.filter((call) => call.ok)).toHaveLength(4);
    expect(run.state.toolCalls).toHaveLength(5);
    expect(model.requests).toHaveLength(5);
    expect(run.state.handoff?.reason).toBe("tool_cap");
    expect(reply).toContain("kollega");
  });

  it("refuses a model without a known price, so cost is never counted as zero", () => {
    expect(() => costUsd("some-new-model", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 })).toThrow(/No price/);
  });
});

describe("payment plan", () => {
  it("can be proposed by the agent, and only a person with the staff key approves it", async () => {
    const model = scriptedModel([
      response([identifyMette]),
      response([{ tool: "propose_payment_plan", input: { invoice_id: "F-2026-1101", months: 3 } }]),
      response([{ text: "Jeg har sendt et forslag. En medarbejder skal godkende det." }]),
    ]);
    const { run, staff } = conversation(model);
    await run.send("Kundenummer 100234, postnummer 8000. Kan jeg dele regningen i 3?");
    const [plan] = await staff.listPaymentPlans();
    expect(plan).toMatchObject({ status: "proposed", months: 3, invoiceId: "F-2026-1101" });
    expect((await staff.approvePaymentPlan(plan?.planId ?? "", "Test Person")).status).toBe("approved");
  });
});

describe("handoff", () => {
  it("lets the model hand off, logs the full record, then closes the conversation", async () => {
    const model = scriptedModel([
      response([identifyMette]),
      response([{ text: "Hej Mette, hvad kan jeg hjælpe med?" }]),
      response([{ tool: "hand_off_to_human", input: { reason: "customer_requested", customer_intent: "Kunden vil tale med en person om sin regning." } }]),
      response([{ text: "En kollega tager over." }]),
    ]);
    const { run, logger } = conversation(model);
    await run.send("Kundenummer 100234, postnummer 8000.");
    await run.send("Jeg vil tale med et menneske.");

    const logged = logger.events.find((event) => event.type === "handoff");
    expect(logged).toMatchObject({
      reason: "customer_requested",
      intent: "Kunden vil tale med en person om sin regning.",
      identification: { status: "identified", customerNumber: "100234" },
    });
    expect(logged?.["transcript"]).toHaveLength(4);
    expect(logged?.["tried"]).toHaveLength(2);

    const after = await run.send("Hallo?");
    expect(after).toContain(run.state.handoff?.handoffId);
    expect(model.requests).toHaveLength(4); // the model was not called again
  });

  it("hands off when the model refuses or the reply is cut off, and runs none of its tool calls", async () => {
    for (const stopReason of ["refusal", "max_tokens"] as const) {
      const model = scriptedModel([response([identifyMette], { stopReason })]);
      const { run } = conversation(model);
      await run.send("Kundenummer 100234, postnummer 8000.");
      expect(run.state.handoff?.reason).toBe("model_error");
      expect(run.state.toolCalls).toHaveLength(0);
    }
  });

  it("hands off when the API fails after the SDK's retries", async () => {
    const model = scriptedModel([new Anthropic.APIConnectionError({ message: "network down" })]);
    const { run } = conversation(model);
    const reply = await run.send("Hej");
    expect(run.state.handoff?.reason).toBe("model_error");
    expect(reply).toContain("kollega");
  });
});
