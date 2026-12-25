import { useEffect, useMemo, useState } from "react";
import {
  Ban,
  Check,
  CircleAlert,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  LoaderCircle,
  RotateCcw,
  ScrollText,
  X,
} from "lucide-react";
import type { ModelInfo, RunDetail } from "@shared/types";
import { aggregateUsage, buildBlocks, type Block } from "../lib/events";
import {
  cx,
  formatClockTime,
  formatCost,
  formatDuration,
  formatTimer,
  formatTokens,
  isActiveState,
  modelDisplayName,
  safeExternalUrl,
} from "../lib/utils";
import { GitHubIcon, LogoMark } from "./Logo";
import { MarkdownView } from "./MarkdownView";
import { ThinkingBlock } from "./ThinkingBlock";
import { ToolCard } from "./ToolCard";

interface RunViewProps {
  run: RunDetail;
  models: ModelInfo[];
  isFirst: boolean;
  onOpenLog: (runId: string) => void;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function BlockView({ block, streaming }: { block: Block; streaming: boolean }) {
  switch (block.kind) {
    case "reasoning":
      return <ThinkingBlock block={block} streaming={streaming} />;
    case "text":
      return (
        <div className="text-block">
          <MarkdownView content={block.text} />
          {streaming ? <span className="stream-caret" aria-hidden="true" /> : null}
        </div>
      );
    case "tool":
      return <ToolCard block={block} />;
    case "error":
      return (
        <div className="event-error" role="alert">
          <CircleAlert size={16} />
          <div>
            <strong>{block.name || "Error"}</strong>
            <p dir="auto">{block.message}</p>
          </div>
        </div>
      );
    case "retry": {
      const wait = block.waitMs && block.waitMs > 0 ? Math.max(1, Math.round(block.waitMs / 1000)) : undefined;
      return (
        <div className="event-retry">
          <RotateCcw size={15} />
          <div>
            <strong>
              Retrying{block.attempt ? ` (attempt ${block.attempt})` : ""}
              {wait ? ` in ${wait}s` : ""}
            </strong>
            {block.message && block.message !== "Unknown error" ? <small dir="auto">{block.message}</small> : null}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}

interface RunFooterProps {
  run: RunDetail;
  active: boolean;
  now: number;
  models: ModelInfo[];
  usage: ReturnType<typeof aggregateUsage>;
  onOpenLog: (runId: string) => void;
}

function RunFooter({ run, active, now, models, usage, onOpenLog }: RunFooterProps) {
  const ghUrl = safeExternalUrl(run.githubRunUrl);
  const prUrl = safeExternalUrl(run.pr);
  const modelId = run.modelUsed || run.activeModel || (run.modelMode === "exact" ? run.model : undefined);
  const modelName = modelDisplayName(models, modelId, run.modelMode === "auto" ? "Auto model" : modelDisplayName(models, run.model));
  const startMs = Date.parse(run.startedAt || run.createdAt);
  const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : undefined;
  const elapsed = Math.max(0, (finishedMs ?? now) - (Number.isNaN(startMs) ? now : startMs));
  const duration = run.durationMs ?? (finishedMs !== undefined && !Number.isNaN(startMs) ? Math.max(0, finishedMs - startMs) : undefined);

  const links = (
    <>
      {prUrl ? (
        <a className="result-link" href={prUrl} target="_blank" rel="noopener noreferrer">
          <GitPullRequest size={14} />
          Pull request
        </a>
      ) : null}
      {ghUrl ? (
        <a className="result-link" href={ghUrl} target="_blank" rel="noopener noreferrer">
          <GitHubIcon size={14} />
          Actions
          <ExternalLink size={11} />
        </a>
      ) : null}
      {run.logAvailable ? (
        <button type="button" className="result-link" onClick={() => onOpenLog(run.id)}>
          <ScrollText size={14} />
          Log
        </button>
      ) : null}
    </>
  );

  if (run.state === "queued") {
    const waited = Math.max(0, now - startMs);
    return (
      <div className="run-live is-queued">
        <span className="run-live-icon">
          <LoaderCircle size={15} className="spin" />
        </span>
        <div className="run-live-text">
          <strong>{run.cancelRequested ? "Cancelling…" : "Queued for GitHub Actions"}</strong>
          <span>
            {waited > 25_000 && !run.cancelRequested
              ? "Still waiting for a runner — check that the workflow exists on the default branch and that PANEL_URL is set."
              : "Dispatching the workflow and waiting for a runner to pick it up."}
          </span>
        </div>
        <div className="run-live-side">
          {ghUrl ? (
            <a className="icon-link" href={ghUrl} target="_blank" rel="noopener noreferrer" title="Open the GitHub Actions run">
              <ExternalLink size={13} />
            </a>
          ) : null}
          <span className="run-live-time">{formatTimer(waited)}</span>
        </div>
      </div>
    );
  }

  if (run.state === "running") {
    const pieces: string[] = [usage.steps > 0 ? `Step ${usage.steps}` : "Starting"];
    if (usage.tools > 0) pieces.push(`${usage.tools} tool${usage.tools === 1 ? "" : "s"}`);
    if (usage.tokens > 0) pieces.push(`${formatTokens(usage.tokens)} tokens`);
    return (
      <div className="run-live is-running">
        <span className="run-live-icon">
          <span className="live-orb" aria-hidden="true">
            <i />
          </span>
        </span>
        <div className="run-live-text">
          <strong>{run.cancelRequested ? "Stopping run…" : "Working"}</strong>
          <span>{run.cancelRequested ? "Waiting for GitHub Actions to cancel the run." : `${modelName} · ${pieces.join(" · ")}`}</span>
        </div>
        <div className="run-live-side">
          {ghUrl ? (
            <a className="icon-link" href={ghUrl} target="_blank" rel="noopener noreferrer" title="Open the GitHub Actions run">
              <ExternalLink size={13} />
            </a>
          ) : null}
          <span className="run-live-time">{formatTimer(elapsed)}</span>
        </div>
      </div>
    );
  }

  if (run.state === "failed") {
    return (
      <div className="run-result is-failed">
        <div className="result-main">
          <span className="result-icon">
            <X size={15} />
          </span>
          <div className="result-text">
            <div className="result-title">Run failed</div>
            <div className="result-error" dir="auto">
              {run.error || "The run ended without a report."}
            </div>
            <div className="result-sub">
              {formatDuration(duration)}
              {modelId ? ` · ${modelName}` : ""}
              {run.attempts && run.attempts.length > 1 ? ` · ${run.attempts.length} attempts` : ""}
            </div>
          </div>
          <div className="result-actions">{links}</div>
        </div>
        {run.attempts && run.attempts.length > 0 ? (
          <div className="result-attempts">
            {run.attempts.map((attempt, index) => (
              <div className="attempt-row" key={`${attempt.model}-${index}`}>
                <span className={cx("attempt-dot", attempt.outcome === "answered" ? "is-ok" : "is-bad")} />
                <code>{attempt.model}</code>
                <span className={cx("attempt-outcome", attempt.outcome === "answered" ? "is-ok" : "is-bad")}>{attempt.outcome}</span>
                {attempt.waitMin ? <span className="attempt-wait">wait ~{attempt.waitMin}m</span> : null}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  }

  if (run.state === "cancelled") {
    return (
      <div className="run-result is-cancelled">
        <div className="result-main">
          <span className="result-icon">
            <Ban size={15} />
          </span>
          <div className="result-text">
            <div className="result-title">Run cancelled</div>
            <div className="result-sub">
              {formatDuration(duration)}
              {modelId ? ` · ${modelName}` : ""}
              {" · Stopped from the panel or on GitHub."}
            </div>
          </div>
          <div className="result-actions">{links}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="run-result is-completed">
      <div className="result-main">
        <span className="result-icon">
          <Check size={15} />
        </span>
        <div className="result-text">
          <div className="result-title">
            Completed <span className="result-dot">·</span> {formatDuration(duration)}
          </div>
          <div className="result-sub">
            {modelName}
            {usage.tokens > 0 ? ` · ${formatTokens(usage.tokens)} tokens` : ""}
            {usage.cost > 0 ? ` · ${formatCost(usage.cost)}` : ""}
            {run.attempts && run.attempts.length > 1 ? ` · answered after ${run.attempts.length - 1} refusal${run.attempts.length === 2 ? "" : "s"}` : ""}
          </div>
        </div>
        <div className="result-actions">
          {run.branch ? (
            <span className="chip mono result-branch" title={`Branch: ${run.branch}`}>
              <GitBranch size={12} />
              {run.branch}
            </span>
          ) : null}
          {links}
        </div>
      </div>
    </div>
  );
}

export function RunView({ run, models, isFirst, onOpenLog }: RunViewProps) {
  const active = isActiveState(run.state);
  const now = useNow(active);
  const blocks = useMemo(() => buildBlocks(run.events), [run.events]);
  const usage = useMemo(() => aggregateUsage(run.events), [run.events]);

  const reportText = (run.report || "").trim();
  const hasTextBlock = blocks.some((block) => block.kind === "text" && block.text.trim().length > 0);
  const showReport = Boolean(reportText) && !hasTextBlock;
  const showEmpty = !active && run.state === "completed" && blocks.length === 0 && !showReport;

  const modelId = run.modelUsed || run.activeModel || (run.modelMode === "exact" ? run.model : undefined);
  const modelName = modelDisplayName(models, modelId, run.modelMode === "auto" ? "Auto" : modelDisplayName(models, run.model));

  return (
    <article className={cx("run", isFirst && "is-first")} data-run-id={run.id}>
      <div className="turn-user">
        <div className="user-bubble" dir="auto">
          {run.request}
        </div>
        <div className="user-meta">
          {formatClockTime(run.createdAt)}
          {run.demo ? " · local demo" : ""}
        </div>
      </div>

      <div className="turn-assistant">
        <div className="assistant-head">
          <span className="assistant-avatar">
            <LogoMark size={20} />
          </span>
          <span className="assistant-name">OpenCode</span>
          <span className={cx("assistant-model", modelId && "has-model")} title={modelId || undefined}>
            {modelName}
          </span>
          {active ? (
            <span className="assistant-live">
              <span className="live-dot" />
              live
            </span>
          ) : null}
        </div>

        <div className="assistant-body">
          {active && run.state === "running" && blocks.length === 0 ? (
            <div className="run-skeleton" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
          ) : null}

          {blocks.map((block, index) => (
            <BlockView key={block.key} block={block} streaming={active && index === blocks.length - 1} />
          ))}

          {showReport ? (
            <div className="text-block">
              <MarkdownView content={reportText} />
            </div>
          ) : null}

          {run.eventsTruncated ? (
            <div className="notice-row">
              <CircleAlert size={14} />
              <span>
                The live event stream was truncated after {run.eventCount?.toLocaleString("en-US") ?? "many"} events. The final report is
                still included.
              </span>
            </div>
          ) : null}

          {showEmpty ? <div className="run-empty">This run finished without any captured output.</div> : null}

          <RunFooter run={run} active={active} now={now} models={models} usage={usage} onOpenLog={onOpenLog} />
        </div>
      </div>
    </article>
  );
}
