import type { OpenCodeEvent } from "../../shared/types";
import type { DispatchRequest } from "./github";
import { BridgeError, type Bridge } from "./github";
import type { RunRecord } from "./store";
import { sleep } from "./util";

export interface MockHandlers {
  status(payload: { id: string; state: "running"; model: string; phase: "model" }): void;
  events(runId: string, events: OpenCodeEvent[]): void;
  report(payload: Record<string, unknown>): void;
  log(runId: string, log: string): void;
}

const SAMPLE_READ = [
  "export interface PromptQueue {",
  "  push(input: string): Promise<void>",
  "  size(): number",
  "}",
  "",
  "export function handlePrompt(input: string, queue: PromptQueue) {",
  "  // Accepts raw input from the composer.",
  "  return queue.push(input)",
  "}",
  "",
  "export function queueSize(queue: PromptQueue) {",
  "  return queue.size()",
  "}",
].join("\n");

const SAMPLE_DIFF = [
  "--- a/src/features/chat/session.ts",
  "+++ b/src/features/chat/session.ts",
  "@@ -4,7 +4,10 @@ export interface PromptQueue {",
  " export function handlePrompt(input: string, queue: PromptQueue) {",
  "-  // Accepts raw input from the composer.",
  "-  return queue.push(input)",
  "+  const message = input.trim()",
  "+  if (!message) return Promise.resolve()",
  "+  // Reject empty prompts before they reach the queue.",
  "+  return queue.push(message)",
  " }",
  " ",
  " export function queueSize(queue: PromptQueue) {",
].join("\n");

function shellQuoteSummary(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 80);
}

export class MockBridge implements Bridge {
  readonly mode = "mock" as const;
  private readonly controllers = new Map<string, AbortController>();

  constructor(private readonly handlers: MockHandlers) {}

