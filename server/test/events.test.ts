import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenCodeEvent } from "../../shared/types";
import {
  composeContext,
  describeFailure,
  eventsFromTranscript,
  extractSessionId,
  normalizeInboundEvents,
  parseAttempts,
  summarizeEvents,
} from "../src/events";

test("normalizeInboundEvents parses JSON strings, keeps records and wraps garbage", () => {
  const events = normalizeInboundEvents([
    { type: "step_start" },
    '  {"type":"text","part":{"text":"hello"}}  ',
    "not json at all",
    "",
    "   ",
    42,
    null,
  ]);
  assert.equal(events.length, 3);
  assert.deepEqual(events[0], { type: "step_start" });
  assert.deepEqual(events[1], { type: "text", part: { text: "hello" } });
  assert.equal(events[2].type, "raw");
  assert.equal(events[2].text, "not json at all");
});

test("eventsFromTranscript skips invalid or truncated NDJSON lines", () => {
  const transcript = [
    '{"type":"step_start","sessionID":"ses_1"}',
    "garbage line",
    "",
    '{"type":"text","part":{"text":"hi"}}',
    '{"type":"text","part":{"text":"cut off',
  ].join("\n");
  const events = eventsFromTranscript(transcript);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, "step_start");
  assert.equal(events[1].part.text, "hi");
});

test("summarizeEvents aggregates text, tools, tokens, cost, session and errors", () => {
  const events: OpenCodeEvent[] = [
    { type: "step_start", sessionID: "ses_abc" },
    { type: "text", part: { text: "Hello " } },
    { type: "text", part: { text: "world" } },
    { type: "tool_use", part: { tool: "read", state: {} } },
    { type: "tool_use", part: { tool: "edit", state: {} } },
    {
      type: "step_finish",
      part: { cost: 0.0123456, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } } },
    },
    { type: "step_finish", part: { cost: 0.0000044, tokens: { input: 1, output: 1 } } },
    { type: "error", error: { message: "rate limited" } },
  ];
  const summary = summarizeEvents(events);
  assert.equal(summary.toolCount, 2);
  assert.equal(summary.tokens, 100 + 20 + 5 + 10 + 2 + 1 + 1);
  assert.equal(summary.cost, 0.01235);
  assert.equal(summary.sessionId, "ses_abc");
  assert.equal(summary.text, "Hello world");
  assert.equal(summary.hasText, true);
  assert.equal(summary.error, "rate limited");
  assert.equal(summary.hasError, true);
});

test("extractSessionId looks at the event and nested parts", () => {
  assert.equal(extractSessionId([{ type: "x" }, { type: "step_start", part: { sessionID: "ses_part" } }]), "ses_part");
  assert.equal(extractSessionId([{ type: "x", data: { sessionID: "ses_data" } }]), "ses_data");
  assert.equal(extractSessionId([{ type: "x" }]), undefined);
});

test("parseAttempts reads the workflow's pipe-delimited format and arrays", () => {
  const parsed = parseAttempts("m/one|refused|2\n\nm/two|answered|\nm/three|refused|abc\n");
  assert.deepEqual(parsed, [
    { model: "m/one", outcome: "refused", waitMin: 2 },
    { model: "m/two", outcome: "answered", waitMin: undefined },
    { model: "m/three", outcome: "refused", waitMin: undefined },
  ]);
  const fromArray = parseAttempts([
    { model: "m/a", outcome: "refused", waitMin: 1 },
    { model: "", outcome: "refused" },
    "not a record",
    { model: "m/b", outcome: "answered" },
  ]);
  assert.deepEqual(fromArray, [
    { model: "m/a", outcome: "refused", waitMin: 1 },
    { model: "m/b", outcome: "answered", waitMin: undefined },
  ]);
  assert.deepEqual(parseAttempts(undefined), []);
  assert.deepEqual(parseAttempts(""), []);
});

test("describeFailure prefers the event error, then quota waits, then a generic message", () => {
  const events: OpenCodeEvent[] = [{ type: "error", error: { message: "model exploded" } }];
  assert.equal(describeFailure(events, []), "model exploded");
  assert.equal(
    describeFailure([], parseAttempts("m/a|refused|12\nm/b|refused|1\n")),
    "All models refused the request. The free quota may be used up; try again in about 1 minutes.",
  );
  assert.equal(describeFailure([], parseAttempts("m/a|refused|\n")), "All models refused the request.");
  assert.equal(describeFailure([], parseAttempts("m/a|answered|\n")), "The agent run ended without a report.");
});

test("composeContext keeps the newest turns that fit the byte budget, in chronological order", () => {
  const turns = [
    { request: "first question", assistant: "first answer" },
    { request: "", assistant: "skipped" },
    { request: "second question", assistant: "x".repeat(200) },
    { request: "third question", assistant: "third answer" },
  ];
  const context = composeContext(turns, 200);
  assert.ok(context.includes("third question"));
  assert.ok(!context.includes("first question"));
  const ordered = composeContext(turns, 10_000);
  const i1 = ordered.indexOf("first question");
  const i3 = ordered.indexOf("third question");
  assert.ok(i1 >= 0 && i3 > i1, "turns should stay chronological");
  assert.ok(Buffer.byteLength(context, "utf8") <= 200);
  assert.equal(composeContext([], 1000), "");
});

test("composeContext never exceeds a tiny byte budget", () => {
  const turns = [
    { request: "a".repeat(500), assistant: "b".repeat(500) },
    { request: "c".repeat(500), assistant: "d".repeat(500) },
  ];
  const context = composeContext(turns, 300);
  assert.ok(Buffer.byteLength(context, "utf8") <= 300);
  const empty = composeContext(turns, 20);
  assert.ok(Buffer.byteLength(empty, "utf8") <= 20);
});
