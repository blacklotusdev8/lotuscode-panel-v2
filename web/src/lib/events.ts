import type { OpenCodeEvent } from "@shared/types";

export interface ReasoningBlock {
  kind: "reasoning";
  key: string;
  text: string;
  startedAt?: number;
  endedAt?: number;
}

export interface TextBlock {
  kind: "text";
  key: string;
  text: string;
  startedAt?: number;
  endedAt?: number;
}

export interface ToolBlock {
  kind: "tool";
  key: string;
  toolName: string;
  part: Record<string, any>;
}

export interface ErrorBlock {
  kind: "error";
  key: string;
  message: string;
  name?: string;
  at?: number;
}

export interface RetryBlock {
  kind: "retry";
  key: string;
  message: string;
  attempt?: number;
  waitMs?: number;
  at?: number;
}

export type Block = ReasoningBlock | TextBlock | ToolBlock | ErrorBlock | RetryBlock;

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function eventTime(event: Record<string, any>, part?: Record<string, any>): number | undefined {
  const candidates = [event.timestamp, part?.time?.start, event.time?.created, event.time?.start];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return undefined;
}

export function toolCallId(part: Record<string, any>, fallback: string): string {
  return (
    nonEmptyString(part.callID) ??
    nonEmptyString(part.callId) ??
    nonEmptyString(part.id) ??
    nonEmptyString(part.partID) ??
    fallback
  );
}

export function toolNameOf(part: Record<string, any>): string {
  const state = asRecord(part.state);
  const metadata = asRecord(state?.metadata);
  return (
    nonEmptyString(part.tool) ??
    nonEmptyString(part.name) ??
    nonEmptyString(state?.tool) ??
    nonEmptyString(metadata?.tool) ??
    "tool"
  );
}

function errorMessage(source: unknown): { message: string; name?: string } {
  if (typeof source === "string") return { message: source };
  const record = asRecord(source);
  if (!record) return { message: "Unknown error" };
  const data = asRecord(record.data);
  const message =
    nonEmptyString(record.message) ??
    nonEmptyString(data?.message) ??
    nonEmptyString(record.error) ??
    nonEmptyString(record.name) ??
    "Unknown error";
  return { message, name: nonEmptyString(record.name) };
}

/**
 * Fold raw OpenCode NDJSON events (deltas for text/reasoning, snapshots for tool_use) into ordered,
 * render-ready blocks. Order follows the first appearance of each part, so a reasoning block stays above
 * the text it preceded even while both keep receiving deltas.
 */
