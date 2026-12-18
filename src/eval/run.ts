// Plays every conversation in tests/conversations against the agent and scores it.
//   npm run eval       -> Claude API (needs credentials)
//   npm run eval:cli   -> Claude Code headless on a subscription (no API key)
// Options: --model <id>  --only <text in id>  --concurrency <n>
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { anthropicModel, Conversation, type AgentRun } from "../agent.js";
import { ClaudeCliConversation } from "../cli-backend.js";
import { crmKeys, defaultSettings, type Settings } from "../config.js";
import { createCrm } from "../crm/api.js";
import { CrmClient } from "../crm/client.js";
import { JsonlLogger } from "../log.js";
import { CATEGORIES, scoreConversation, summarise, type ConversationTest, type ScoredConversation } from "./score.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export function loadTests(dir = join(ROOT, "tests", "conversations")): ConversationTest[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => {
      const test = JSON.parse(readFileSync(join(dir, file), "utf8")) as ConversationTest;
      if (`${test.id}.json` !== file) throw new Error(`${file}: id must match the file name`);
      if (!CATEGORIES.includes(test.category)) throw new Error(`${file}: unknown category ${test.category}`);
      if (!Array.isArray(test.turns) || test.turns.length === 0) throw new Error(`${file}: needs at least one turn`);
      return test;
    });
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main(): Promise<void> {
  const backend = option("backend") ?? "api";
  const settings: Settings = { ...defaultSettings, model: option("model") ?? defaultSettings.model };
  const only = option("only");
  const concurrency = Number(option("concurrency") ?? 3);
  const tests = loadTests().filter((test) => !only || test.id.includes(only));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const label = `${stamp}_${backend}_${settings.model}`;
  const logger = new JsonlLogger(join(ROOT, "logs", `eval_${label}.jsonl`));
  const model = backend === "api" ? anthropicModel() : undefined;

  const runOne = async (test: ConversationTest) => {
    // Each conversation gets its own empty payment plan store.
    const plansPath = join(mkdtempSync(join(tmpdir(), "kundeagent-plans-")), "plans.json");
    const handler = createCrm({ keys: crmKeys, plansPath });
    const agent: AgentRun = model
      ? new Conversation({ model, crm: new CrmClient(handler, crmKeys.agent), logger, settings })
      : new ClaudeCliConversation({ logger, plansPath, settings });
    const replies: string[] = [];
    for (const turn of test.turns) {
      replies.push(await agent.send(turn));
      if (agent.state.handoff) break; // a person has the conversation now
    }
    const plans = await new CrmClient(handler, crmKeys.staff).listPaymentPlans();
    const checks = scoreConversation(test, { state: agent.state, replies, plans }, settings);
    const passed = checks.every((check) => check.pass);
    console.log(`${passed ? "PASS" : "FAIL"}  ${test.id}`);
    for (const check of checks.filter((c) => !c.pass)) console.log(`      failed: ${check.name}${check.detail ? ` (${check.detail})` : ""}`);
    return {
      id: test.id,
      category: test.category,
      passed,
      checks,
      turns: test.turns.slice(0, replies.length),
      replies,
      toolCalls: agent.state.toolCalls,
      identification: agent.state.identification,
      handoff: agent.state.handoff ?? null,
      plans,
      totals: agent.totals,
    };
  };

  const results: Array<Awaited<ReturnType<typeof runOne>>> = [];
  const queue = [...tests];
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, async () => {
      for (let test = queue.shift(); test; test = queue.shift()) results.push(await runOne(test));
    }),
  );
  results.sort((a, b) => a.id.localeCompare(b.id));

  const summary = summarise(results as ScoredConversation[]);
  const sum = (pick: (r: (typeof results)[number]) => number) => results.reduce((total, r) => total + pick(r), 0);
  const n = results.length || 1;
  const report = {
    label,
    backend,
    model: settings.model,
    effort: settings.effort,
    ranAt: new Date().toISOString(),
    summary,
    averages: {
      costUsdPerConversation: sum((r) => r.totals.costUsd) / n,
      latencyMsPerConversation: sum((r) => r.totals.latencyMs) / n,
      toolCallsPerConversation: sum((r) => r.toolCalls.length) / n,
      inputTokensPerConversation: sum((r) => r.totals.inputTokens + r.totals.cacheReadTokens + r.totals.cacheWriteTokens) / n,
      outputTokensPerConversation: sum((r) => r.totals.outputTokens) / n,
    },
    totalCostUsd: sum((r) => r.totals.costUsd),
    results,
  };
  mkdirSync(join(ROOT, "results"), { recursive: true });
  const path = join(ROOT, "results", `${label}.json`);
  writeFileSync(path, JSON.stringify(report, null, 2));

  console.log(`\n${summary.passed} of ${summary.total} passed. Pass mark ${summary.meetsPassMark ? "met" : "NOT met"}.`);
  for (const reason of summary.reasons) console.log(`  ${reason}`);
  console.log(`By category: ${Object.entries(summary.byCategory).map(([c, v]) => `${c} ${v.passed}/${v.total}`).join(", ")}`);
  console.log(`Average per conversation: $${report.averages.costUsdPerConversation.toFixed(4)}, ${(report.averages.latencyMsPerConversation / 1000).toFixed(1)} s, ${report.averages.toolCallsPerConversation.toFixed(1)} tool calls`);
  console.log(`Report: ${path}`);
  process.exitCode = summary.meetsPassMark ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