  async dispatch(request: DispatchRequest): Promise<void> {
    const controller = new AbortController();
    this.controllers.set(request.runId, controller);
    void this.simulate(request, controller.signal)
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === "AbortError") return;
        this.handlers.report({
          id: request.runId,
          state: "failed",
          report: "",
          error_hint: error instanceof Error ? error.message : "Demo simulation failed",
          attempts: "",
          duration: 0,
        });
      })
      .finally(() => {
        if (this.controllers.get(request.runId) === controller) this.controllers.delete(request.runId);
      });
  }

  async cancel(run: RunRecord): Promise<void> {
    const controller = this.controllers.get(run.id);
    if (!controller) throw new BridgeError("The demo run has already finished.");
    controller.abort();
  }

  shutdown(): void {
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
  }

  private async simulate(request: DispatchRequest, signal: AbortSignal): Promise<void> {
    const started = Date.now();
    const { runId, threadId, settings } = request;
    const model = (request.resolvedModel.split(",")[0] || settings.model).trim();
    const plan = settings.agent === "plan";
    const filePath = "src/features/chat/session.ts";
    const sessionID = `ses_demo_${runId.slice(-8)}`;
    const messageID = `msg_demo_${runId.slice(-6)}`;
    const emit = (events: OpenCodeEvent[]) => this.handlers.events(runId, events);

    await sleep(220, signal);
    this.handlers.status({ id: runId, state: "running", model, phase: "model" });
    await sleep(160, signal);

    emit([{ type: "step_start", timestamp: Date.now(), sessionID, part: { id: `prt_step_${runId}`, sessionID, messageID, type: "step-start" } }]);

    const excerpt = shellQuoteSummary(request.request);
    const reasoningChunks = [
      `The request is: "${excerpt}". `,
      "This is the local demo bridge, so nothing is cloned or changed on disk. ",
      "I will mirror the GitHub Actions runner's NDJSON stream: ",
      plan ? "read the relevant file, search for callers, then outline a read-only plan. " : "read the relevant file, inspect the working tree, and show a small edit diff. ",
      "That gives the web panel reasoning, tool calls, text deltas, and a final report to render.",
    ];
    const reasoningPart = `prt_reason_${runId}`;
    for (const chunk of reasoningChunks) {
      emit([{ type: "reasoning", timestamp: Date.now(), sessionID, part: { id: reasoningPart, sessionID, messageID, type: "reasoning", text: chunk } }]);
      await sleep(95, signal);
    }

    const intro = ["Let me look at how this part of the project is wired", " before proposing anything."];
    const introPart = `prt_text_intro_${runId}`;
    for (const chunk of intro) {
      emit([{ type: "text", timestamp: Date.now(), sessionID, part: { id: introPart, sessionID, messageID, type: "text", text: chunk } }]);
      await sleep(80, signal);
    }

    // Tool 1: read a file.
    await sleep(360, signal);
    const t1 = Date.now();
    emit([
      {
        type: "tool_use",
        timestamp: t1 + 180,
        sessionID,
        part: {
          partID: `prt_tool_read_${runId}`,
          sessionID,
          messageID,
          type: "tool",
          id: "call_read_1",
          tool: "read",
          state: {
            status: "completed",
            input: { filePath },
            output: SAMPLE_READ,
            title: filePath,
            metadata: {},
            time: { start: t1, end: t1 + 180 },
          },
        },
      },
    ]);

    // Tool 2: inspect the working tree / search callers.
    await sleep(420, signal);
    const t2 = Date.now();
    if (plan) {
      emit([
        {
          type: "tool_use",
          timestamp: t2 + 210,
          sessionID,
          part: {
            partID: `prt_tool_grep_${runId}`,
            sessionID,
            messageID,
            type: "tool",
            id: "call_grep_1",
            tool: "grep",
            state: {
              status: "completed",
              input: { pattern: "handlePrompt", path: "src" },
              output: "src/features/chat/session.ts:6:export function handlePrompt(input: string, queue: PromptQueue) {\nsrc/features/chat/composer.tsx:92:  handlePrompt(draft, queue)",
              title: "handlePrompt",
              metadata: {},
              time: { start: t2, end: t2 + 210 },
            },
          },
        },
      ]);
    } else {
      emit([
        {
          type: "tool_use",
          timestamp: t2 + 210,
          sessionID,
          part: {
            partID: `prt_tool_bash_${runId}`,
            sessionID,
            messageID,
            type: "tool",
            id: "call_bash_1",
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "git status --short", description: "Check the working tree" },
              output: " M src/features/chat/session.ts\n?? src/features/chat/tool-card.tsx",
              title: "Check the working tree",
              metadata: {},
              time: { start: t2, end: t2 + 210 },
            },
          },
        },
      ]);
    }

    // A little more thinking between tool calls.
    const reasoningPart2 = `prt_reason2_${runId}`;
    for (const chunk of [
      "The helper is small and self-contained. ",
      plan ? "Nothing needs to change to answer this; I will lay out the steps and the edge cases." : "The edge case is blank input, so I will validate the prompt at the queue boundary and keep the change minimal.",
    ]) {
      emit([{ type: "reasoning", timestamp: Date.now(), sessionID, part: { id: reasoningPart2, sessionID, messageID, type: "reasoning", text: chunk } }]);
      await sleep(95, signal);
    }

    // Tool 3: edit (build) or a second read-only search (plan).
    await sleep(420, signal);
    const t3 = Date.now();
    if (plan) {
      emit([
        {
          type: "tool_use",
          timestamp: t3 + 190,
          sessionID,
          part: {
            partID: `prt_tool_glob_${runId}`,
            sessionID,
            messageID,
            type: "tool",
            id: "call_glob_1",
            tool: "glob",
            state: {
              status: "completed",
              input: { pattern: "src/features/chat/**/*.{ts,tsx}" },
              output: "src/features/chat/session.ts\nsrc/features/chat/composer.tsx\nsrc/features/chat/tool-card.tsx",
              title: "src/features/chat",
              metadata: {},
              time: { start: t3, end: t3 + 190 },
            },
          },
        },
      ]);
    } else {
      emit([
        {
          type: "tool_use",
          timestamp: t3 + 190,
          sessionID,
          part: {
            partID: `prt_tool_edit_${runId}`,
            sessionID,
            messageID,
            type: "tool",
            id: "call_edit_1",
            tool: "edit",
            state: {
              status: "completed",
              input: { filePath },
              output: "Edit applied successfully",
              title: filePath,
              metadata: { metadata: { diff: SAMPLE_DIFF }, content: [{ type: "text", text: "Edit applied successfully" }] },
              time: { start: t3, end: t3 + 190 },
            },
          },
        },
      ]);
    }

    const finalLines = [
      "",
      "**Demo run complete** — this was the local demo bridge, not a GitHub Actions runner. Nothing was changed in `" + settings.repo + "`.",
      "",
      "Here is what the panel just rendered from one synthetic OpenCode stream:",
      "",
      "- a streaming **thinking** block,",
      plan ? "- three read-only **tool calls** with inputs and outputs," : "- three **tool calls** with inputs, output and a diff,",
      "- streamed **Markdown text**, followed by this final report.",
      "",
      "### Connect the real runner",
      "",
      "1. Put the workflow at `.github/workflows/opencode-agent.yml` on the default branch.",
      "2. Add `PANEL_SECRET` and `PRIVATE_REPO_TOKEN` as repository secrets.",
      "3. Set `BRIDGE_MODE=github`, `GITHUB_REPO`, `GITHUB_DISPATCH_TOKEN` and `PUBLIC_URL` in `.env`.",
      "",
      "After that, this same panel dispatches an `opencode-request` event and streams the real OpenCode agent on GitHub Actions.",
      "",
      "> Demo prompt: " + excerpt,
    ];
    const finalPart = `prt_text_final_${runId}`;
    // Split the final text into a few realistic streaming chunks.
    const fullFinal = finalLines.join("\n");
    const chunkSize = Math.max(48, Math.ceil(fullFinal.length / 5));
    for (let offset = 0; offset < fullFinal.length; offset += chunkSize) {
      emit([
        {
          type: "text",
          timestamp: Date.now(),
          sessionID,
          part: { id: finalPart, sessionID, messageID, type: "text", text: fullFinal.slice(offset, offset + chunkSize) },
        },
      ]);
      await sleep(115, signal);
    }

    await sleep(180, signal);
    emit([
      {
        type: "step_finish",
        timestamp: Date.now(),
        sessionID,
        part: {
          id: `prt_step_finish_${runId}`,
          sessionID,
          messageID,
          type: "step-finish",
          reason: "stop",
          cost: 0,
          tokens: { input: 1840, output: 236, reasoning: 412, cache: { read: 0, write: 0 } },
        },
      },
    ]);

    const reportText = intro.join("") + fullFinal;
    const durationS = Math.max(1, Math.round((Date.now() - started) / 1000));
    this.handlers.report({
      id: runId,
      state: "ok",
      report: reportText,
      model,
      branch: `agent/demo-${runId.slice(-6)}`,
      pr: "",
      duration: durationS,
      transcript_bytes: reportText.length * 2,
      session: sessionID,
      attempts: `${model}|answered|\n`,
    });

    const log = [
      `[demo] panel bridge running in mock mode for thread ${threadId}`,
      `[demo] resolved model: ${model}`,
      `[demo] agent=${settings.agent} repo=${settings.repo} ref=${settings.ref} android=${settings.android ? "true" : "false"}`,
      "[demo] emitted step_start, reasoning deltas, 3 tool_use events, text deltas and step_finish",
      "[demo] no GitHub API request, repository checkout or file write was performed",
      `[demo] finished in ${durationS}s`,
    ].join("\n");
    this.handlers.log(runId, log);
  }
}
