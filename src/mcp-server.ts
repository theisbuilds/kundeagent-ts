// A minimal MCP server over stdio (JSON-RPC, one message per line). It exposes
// the same tools through the same executeTool, so the rules in src/session.ts
// also hold when Claude Code runs the model loop (`npm run eval:cli`).
// The conversation state lives in a file, because Claude Code starts this
// server anew for every customer message.
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { crmKeys, defaultSettings } from "./config.js";
import { createCrm } from "./crm/api.js";
import { CrmClient } from "./crm/client.js";
import { executeTool, type SessionState } from "./session.js";
import { toolDefinitions } from "./tools.js";

const statePath = process.env["KUNDEAGENT_STATE"];
const plansPath = process.env["KUNDEAGENT_PLANS"];
if (!statePath || !plansPath) throw new Error("KUNDEAGENT_STATE and KUNDEAGENT_PLANS must be set.");

const settings = defaultSettings;
const crm = new CrmClient(createCrm({ keys: crmKeys, plansPath }), crmKeys.agent);
const tools = toolDefinitions(settings).map((tool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: tool.input_schema,
}));

interface RpcRequest {
  id?: number | string;
  method: string;
  params?: { name?: string; arguments?: unknown; protocolVersion?: string };
}

async function handle(request: RpcRequest): Promise<unknown> {
  switch (request.method) {
    case "initialize":
      return {
        protocolVersion: request.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "kundeagent", version: "0.1.0" },
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools };
    case "tools/call": {
      const state = JSON.parse(readFileSync(statePath as string, "utf8")) as SessionState;
      const outcome = await executeTool(state, crm, settings, request.params?.name ?? "", request.params?.arguments ?? {});
      writeFileSync(statePath as string, JSON.stringify(state));
      return { content: [{ type: "text", text: outcome.content }], isError: !outcome.ok };
    }
    default:
      throw new Error(`Method not found: ${request.method}`);
  }
}

// Requests are handled one at a time, so parallel tool calls cannot race on the state file.
let queue: Promise<void> = Promise.resolve();
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const request = JSON.parse(line) as RpcRequest;
  if (request.id === undefined) return; // a notification needs no answer
  queue = queue.then(async () => {
    let message: Record<string, unknown>;
    try {
      message = { jsonrpc: "2.0", id: request.id, result: await handle(request) };
    } catch (error) {
      message = { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: String(error) } };
    }
    process.stdout.write(JSON.stringify(message) + "\n");
  });
});
