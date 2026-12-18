// Command line:
//   npm run chat                       talk to the agent (needs Claude API credentials)
//   npm run plans                      list payment plans (staff)
//   npm run approve -- PP-0001 "Name"  a person approves a proposed plan (staff)
// Approval is here, outside the agent, on purpose. The agent has no tool for it
// and its API key is rejected by the customer system for this call.
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { anthropicModel, Conversation } from "./agent.js";
import { crmKeys } from "./config.js";
import { createCrm } from "./crm/api.js";
import { CrmClient, CrmError } from "./crm/client.js";
import { JsonlLogger } from "./log.js";
import { handoffRecord } from "./session.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const handler = createCrm({ keys: crmKeys, plansPath: join(ROOT, "data", "plans.json") });
const staff = new CrmClient(handler, crmKeys.staff);
const [command, ...rest] = process.argv.slice(2);

try {
  if (command === "plans") {
    console.table(await staff.listPaymentPlans());
  } else if (command === "approve") {
    const [planId, approvedBy] = rest;
    if (!planId || !approvedBy) throw new Error('Usage: npm run approve -- <planId> "<your name>"');
    console.log(await staff.approvePaymentPlan(planId, approvedBy));
  } else if (command === "chat") {
    const logger = new JsonlLogger(join(ROOT, "logs", `chat_${new Date().toISOString().slice(0, 10)}.jsonl`));
    const conversation = new Conversation({ model: anthropicModel(), crm: new CrmClient(handler, crmKeys.agent), logger });
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    console.log("Skriv som kunde. Prøv kundenummer 100234 og postnummer 8000. Ctrl+C afslutter.\n");
    while (!conversation.state.handoff) {
      const text = (await terminal.question("Kunde: ")).trim();
      if (text) console.log(`Agent: ${await conversation.send(text)}\n`);
    }
    terminal.close();
    console.log("Handoff record for the colleague who takes over:");
    console.log(JSON.stringify(handoffRecord(conversation.state), null, 2));
  } else {
    throw new Error("Commands: chat | plans | approve");
  }
} catch (error) {
  console.error(error instanceof CrmError ? `Customer system said no: ${error.code}` : error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
