import { useEffect, useMemo, useState, type ComponentType } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  FilePen,
  FilePlus,
  FileText,
  FolderSearch,
  Globe,
  ListTodo,
  LoaderCircle,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import type { ToolBlock } from "../lib/events";
import { copyText, cx, formatDuration } from "../lib/utils";

type ToolStatus = "pending" | "running" | "completed" | "error";

interface IconProps {
  size?: number;
  className?: string;
}

interface ToolMeta {
  kind: string;
  label: string;
  Icon: ComponentType<IconProps>;
}

const KINDS: Array<{ test: RegExp; meta: ToolMeta }> = [
  { test: /^(read|read_file|view|cat)$/u, meta: { kind: "read", label: "Read", Icon: FileText } },
  { test: /^(edit|edit_file|patch|apply_patch|multiedit|replace)$/u, meta: { kind: "edit", label: "Edit", Icon: FilePen } },
  { test: /^(write|write_file|create|create_file)$/u, meta: { kind: "write", label: "Write", Icon: FilePlus } },
  { test: /^(bash|shell|exec|execute|command|terminal)$/u, meta: { kind: "bash", label: "Bash", Icon: Terminal } },
  { test: /^(webfetch|web_fetch|fetch|web_search|websearch)$/u, meta: { kind: "webfetch", label: "Web fetch", Icon: Globe } },
  { test: /^(grep|ripgrep|search)$/u, meta: { kind: "grep", label: "Grep", Icon: Search } },
  { test: /^(glob|list|ls|find|list_dir)$/u, meta: { kind: "glob", label: "Glob", Icon: FolderSearch } },
  { test: /^todo/u, meta: { kind: "todo", label: "Todo", Icon: ListTodo } },
  { test: /^(task|agent|subagent)$/u, meta: { kind: "task", label: "Task", Icon: Bot } },
];

export function toolMeta(name: string): ToolMeta {
  const clean = name.trim().toLowerCase().replace(/^tool[.:]/u, "");
  for (const entry of KINDS) {
    if (entry.test.test(clean)) return entry.meta;
  }
  const label = clean ? clean.charAt(0).toUpperCase() + clean.slice(1) : "Tool";
  return { kind: "other", label, Icon: Wrench };
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toolStatus(state: Record<string, any>, part: Record<string, any>): ToolStatus {
  const raw = String(state.status ?? part.status ?? "").toLowerCase();
  if (["completed", "complete", "done", "success", "succeeded"].includes(raw)) return "completed";
  if (["error", "failed", "failure"].includes(raw)) return "error";
  if (["running", "in_progress", "started"].includes(raw)) return "running";
  if (raw === "pending" || raw === "queued") return "pending";
  if (state.error ?? part.error) return "error";
  if (state.output !== undefined || part.output !== undefined) return "completed";
  return "pending";
}

function compactCommand(value: string): string {
  const firstLine = value.split(/\r?\n/u)[0] ?? value;
  return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
}

function toolSubtitle(kind: string, state: Record<string, any>, input: Record<string, any>): string {
  const title = str(state.title);
  const filePath = str(input.filePath) || str(input.file_path) || str(input.path) || str(input.file);
  const pattern = str(input.pattern);
  const url = str(input.url);
  const command = str(input.command);
  const description = str(input.description);

  switch (kind) {
    case "read":
    case "edit":
    case "write":
      return title || filePath;
    case "bash":
      return title || description || (command ? compactCommand(command) : "");
    case "grep":
      return pattern ? `${pattern}${filePath ? ` in ${filePath}` : ""}` : title || pattern;
    case "glob":
      return pattern || title || filePath;
    case "webfetch":
      return url || title;
    case "todo": {
      const todos = Array.isArray(input.todos) ? input.todos.length : undefined;
      return title || (todos !== undefined ? `${todos} item${todos === 1 ? "" : "s"}` : "");
    }
    default:
      return title || description || filePath || pattern || url || (command ? compactCommand(command) : "");
  }
}

export function extractDiff(state: Record<string, any>): string | undefined {
  const metadata = asRecord(state.metadata);
  const nested = asRecord(metadata?.metadata);
  const candidates: unknown[] = [
    nested?.diff,
    nested?.patch,
    metadata?.diff,
    metadata?.patch,
    asRecord(metadata?.filediff)?.diff,
    asRecord(nested?.filediff)?.diff,
    asRecord(metadata?.file)?.diff,
    state.diff,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate;
  }
  const files = metadata?.filediff ?? nested?.filediff ?? metadata?.files;
  if (Array.isArray(files)) {
    const diffs = files
      .map((file) => (typeof file === "string" ? file : str(asRecord(file)?.diff) || str(asRecord(file)?.patch)))
      .filter(Boolean);
    if (diffs.length) return diffs.join("\n");
  }
  return undefined;
}

type DiffRowKind = "file" | "hunk" | "add" | "del" | "ctx" | "meta";

interface DiffRow {
  kind: DiffRowKind;
  text: string;
  oldNo?: number;
  newNo?: number;
}

function diffDisplayPath(raw: string): string {
  const clean = raw.replace(/\t.*$/u, "").trim();
  return clean.replace(/^[ab]\//u, "").replace(/^"|"$/gu, "");
}

function parseDiff(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldNo: number | undefined;
  let newNo: number | undefined;
  let lastFile: string | undefined;

  for (const line of diff.replace(/\r\n/gu, "\n").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = / b\/(.+)$/u.exec(line);
      const path = diffDisplayPath(match ? match[1] : line.slice("diff --git ".length));
      rows.push({ kind: "file", text: path });
      lastFile = path;
      oldNo = undefined;
      newNo = undefined;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const rawPath = line.slice(4).trim();
      if (rawPath && !rawPath.startsWith("/dev/null")) {
        const path = diffDisplayPath(rawPath);
        if (path && path !== lastFile) {
          rows.push({ kind: "file", text: path });
          lastFile = path;
          oldNo = undefined;
          newNo = undefined;
        }
      }
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1), newNo });
      if (newNo !== undefined) newNo += 1;
      continue;
    }
    if (line.startsWith("-")) {
      rows.push({ kind: "del", text: line.slice(1), oldNo });
      if (oldNo !== undefined) oldNo += 1;
      continue;
    }
    if (line.startsWith("\\")) {
      rows.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("index ")) continue;
    if (/^(new file mode|deleted file mode|old mode|new mode|rename from|rename to|similarity index|Binary files)/u.test(line)) {
      rows.push({ kind: "meta", text: line });
      continue;
    }
    rows.push({ kind: "ctx", text: line.startsWith(" ") ? line.slice(1) : line, oldNo, newNo });
    if (oldNo !== undefined) oldNo += 1;
    if (newNo !== undefined) newNo += 1;
  }
  return rows;
}

