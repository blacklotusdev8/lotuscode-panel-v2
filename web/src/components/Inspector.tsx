import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Ban,
  Check,
  CircleCheck,
  CircleX,
  Coins,
  Copy,
  ExternalLink,
  FileText,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  Hammer,
  Hash,
  LayoutDashboard,
  LoaderCircle,
  PanelRight,
  RefreshCw,
  ScrollText,
  Terminal,
  Timer,
  Wrench,
  X,
} from "lucide-react";
import type { PanelConfig, RunDetail, RunState, ThreadDetail } from "@shared/types";
import { api } from "../api";
import { aggregateUsage } from "../lib/events";
import {
  copyText,
  cx,
  formatBytes,
  formatCost,
  formatDateTime,
  formatDuration,
  formatFullDateTime,
  formatRelativeTime,
  formatTimer,
  formatTokens,
  isActiveState,
  isMacPlatform,
  modelDisplayName,
  safeExternalUrl,
} from "../lib/utils";
import { GitHubIcon } from "./Logo";
import type { ToastKind } from "./Toasts";

export type InspectorTab = "overview" | "log";

interface InspectorProps {
  open: boolean;
  onClose: () => void;
  thread: ThreadDetail | null;
  config: PanelConfig;
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  selectedRunId: string | null;
  onSelectRun: (runId: string | null) => void;
  logNonce: number;
  onToast: (kind: ToastKind, title: string, message?: string) => void;
}

const STATE_TEXT: Record<RunState, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  cancelled: "Cancelled",
};

function StateBadge({ state, short = false }: { state: RunState; short?: boolean }) {
  return (
    <span className={cx("state-badge", `is-${state}`)}>
      {state === "running" ? (
        <span className="live-dot" aria-hidden="true" />
      ) : state === "queued" ? (
        <LoaderCircle size={12} className="spin" aria-hidden="true" />
      ) : state === "completed" ? (
        <CircleCheck size={12} aria-hidden="true" />
      ) : state === "failed" ? (
        <CircleX size={12} aria-hidden="true" />
      ) : (
        <Ban size={11} aria-hidden="true" />
      )}
      {short ? null : <span>{STATE_TEXT[state]}</span>}
    </span>
  );
}

