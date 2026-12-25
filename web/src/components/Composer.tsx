import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUp,
  Bot,
  ChevronDown,
  ClipboardList,
  Cpu,
  FolderGit2,
  GitBranch,
  Hammer,
  LoaderCircle,
  Smartphone,
  Square,
} from "lucide-react";
import type { PanelConfig, RunSettings, RunSummary } from "@shared/types";
import { cx } from "../lib/utils";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  onCancel: () => void;
  settings: RunSettings;
  onSettingsChange: (next: RunSettings) => void;
  config: PanelConfig;
  activeRun?: RunSummary;
  sending: boolean;
  cancelling: boolean;
  variant?: "welcome" | "chat";
  focusTick?: number;
}

const REF_PATTERN = /^[A-Za-z0-9._/-]{1,120}$/u;

export function Composer({
  value,
  onChange,
  onSend,
  onCancel,
  settings,
  onSettingsChange,
  config,
  activeRun,
  sending,
  cancelling,
  variant = "chat",
  focusTick = 0,
}: ComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [refDraft, setRefDraft] = useState(settings.ref);

  useEffect(() => {
    setRefDraft(settings.ref);
  }, [settings.ref]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 52), 220)}px`;
  }, [value]);

  useEffect(() => {
    if (variant === "welcome" && window.matchMedia?.("(min-width: 820px)").matches) {
      textareaRef.current?.focus();
    }
  }, [variant]);

  useEffect(() => {
    if (focusTick <= 0) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [focusTick]);

  const trimmed = value.trim();
  const chars = Array.from(trimmed).length;
  const bytes = new TextEncoder().encode(trimmed).length;
  const tooLong = chars > config.limits.messageChars || bytes > config.limits.messageBytes;
  const showCount = chars > config.limits.messageChars * 0.75 || tooLong;
  const empty = trimmed.length === 0;
  const running = Boolean(activeRun);
  const stopping = cancelling || Boolean(activeRun?.cancelRequested);
  const canSend = !empty && !tooLong && !sending && !running;

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (composingRef.current || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (canSend) onSend();
  };

  const update = (patch: Partial<RunSettings>) => onSettingsChange({ ...settings, ...patch });

  const modelValue = settings.modelMode === "auto" ? "auto" : `exact:${settings.model}`;
  const refInvalid = refDraft.trim().length > 0 && (!REF_PATTERN.test(refDraft.trim()) || refDraft.includes(".."));

  const commitRef = () => {
    const next = refDraft.trim();
    if (!next || next.includes("..") || !REF_PATTERN.test(next)) {
      setRefDraft(config.defaultRef);
      update({ ref: config.defaultRef });
      return;
    }
    setRefDraft(next);
    if (next !== settings.ref) update({ ref: next });
  };

  const agentLabel = config.agents.find((item) => item.id === settings.agent)?.label ?? (settings.agent === "plan" ? "Plan" : "Build");
  const agentDescription = config.agents.find((item) => item.id === settings.agent)?.description ?? "";

  return (
    <div className={cx("composer", `composer-${variant}`)}>
      <div className={cx("composer-card", running && "is-running", tooLong && "is-invalid")}>
        <textarea
          ref={textareaRef}
          className="composer-input"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          placeholder={running ? "Running… draft your next message here" : "Ask OpenCode to build, fix, or explain anything…"}
          rows={1}
          dir="auto"
          spellCheck
          aria-label="Message OpenCode"
        />

        <div className="composer-toolbar">
          <div className="composer-selects">
            <label className="pill-select" title="Target repository">
              <FolderGit2 size={14} />
              <select
                value={settings.repo}
                onChange={(event) => update({ repo: event.target.value })}
                aria-label="Target repository"
              >
                {config.repos.map((repo) => (
                  <option key={repo} value={repo}>
                    {repo}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="pill-chevron" />
            </label>

            <label className={cx("pill-input", refInvalid && "is-invalid")} title={refInvalid ? "Branch names can use letters, numbers, dot, dash, slash and underscore." : "Base branch to start from"}>
              <GitBranch size={14} />
              <input
                value={refDraft}
                onChange={(event) => setRefDraft(event.target.value.replace(/\s+/gu, ""))}
                onBlur={commitRef}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.blur();
                  }
                }}
                aria-label="Base branch"
                spellCheck={false}
                autoComplete="off"
                maxLength={120}
              />
            </label>

            <button
              type="button"
              className={cx("pill-toggle", settings.agent === "plan" && "is-plan")}
              onClick={() => update({ agent: settings.agent === "build" ? "plan" : "build" })}
              title={`${agentLabel}: ${agentDescription} Click to switch to ${settings.agent === "build" ? "Plan (read-only)" : "Build (edits files)"}.`}
            >
              {settings.agent === "plan" ? <ClipboardList size={14} /> : <Hammer size={14} />}
              <span>{agentLabel}</span>
            </button>

            <label
              className={cx("pill-select pill-model", settings.modelMode === "exact" && "is-exact")}
              title={
                settings.modelMode === "exact"
                  ? "Exact model — no fallback; the run fails if this model refuses."
                  : `Auto — tries these models in order until one answers (${config.autoModels.length} in the fallback chain).`
              }
            >
              {settings.modelMode === "exact" ? <Cpu size={14} /> : <Bot size={14} />}
              <select
                value={modelValue}
                onChange={(event) => {
                  const next = event.target.value;
                  if (next === "auto") {
                    update({ modelMode: "auto", model: config.defaultModel });
                  } else if (next.startsWith("exact:")) {
                    update({ modelMode: "exact", model: next.slice("exact:".length) });
                  }
                }}
                aria-label="Model"
              >
                <option value="auto">Auto · fallback chain ({config.autoModels.length})</option>
                {config.models.map((model) => (
                  <option key={model.id} value={`exact:${model.id}`}>
                    {model.label} · exact
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="pill-chevron" />
            </label>

            <button
              type="button"
              className={cx("pill-toggle", settings.android && "is-on")}
              onClick={() => update({ android: !settings.android })}
              aria-pressed={settings.android}
              title="Install the Android SDK, boot an emulator and attach the mobile MCP server (~3 min)"
            >
              <Smartphone size={14} />
              <span>Android</span>
            </button>
          </div>

          <div className="composer-actions">
            {showCount ? (
              <span className={cx("char-count", tooLong && "is-over")} title="Message length">
                {chars.toLocaleString("en-US")}/{config.limits.messageChars.toLocaleString("en-US")}
              </span>
            ) : null}
            {running ? (
              <button
                type="button"
                className="stop-btn"
                onClick={onCancel}
                disabled={stopping}
                title="Stop the active run"
              >
                {stopping ? <LoaderCircle size={14} className="spin" /> : <Square size={13} fill="currentColor" />}
                <span>{stopping ? "Stopping" : "Stop"}</span>
              </button>
            ) : (
              <button
                type="button"
                className="send-btn"
                onClick={onSend}
                disabled={!canSend}
                title={tooLong ? "Message is too long" : "Send (Enter)"}
                aria-label="Send message"
              >
                {sending ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={18} />}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="composer-note">
        <span className="composer-note-mode">
          {config.bridgeMode === "mock"
            ? "Demo mode — runs are simulated locally, no GitHub Actions job is started."
            : `Runs on GitHub Actions${config.hostRepoLabel ? ` (${config.hostRepoLabel})` : ""} and streams back here.`}
        </span>
        <span className="composer-note-keys">
          <kbd>Enter</kbd> send
          <span className="dot">·</span>
          <kbd>Shift</kbd>+<kbd>Enter</kbd> new line
        </span>
      </div>
    </div>
  );
}