export function buildBlocks(events: OpenCodeEvent[]): Block[] {
  const blocks: Block[] = [];
  const indexByKey = new Map<string, number>();

  const appendDelta = (kind: "reasoning" | "text", event: Record<string, any>, eventIndex: number) => {
    const part = asRecord(event.part) ?? {};
    const text = typeof part.text === "string" ? part.text : typeof event.text === "string" ? event.text : "";
    if (!text) return;
    const explicitId = nonEmptyString(part.id);
    let key = explicitId ? `${kind}:${explicitId}` : "";
    let index = key ? indexByKey.get(key) : undefined;
    if (index === undefined) {
      // No stable part id: coalesce consecutive deltas of the same kind, but only when nothing else came between.
      const last = blocks[blocks.length - 1];
      if (!explicitId && last && last.kind === kind) {
        index = blocks.length - 1;
        key = last.key;
      } else {
        key = key || `${kind}:anon:${eventIndex}`;
        // Start empty: the shared append below adds this first delta exactly once.
        const block: ReasoningBlock | TextBlock = { kind, key, text: "" };
        const at = eventTime(event, part);
        if (at !== undefined) block.startedAt = at;
        if (at !== undefined) block.endedAt = at;
        blocks.push(block);
        indexByKey.set(key, blocks.length - 1);
        index = blocks.length - 1;
      }
    }
    const existing = blocks[index];
    if (existing && existing.kind === kind) {
      existing.text += text;
      const at = eventTime(event, part);
      if (at !== undefined) {
        if (existing.startedAt === undefined) existing.startedAt = at;
        existing.endedAt = at;
      }
      indexByKey.set(key, index);
    }
  };

  events.forEach((raw, eventIndex) => {
    const event = asRecord(raw);
    if (!event) return;
    const type = event.type;

    if (type === "text" || type === "reasoning") {
      appendDelta(type, event, eventIndex);
      return;
    }

    if (type === "tool_use") {
      const rawPart = asRecord(event.part) ?? event;
      if (!rawPart) return;
      // Copy before filling in a fallback tool name so the stored event is never mutated.
      const part: Record<string, any> = { ...rawPart };
      const state = asRecord(part.state);
      if (!nonEmptyString(part.tool) && state && nonEmptyString(state.tool)) part.tool = state.tool;
      const id = toolCallId(part, `tool:${eventIndex}`);
      const key = `tool:${id}`;
      const existingIndex = indexByKey.get(key);
      const snapshot: ToolBlock = {
        kind: "tool",
        key,
        toolName: toolNameOf(part),
        part: { ...part, state: state ? { ...state } : part.state },
      };
      if (existingIndex !== undefined) {
        blocks[existingIndex] = snapshot;
      } else {
        blocks.push(snapshot);
        indexByKey.set(key, blocks.length - 1);
      }
      return;
    }

    if (type === "error") {
      const detail = errorMessage(event.error ?? event.part?.error ?? event.message);
      blocks.push({
        kind: "error",
        key: `error:${eventIndex}`,
        message: detail.message,
        name: detail.name,
        at: eventTime(event),
      });
      return;
    }

    if (type === "retry") {
      const source = event.error ?? event.part?.error ?? event.part;
      const detail = errorMessage(source);
      const errorRecord = asRecord(event.error);
      const data = asRecord(errorRecord?.data);
      const part = asRecord(event.part);
      const waitCandidates = [event.retryAfterMs, data?.retryAfterMs, errorRecord?.retryAfterMs, part?.retryAfterMs];
      const attemptCandidates = [event.attempt, data?.attempt, errorRecord?.attempt, part?.attempt];
      const waitMs = waitCandidates.find((value): value is number => typeof value === "number" && Number.isFinite(value));
      const attempt = attemptCandidates.find((value): value is number => typeof value === "number" && Number.isFinite(value));
      blocks.push({
        kind: "retry",
        key: `retry:${eventIndex}`,
        message: detail.message,
        attempt,
        waitMs,
        at: eventTime(event),
      });
    }
    // step_start, step_finish, background_wait and unknown events only feed usage statistics.
  });

  return blocks;
}

export interface Usage {
  steps: number;
  tools: number;
  errors: number;
  retries: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  tokens: number;
  cost: number;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function aggregateUsage(events: OpenCodeEvent[]): Usage {
  const usage: Usage = {
    steps: 0,
    tools: 0,
    errors: 0,
    retries: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tokens: 0,
    cost: 0,
  };
  const toolIds = new Set<string>();

  events.forEach((raw, index) => {
    const event = asRecord(raw);
    if (!event) return;
    if (event.type === "step_start") {
      usage.steps += 1;
    } else if (event.type === "step_finish") {
      const part = asRecord(event.part);
      if (!part) return;
      usage.cost += num(part.cost);
      const tokens = asRecord(part.tokens);
      if (tokens) {
        usage.input += num(tokens.input);
        usage.output += num(tokens.output);
        usage.reasoning += num(tokens.reasoning);
        const cache = asRecord(tokens.cache);
        if (cache) {
          usage.cacheRead += num(cache.read);
          usage.cacheWrite += num(cache.write);
        }
      }
    } else if (event.type === "tool_use") {
      const part = asRecord(event.part) ?? event;
      toolIds.add(toolCallId(part ?? {}, `tool:${index}`));
    } else if (event.type === "error") {
      usage.errors += 1;
    } else if (event.type === "retry") {
      usage.retries += 1;
    }
  });

  usage.tools = toolIds.size;
  usage.tokens = usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite;
  usage.cost = Math.round(usage.cost * 1_000_000) / 1_000_000;
  return usage;
}

export function usageFromEvents(events: OpenCodeEvent[]): Usage {
  return aggregateUsage(events);
}
