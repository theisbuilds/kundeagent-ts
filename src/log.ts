// One JSON object per line: every customer message, model call, tool call, reply and handoff.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type LogEvent = { type: string; conversationId: string } & Record<string, unknown>;

export interface Logger {
  log(event: LogEvent): void;
}

export class JsonlLogger implements Logger {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }
  log(event: LogEvent): void {
    appendFileSync(this.path, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  }
}

export class MemoryLogger implements Logger {
  readonly events: LogEvent[] = [];
  log(event: LogEvent): void {
    this.events.push(event);
  }
}