function CopyButton({ text, label, onToast, disabled }: { text: string; label: string; onToast: InspectorProps["onToast"]; disabled?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copy-inline"
      disabled={disabled || !text}
      title={label}
      aria-label={label}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          onToast("success", "Copied", label);
          window.setTimeout(() => setCopied(false), 1500);
        } else {
          onToast("error", "Copy failed", "Select the text and copy it manually.");
        }
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

function ago(iso: string | undefined, now: number): string {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "—";
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ago`;
}

function useTicker(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

function PropRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="prop-row">
      <span className="prop-key">{label}</span>
      <div className="prop-val">{children}</div>
    </div>
  );
}

function EmptyState({ icon, title, children }: { icon: React.ReactNode; title: string; children?: React.ReactNode }) {
  return (
    <div className="inspector-empty">
      <span className="inspector-empty-icon">{icon}</span>
      <strong>{title}</strong>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

export function Inspector({
  open,
  onClose,
  thread,
  config,
  tab,
  onTabChange,
  selectedRunId,
  onSelectRun,
  logNonce,
  onToast,
}: InspectorProps) {
  const runs = thread?.runs ?? [];
  const latestRun = runs.length ? runs[runs.length - 1] : undefined;
  const run = (selectedRunId ? runs.find((item) => item.id === selectedRunId) : undefined) ?? latestRun;
  const runIndex = run ? runs.findIndex((item) => item.id === run.id) : -1;
  const active = isActiveState(run?.state);
  const now = useTicker(active || tab === "log");
  const isMac = isMacPlatform();

  // ----- Log tab state -----
  const [logState, setLogState] = useState<{ runId: string; log: string; available: boolean } | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const loadLog = useCallback(async (runId: string) => {
    const seq = ++requestSeq.current;
    setLogLoading(true);
    setLogError(null);
    try {
      const response = await api.runLog(runId);
      if (seq !== requestSeq.current) return;
      setLogState({ runId, log: response.log || "", available: Boolean(response.logAvailable) });
    } catch (error) {
      if (seq !== requestSeq.current) return;
      setLogError(error instanceof Error ? error.message : "Could not load the log.");
    } finally {
      if (seq === requestSeq.current) setLogLoading(false);
    }
  }, []);

  const runId = run?.id;
  useEffect(() => {
    if (!open || tab !== "log" || !runId) return;
    void loadLog(runId);
  }, [open, tab, runId, logNonce, loadLog]);

  useEffect(() => {
    if (!open) return;
    setLogState((prev) => (prev && prev.runId !== runId ? null : prev));
    setLogError(null);
  }, [open, runId]);

  const currentLog = run && logState?.runId === run.id ? logState : null;
  const logLines = useMemo(() => (currentLog?.log ? currentLog.log.replace(/\r\n/gu, "\n").split("\n") : []), [currentLog?.log]);

  // ----- Derived run details -----
  const usage = useMemo(() => aggregateUsage(run?.events ?? []), [run?.events]);
  const startMs = run?.startedAt ? Date.parse(run.startedAt) : undefined;
  const finishedMs = run?.finishedAt ? Date.parse(run.finishedAt) : undefined;
  const durationMs =
    run?.durationMs ??
    (startMs !== undefined && finishedMs !== undefined && !Number.isNaN(startMs) && !Number.isNaN(finishedMs)
      ? Math.max(0, finishedMs - startMs)
      : undefined);
  const liveElapsedMs = startMs !== undefined && active && !Number.isNaN(startMs) ? Math.max(0, (finishedMs ?? now) - startMs) : undefined;
  const modelId = run ? run.modelUsed || run.activeModel || (run.modelMode === "exact" ? run.model : undefined) : undefined;
  const modelName = modelId
    ? modelDisplayName(config.models, modelId, modelId)
    : run?.modelMode === "exact"
      ? modelDisplayName(config.models, run.model, run.model)
      : "Auto (fallback chain)";
  const ghUrl = safeExternalUrl(run?.githubRunUrl);
  const prUrl = safeExternalUrl(run?.pr);

  return (
    <aside className={cx("inspector", open && "is-open")} aria-label="Inspector">
      <div className="inspector-head">
        <div className="inspector-title">
          <PanelRight size={16} />
          <span>Inspector</span>
        </div>
        <button type="button" className="icon-btn sm" onClick={onClose} aria-label="Close inspector" title="Close inspector">
          <X size={17} />
        </button>
      </div>

      <div className="inspector-tabs" role="tablist" aria-label="Inspector views">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "overview"}
          className={cx("inspector-tab", tab === "overview" && "is-active")}
          onClick={() => onTabChange("overview")}
        >
          <LayoutDashboard size={14} />
          Overview
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "log"}
          className={cx("inspector-tab", tab === "log" && "is-active")}
          onClick={() => onTabChange("log")}
        >
          <ScrollText size={14} />
          Log
          {run?.logAvailable ? <span className="tab-dot" aria-hidden="true" /> : null}
        </button>
      </div>

      <div className="inspector-body">
        {tab === "overview" ? (
          !thread || !run ? (
            <EmptyState icon={<PanelRight size={20} />} title="Nothing selected">
              Start or open a session to inspect its runs, model, token usage and raw runner log here.
              <span className="shortcut-block">
                <span>
                  <kbd>{isMac ? "⌥N" : "Alt N"}</kbd> New session
                </span>
                <span>
                  <kbd>{isMac ? "⌘K" : "Ctrl K"}</kbd> Command palette
                </span>
                <span>
                  <kbd>Enter</kbd> Send message
                </span>
                <span>
                  <kbd>Shift</kbd> + <kbd>Enter</kbd> New line
                </span>
              </span>
            </EmptyState>
          ) : (
            <>
              <section className="inspector-section">
                <h3 className="section-title">Session</h3>
                <div className="session-card">
                  <div className="session-card-title" dir="auto">
                    {thread.title}
                  </div>
                  <div className="session-card-meta">
                    <span>
                      <FolderGit2 size={12} />
                      {thread.repo || thread.settings.repo}
                    </span>
                    <span>
                      <GitBranch size={12} />
                      {thread.settings.ref}
                    </span>
                    <span>
                      <Hammer size={12} />
                      {thread.settings.agent === "plan" ? "Plan · read-only" : "Build · edits files"}
                    </span>
                  </div>
                </div>
              </section>

              <section className="inspector-section">
                <div className="section-head">
                  <h3 className="section-title">Run</h3>
                  {runs.length > 1 ? (
                    <select
                      className="run-select"
                      value={run.id}
                      onChange={(event) => onSelectRun(event.target.value)}
                      aria-label="Inspect run"
                    >
                      {runs.map((item, index) => (
                        <option key={item.id} value={item.id}>
                          #{index + 1} · {STATE_TEXT[item.state]} · {formatDateTime(item.createdAt)}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>

                <div className="prop-list">
                  <PropRow label="State">
                    <StateBadge state={run.state} />
                    {run.cancelRequested && active ? <span className="prop-note">Cancelling…</span> : null}
                  </PropRow>
                  <PropRow label="Model">
                    <div className="prop-stack">
                      <span className="prop-strong">{modelName}</span>
                      {modelId ? (
                        <span className="prop-mono" title={modelId}>
                          {modelId}
                        </span>
                      ) : (
                        <span className="prop-mono">{run.settings.modelMode === "auto" ? "First model that answers" : run.model}</span>
                      )}
                    </div>
                  </PropRow>
                  <PropRow label="Duration">
                    {active && liveElapsedMs !== undefined ? (
                      <span className="prop-inline">
                        <LoaderCircle size={12} className="spin" />
                        {formatTimer(liveElapsedMs)}
                        <span className="prop-note">running</span>
                      </span>
                    ) : (
                      <span>{formatDuration(durationMs)}</span>
                    )}
                  </PropRow>
                  <PropRow label="Started">
                    <span title={formatFullDateTime(run.startedAt || run.createdAt)}>{formatDateTime(run.startedAt || run.createdAt)}</span>
                  </PropRow>
                  {run.finishedAt ? (
                    <PropRow label="Finished">
                      <span title={formatFullDateTime(run.finishedAt)}>{formatDateTime(run.finishedAt)}</span>
                    </PropRow>
                  ) : null}
                  {active ? (
                    <PropRow label="Heartbeat">
                      <span className="prop-inline">
                        <Activity size={12} />
                        {run.lastHeartbeatAt ? ago(run.lastHeartbeatAt, now) : "Waiting for the runner…"}
                      </span>
                    </PropRow>
                  ) : null}
                  <PropRow label="GitHub run">
                    {ghUrl ? (
                      <a className="prop-link" href={ghUrl} target="_blank" rel="noopener noreferrer">
                        <GitHubIcon size={13} />
                        Actions run #{run.githubRunId || "—"}
                        <ExternalLink size={11} />
                      </a>
                    ) : (
                      <span className="prop-note">{active ? "Waiting for the runner to check in…" : "—"}</span>
                    )}
                  </PropRow>
                  {run.branch ? (
                    <PropRow label="Branch">
                      <span className="prop-inline prop-branch">
                        <GitBranch size={12} />
                        <code title={run.branch}>{run.branch}</code>
                        <CopyButton text={run.branch} label="Branch name" onToast={onToast} />
                      </span>
                    </PropRow>
                  ) : null}
                  {prUrl ? (
                    <PropRow label="Pull request">
                      <a className="prop-link" href={prUrl} target="_blank" rel="noopener noreferrer">
                        <GitPullRequest size={13} />
                        Open pull request
                        <ExternalLink size={11} />
                      </a>
                    </PropRow>
                  ) : null}
                  <PropRow label="Agent session">
                    {run.sessionId ? (
                      <span className="prop-inline prop-branch">
                        <code title={run.sessionId}>{run.sessionId}</code>
                        <CopyButton text={run.sessionId} label="Agent session id" onToast={onToast} />
                      </span>
                    ) : (
                      <span className="prop-note">Assigned by OpenCode when it starts</span>
                    )}
                  </PropRow>
                  <PropRow label="Events">
                    <span>
                      {(run.eventCount ?? run.events.length).toLocaleString("en-US")}
                      {run.eventsTruncated ? <span className="prop-note"> · truncated</span> : null}
                    </span>
                  </PropRow>
                  {run.transcriptBytes !== undefined ? (
                    <PropRow label="Transcript">
                      <span>{formatBytes(run.transcriptBytes)}</span>
                    </PropRow>
                  ) : null}
                  {run.error ? (
                    <PropRow label="Error">
                      <span className="prop-error" dir="auto">
                        {run.error}
                      </span>
                    </PropRow>
                  ) : null}
                </div>
              </section>

              <section className="inspector-section">
                <h3 className="section-title">Usage</h3>
                <div className="usage-grid">
                  <div className="usage-card">
                    <span className="usage-icon">
                      <Activity size={14} />
                    </span>
                    <span className="usage-value">{usage.steps.toLocaleString("en-US")}</span>
                    <span className="usage-label">Steps</span>
                  </div>
                  <div className="usage-card">
                    <span className="usage-icon">
                      <Wrench size={14} />
                    </span>
                    <span className="usage-value">{usage.tools.toLocaleString("en-US")}</span>
                    <span className="usage-label">Tool calls</span>
                  </div>
                  <div className="usage-card">
                    <span className="usage-icon">
                      <Hash size={14} />
                    </span>
                    <span className="usage-value">{formatTokens(usage.tokens)}</span>
                    <span className="usage-label">Tokens</span>
                  </div>
                  <div className="usage-card">
                    <span className="usage-icon">
                      <Coins size={14} />
                    </span>
                    <span className="usage-value">{formatCost(usage.cost)}</span>
                    <span className="usage-label">Cost</span>
                  </div>
                </div>
                {usage.tokens > 0 ? (
                  <div className="usage-breakdown">
                    <span>in {formatTokens(usage.input)}</span>
                    <span>out {formatTokens(usage.output)}</span>
                    {usage.reasoning > 0 ? <span>reasoning {formatTokens(usage.reasoning)}</span> : null}
                    {usage.cacheRead + usage.cacheWrite > 0 ? <span>cache {formatTokens(usage.cacheRead + usage.cacheWrite)}</span> : null}
                  </div>
                ) : null}
              </section>

              {run.attempts && run.attempts.length > 0 ? (
                <section className="inspector-section">
                  <h3 className="section-title">
                    Model attempts <span className="section-count">{run.attempts.length}</span>
                  </h3>
                  <div className="attempt-list">
                    {run.attempts.map((attempt, index) => (
                      <div className="attempt-item" key={`${attempt.model}-${index}`}>
                        <span className={cx("attempt-dot", attempt.outcome === "answered" ? "is-ok" : "is-bad")} />
                        <code title={attempt.model}>{attempt.model}</code>
                        <span className={cx("attempt-outcome", attempt.outcome === "answered" ? "is-ok" : "is-bad")}>
                          {attempt.outcome}
                        </span>
                        {attempt.waitMin ? <span className="attempt-wait">{attempt.waitMin}m</span> : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {runs.length > 1 ? (
                <section className="inspector-section">
                  <h3 className="section-title">
                    Run history <span className="section-count">{runs.length}</span>
                  </h3>
                  <div className="run-history">
                    {runs
                      .map((item, index) => ({ item, index }))
                      .reverse()
                      .map(({ item, index }) => (
                        <button
                          type="button"
                          key={item.id}
                          className={cx("history-item", item.id === run.id && "is-active")}
                          onClick={() => onSelectRun(item.id)}
                        >
                          <span className="history-index">#{index + 1}</span>
                          <StateBadge state={item.state} />
                          <span className="history-time">{formatRelativeTime(item.createdAt)}</span>
                          <span className="history-duration">{formatDuration(item.durationMs)}</span>
                        </button>
                      ))}
                  </div>
                </section>
              ) : null}
            </>
          )
        ) : !run || !thread ? (
          <EmptyState icon={<ScrollText size={20} />} title="No run selected">
            Start a run to capture its raw GitHub Actions log. Logs are uploaded to the panel when the runner finishes.
          </EmptyState>
        ) : (
          <div className="log-pane">
            <div className="log-toolbar">
              <div className="log-toolbar-title">
                <Terminal size={14} />
                <span>
                  Run #{runIndex + 1} · {STATE_TEXT[run.state]}
                </span>
                {currentLog?.log ? <span className="log-meta">{formatBytes(currentLog.log.length)} · {logLines.length} lines</span> : null}
              </div>
              <div className="log-toolbar-actions">
                <button
                  type="button"
                  className="icon-btn sm"
                  onClick={() => currentLog?.log && void (async () => {
                    if (await copyText(currentLog.log)) onToast("success", "Copied", "Raw log copied to the clipboard.");
                    else onToast("error", "Copy failed", "Select the log text and copy it manually.");
                  })()}
                  disabled={!currentLog?.log}
                  title="Copy log"
                  aria-label="Copy log"
                >
                  <Copy size={14} />
                </button>
                <button
                  type="button"
                  className="icon-btn sm"
                  onClick={() => void loadLog(run.id)}
                  disabled={logLoading}
                  title="Refresh log"
                  aria-label="Refresh log"
                >
                  <RefreshCw size={14} className={logLoading ? "spin" : undefined} />
                </button>
              </div>
            </div>

            {logError ? (
              <div className="log-error">
                <CircleX size={16} />
                <div>
                  <strong>Could not load the log</strong>
                  <p>{logError}</p>
                  <button type="button" className="btn-ghost" onClick={() => void loadLog(run.id)}>
                    Try again
                  </button>
                </div>
              </div>
            ) : logLoading && !currentLog ? (
              <div className="log-skeleton" aria-hidden="true">
                <span />
                <span />
                <span />
                <span />
                <span />
                <span />
              </div>
            ) : currentLog?.log ? (
              <div className="log-view" role="log" aria-label="Raw runner log">
                {logLines.map((line, index) => (
                  <div className="log-line" key={index}>
                    <span className="log-no">{index + 1}</span>
                    <span className="log-text">{line || " "}</span>
                  </div>
                ))}
              </div>
            ) : active || run.state === "queued" ? (
              <div className="log-empty">
                <span className="log-empty-icon">
                  <LoaderCircle size={18} className="spin" />
                </span>
                <strong>The raw runner log arrives when the run finishes.</strong>
                <p>While OpenCode works, its thinking, tool calls and messages stream live in the chat. The runner uploads its log at the end.</p>
              </div>
            ) : (
              <div className="log-empty">
                <span className="log-empty-icon">
                  <FileText size={18} />
                </span>
                <strong>No raw log was captured for this run.</strong>
                <p>The workflow uploads the last 400 KB of its private log when the panel is configured. This run did not report one.</p>
                {!run.logAvailable ? (
                  <span className="log-empty-hint">
                    <Timer size={12} /> Events and the final report are still available in the Overview and chat.
                  </span>
                ) : null}
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