function CopyMini({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copy-mini"
      title={label}
      aria-label={label}
      onClick={async () => {
        if (await copyText(text)) {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        }
      }}
    >
      {copied ? <Check size={12} /> : <Copy size={12} />}
      <span>{copied ? "Copied" : "Copy"}</span>
    </button>
  );
}

function DiffView({ diff }: { diff: string }) {
  const rows = useMemo(() => parseDiff(diff), [diff]);
  return (
    <div className="diff-view" role="table" aria-label="Diff">
      {rows.map((row, index) => {
        if (row.kind === "file") {
          return (
            <div className="diff-row diff-file" role="row" key={index}>
              <FilePen size={13} />
              <span>{row.text}</span>
            </div>
          );
        }
        if (row.kind === "hunk") {
          return (
            <div className="diff-row diff-hunk" role="row" key={index}>
              <span className="diff-code">{row.text}</span>
            </div>
          );
        }
        if (row.kind === "meta") {
          return (
            <div className="diff-row diff-meta" role="row" key={index}>
              <span className="diff-code">{row.text}</span>
            </div>
          );
        }
        const mark = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
        return (
          <div className={cx("diff-row", `diff-${row.kind}`)} role="row" key={index}>
            <span className="diff-no diff-no-old">{row.oldNo ?? ""}</span>
            <span className="diff-no diff-no-new">{row.newNo ?? ""}</span>
            <span className="diff-mark">{mark}</span>
            <span className="diff-code">{row.text || " "}</span>
          </div>
        );
      })}
    </div>
  );
}

function primitive(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.output === "string") return record.output;
    if (typeof record.text === "string") return record.text;
    if (typeof record.content === "string") return record.content;
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

const HIDDEN_INPUT_KEYS = new Set(["oldString", "newString", "old_string", "new_string", "content", "patch", "diff"]);

