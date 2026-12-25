import type { AttemptInfo, OpenCodeEvent } from "../../shared/types";
import { isRecord, truncateBytes } from "./util";

export interface EventSummary {
  toolCount: number;
  tokens: number;
  cost: number;
  sessionId?: string;
  text: string;
  error?: string;
  hasText: boolean;
  hasError: boolean;
}

export function normalizeInboundEvents(rawEvents: unknown[]): OpenCodeEvent[] {
  const out: OpenCodeEvent[] = [];
  for (const item of rawEvents) {
    if (typeof item === "string") {
      const line = item.trim();
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (isRecord(parsed)) out.push(parsed);
      } catch {
        out.push({ type: "raw", text: truncateBytes(line, 50_000) });
      }
    } else if (isRecord(item)) {
      out.push(item);
    }
  }
  return out;
}

/** Parse a capped NDJSON transcript. Invalid or truncated lines are ignored. */
export function eventsFromTranscript(transcript: string): OpenCodeEvent[] {
  const out: OpenCodeEvent[] = [];
  for (const line of transcript.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // A capped transcript can end in the middle of a JSON line; skip it.
    }
  }
  return out;
}

export function extractSessionId(events: OpenCodeEvent[]): string | undefined {
  for (const event of events) {
    const candidates = [event.sessionID, isRecord(event.part) ? event.part.sessionID : undefined, isRecord(event.data) ? event.data.sessionID : undefined];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.length > 0 && candidate.length < 200) return candidate;
    }
  }
  return undefined;
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function summarizeEvents(events: OpenCodeEvent[]): EventSummary {
  let toolCount = 0;
  let tokens = 0;
  let cost = 0;
  let sessionId: string | undefined;
  let error: string | undefined;
  const textParts: string[] = [];

  for (const event of events) {
    if (!isRecord(event)) continue;
    if (!sessionId && typeof event.sessionID === "string" && event.sessionID) sessionId = event.sessionID;
    if (!sessionId && isRecord(event.part) && typeof event.part.sessionID === "string" && event.part.sessionID) {
      sessionId = event.part.sessionID;
    }
    const type = event.type;
    if (type === "text" && isRecord(event.part) && typeof event.part.text === "string") {
      textParts.push(event.part.text);
    } else if (type === "tool_use") {
      toolCount += 1;
    } else if (type === "step_finish" && isRecord(event.part)) {
      const part = event.part;
      cost += numeric(part.cost);
      if (isRecord(part.tokens)) {
        const t = part.tokens;
        tokens += numeric(t.input) + numeric(t.output) + numeric(t.reasoning);
        if (isRecord(t.cache)) tokens += numeric(t.cache.read) + numeric(t.cache.write);
      }
    } else if (type === "error") {
      if (typeof event.error === "string") error = event.error;
      else if (isRecord(event.error) && typeof event.error.message === "string") error = event.error.message;
      else error = "Unknown error";
    }
  }

  const text = textParts.join("");
  return {
    toolCount,
    tokens,
    cost: Math.round(cost * 1_000_000) / 1_000_000,
    sessionId,
    text,
    error,
    hasText: text.length > 0,
    hasError: error !== undefined,
  };
}

export function parseAttempts(raw: unknown): AttemptInfo[] {
  if (Array.isArray(raw)) {
    return raw
      .filter(isRecord)
      .map((item) => ({
        model: typeof item.model === "string" ? truncateBytes(item.model, 160) : "",
        outcome: typeof item.outcome === "string" ? truncateBytes(item.outcome, 40) : "refused",
        waitMin: typeof item.waitMin === "number" && Number.isFinite(item.waitMin) ? item.waitMin : undefined,
      }))
      .filter((item) => item.model.length > 0)
      .slice(0, 50);
  }
  if (typeof raw !== "string") return [];
  const attempts: AttemptInfo[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [model = "", outcome = "refused", wait = ""] = trimmed.split("|");
    if (!model.trim()) continue;
    const waitNumber = wait.trim() === "" ? undefined : Number(wait);
    attempts.push({
      model: truncateBytes(model.trim(), 160),
      outcome: truncateBytes(outcome.trim() || "refused", 40),
      waitMin: waitNumber !== undefined && Number.isFinite(waitNumber) ? waitNumber : undefined,
    });
    if (attempts.length >= 50) break;
  }
  return attempts;
}

export function describeFailure(events: OpenCodeEvent[], attempts: AttemptInfo[]): string {
  const summary = summarizeEvents(events);
  if (summary.error) return truncateBytes(summary.error, 500);
  if (attempts.length > 0 && attempts.every((attempt) => attempt.outcome !== "answered")) {
    const wait = [...attempts].reverse().find((attempt) => attempt.waitMin && attempt.waitMin > 0)?.waitMin;
    if (wait) return `All models refused the request. The free quota may be used up; try again in about ${wait} minutes.`;
    return "All models refused the request.";
  }
  return "The agent run ended without a report.";
}

export interface ContextTurn {
  request: string;
  assistant: string;
}

/**
 * Build the "earlier in this conversation" block passed to the next GitHub Actions run.
 * GitHub-hosted runners are ephemeral, so conversation memory is carried in the dispatch payload.
 */
export function composeContext(turns: ContextTurn[], maxBytes: number): string {
  const usable = turns.filter((turn) => turn.request.trim() && turn.assistant.trim());
  const blocks: string[] = [];
  let used = 0;

  for (let index = usable.length - 1; index >= 0; index -= 1) {
    const turn = usable[index];
    const user = truncateBytes(turn.request.trim(), Math.min(6000, maxBytes));
    const assistant = truncateBytes(turn.assistant.trim(), Math.min(8000, maxBytes));
    let block = `User: ${user}\nAssistant: ${assistant}`;
    if (Buffer.byteLength(block, "utf8") > maxBytes) block = truncateBytes(block, maxBytes);
    const blockBytes = Buffer.byteLength(block, "utf8");
    const separator = blocks.length > 0 ? 2 : 0;
    if (used + blockBytes + separator > maxBytes) break;
    blocks.push(block);
    used += blockBytes + separator;
  }

  return blocks.reverse().join("\n\n");
}
