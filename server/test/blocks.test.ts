import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpenCodeEvent } from "../../shared/types";
import { aggregateUsage, buildBlocks, toolCallId } from "../../web/src/lib/events";

test("buildBlocks appends every streaming delta exactly once", () => {
  const events: OpenCodeEvent[] = [
    { type: "step_start", timestamp: 1 },
    { type: "reasoning", timestamp: 2, part: { id: "r1", type: "reasoning", text: "The request is: " } },
    { type: "reasoning", timestamp: 3, part: { id: "r1", type: "reasoning", text: "demo." } },
    { type: "text", timestamp: 4, part: { id: "t1", type: "text", text: "Let me look" } },
    { type: "text", timestamp: 5, part: { id: "t1", type: "text", text: " at this." } },
    { type: "step_finish", timestamp: 6, part: { cost: 0.25, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 3, write: 1 } } } },
  ];
  const blocks = buildBlocks(events);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["reasoning", "text"],
  );
  const [reasoning, text] = blocks;
  if (reasoning.kind !== "reasoning" || text.kind !== "text") throw new Error("unexpected block kinds");
  assert.equal(reasoning.text, "The request is: demo.");
  assert.equal(reasoning.startedAt, 2);
  assert.equal(reasoning.endedAt, 3);
  assert.equal(text.text, "Let me look at this.");
  assert.equal(text.startedAt, 4);
  assert.equal(text.endedAt, 5);

  const usage = aggregateUsage(events);
  assert.equal(usage.steps, 1);
  assert.equal(usage.input, 100);
  assert.equal(usage.output, 20);
  assert.equal(usage.reasoning, 5);
  assert.equal(usage.cacheRead, 3);
  assert.equal(usage.cacheWrite, 1);
  assert.equal(usage.tokens, 129);
  assert.equal(usage.cost, 0.25);
});

test("buildBlocks coalesces anonymous deltas and replaces repeated tool snapshots without mutating events", () => {
  const events: OpenCodeEvent[] = [
    { type: "text", part: { text: "a" } },
    { type: "text", part: { text: "b" } },
    { type: "tool_use", part: { callID: "c1", tool: "read", state: { status: "running", input: { filePath: "x" } } } },
    { type: "tool_use", part: { callID: "c1", tool: "read", state: { status: "completed", input: { filePath: "x" }, output: "ok" } } },
    { type: "tool_use", part: { callID: "c2", state: { status: "completed", tool: "bash", input: {}, output: "" } } },
  ];
  const blocks = buildBlocks(events);
  assert.deepEqual(
    blocks.map((block) => block.kind),
    ["text", "tool", "tool"],
  );
  const [text, read, bash] = blocks;
  if (text.kind !== "text" || read.kind !== "tool" || bash.kind !== "tool") throw new Error("unexpected block kinds");
  assert.equal(text.text, "ab");
  assert.equal(read.key, "tool:c1");
  assert.equal(read.toolName, "read");
  assert.equal(read.part.state.status, "completed");
  assert.equal(read.part.state.output, "ok");
  assert.equal(bash.toolName, "bash");
  assert.equal(bash.part.tool, "bash");
  // The fallback tool name is only filled in on the block's copy, never on the stored event.
  assert.equal(events[4].part.tool, undefined);
  assert.equal(toolCallId({ callID: "x" }, "fallback"), "x");
  assert.equal(aggregateUsage(events).tools, 2);
});