function InputSection({ kind, input, hasDiff }: { kind: string; input: Record<string, any>; hasDiff: boolean }) {
  const command = kind === "bash" ? str(input.command) : "";
  const keys = Object.keys(input).filter((key) => {
    if (hasDiff && HIDDEN_INPUT_KEYS.has(key)) return false;
    if (command && (key === "command" || key === "description")) return false;
    if (kind === "todo" && key === "todos") return false;
    const value = input[key];
    return value !== undefined && value !== "";
  });

  if (command) {
    return (
      <div className="tool-section">
        <div className="tool-section-head">
          <span>Command</span>
          <CopyMini text={command} label="Copy command" />
        </div>
        <pre className="tool-pre tool-command">
          <span className="tool-prompt">$</span> {command}
        </pre>
      </div>
    );
  }
  if (!keys.length) return null;
  const simple = keys.length <= 4 && keys.every((key) => primitive(input[key]));
  return (
    <div className="tool-section">
      <div className="tool-section-head">
        <span>Input</span>
      </div>
      {simple ? (
        <div className="tool-kv">
          {keys.map((key) => (
            <div className="tool-kv-row" key={key}>
              <span className="tool-kv-key">{key}</span>
              <span className="tool-kv-value">{String(input[key])}</span>
            </div>
          ))}
        </div>
      ) : (
        <pre className="tool-pre">{JSON.stringify(input, null, 2)}</pre>
      )}
    </div>
  );
}

function useLiveNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export function ToolCard({ block }: { block: ToolBlock }) {
  const part = block.part;
  const state = (asRecord(part.state) ?? {}) as Record<string, any>;
  const input = (asRecord(state.input) ?? asRecord(part.input) ?? {}) as Record<string, any>;
  const status = toolStatus(state, part);
  const active = status === "pending" || status === "running";
  const diff = useMemo(() => extractDiff(state), [state]);
  const meta = useMemo(() => toolMeta(block.toolName), [block.toolName]);
  const subtitle = toolSubtitle(meta.kind, state, input);
  const outputText = textOf(state.output ?? state.result ?? part.output);
  const errorValue = state.error ?? part.error;
  const errorText = errorValue === undefined || errorValue === null ? "" : textOf(errorValue);
  const hasInput = Object.keys(input).length > 0;
  const hasBody = Boolean(hasInput || diff || outputText || errorText);

  const [open, setOpen] = useState<boolean>(() => Boolean(diff) || status === "error" || status !== "completed");
  const now = useLiveNow(active);

  const start = typeof state.time?.start === "number" ? state.time.start : undefined;
  const end = typeof state.time?.end === "number" ? state.time.end : undefined;
  let duration: number | undefined;
  if (start !== undefined) {
    if (end !== undefined) duration = Math.max(0, end - start);
    else if (active) duration = Math.max(0, now - start);
  }

  const Icon = meta.Icon;

  return (
    <div className={cx("tool-card", `tool-${status}`, open && "is-open", meta.kind === "edit" || meta.kind === "write" ? "has-diff" : "")}>
      <button
        type="button"
        className="tool-head"
        onClick={() => hasBody && setOpen((value) => !value)}
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
      >
        <span className="tool-icon">
          <Icon size={15} />
        </span>
        <span className="tool-heading">
          <span className="tool-name">{meta.label}</span>
          {subtitle ? (
            <span className="tool-subtitle" title={subtitle}>
              {subtitle}
            </span>
          ) : null}
        </span>
        <span className="tool-meta">
          {duration !== undefined ? <span className="tool-duration">{formatDuration(duration)}</span> : null}
          <span className={cx("tool-status", `is-${status}`)} aria-label={status}>
            {status === "completed" ? (
              <Check size={14} />
            ) : status === "error" ? (
              <X size={14} />
            ) : (
              <LoaderCircle size={14} className="spin" />
            )}
          </span>
          {hasBody ? <ChevronDown size={15} className="tool-chevron" /> : null}
        </span>
      </button>
      {open && hasBody ? (
        <div className="tool-body">
          <InputSection kind={meta.kind} input={input} hasDiff={Boolean(diff)} />
          {diff ? (
            <div className="tool-section">
              <div className="tool-section-head">
                <span>Changes</span>
                <CopyMini text={diff} label="Copy diff" />
              </div>
              <div className="diff-scroll">
                <DiffView diff={diff} />
              </div>
            </div>
          ) : null}
          {outputText ? (
            <div className="tool-section">
              <div className="tool-section-head">
                <span>Output</span>
                <CopyMini text={outputText} label="Copy output" />
              </div>
              <pre className="tool-pre tool-output">{outputText}</pre>
            </div>
          ) : null}
          {errorText ? (
            <div className="tool-error">
              <CircleAlert size={15} />
              <pre>{errorText}</pre>
            </div>
          ) : null}
          {active && !diff && !outputText && !errorText ? (
            <div className="tool-waiting">
              <LoaderCircle size={14} className="spin" />
              <span>{status === "pending" ? "Waiting to start…" : "Running…"}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
