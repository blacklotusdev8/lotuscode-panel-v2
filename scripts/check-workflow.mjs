#!/usr/bin/env node
// Validates opencode-agent.yml and keeps the root copy and .github/workflows copy byte-identical.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rootFile = path.join(root, "opencode-agent.yml");
const workflowFile = path.join(root, ".github", "workflows", "opencode-agent.yml");
const failures = [];

function check(condition, message) {
  if (!condition) failures.push(message);
}

const rootText = fs.readFileSync(rootFile, "utf8");
check(fs.existsSync(workflowFile), ".github/workflows/opencode-agent.yml is missing");
if (fs.existsSync(workflowFile)) {
  const workflowText = fs.readFileSync(workflowFile, "utf8");
  check(rootText === workflowText, ".github/workflows/opencode-agent.yml differs from the root opencode-agent.yml");
}

let workflow;
try {
  workflow = YAML.parse(rootText);
} catch (error) {
  console.error(`YAML parse failed: ${error.message}`);
  process.exit(1);
}

check(workflow?.name === "opencode-agent", "workflow name must be opencode-agent");
check(Boolean(workflow?.on?.workflow_dispatch), "workflow_dispatch trigger is missing");
check(
  Array.isArray(workflow?.on?.repository_dispatch?.types) && workflow.on.repository_dispatch.types.includes("opencode-request"),
  "repository_dispatch trigger for opencode-request is missing",
);

const inputs = workflow?.on?.workflow_dispatch?.inputs || {};
for (const name of ["request", "repo", "ref", "model", "model_mode", "agent", "android", "telegram_chat", "context", "session", "panel_run", "panel_url"]) {
  check(Object.prototype.hasOwnProperty.call(inputs, name), `workflow_dispatch input "${name}" is missing`);
}

const env = workflow?.env || {};
const envText = JSON.stringify(env);
check(envText.includes("vars.PANEL_URL") && envText.includes("client_payload.panel_url"), "PANEL_BASE should prefer vars.PANEL_URL with a payload fallback");
check(String(env.PANEL_BASE || "").includes("inputs.panel_url"), "PANEL_BASE should accept the workflow_dispatch panel_url input");
check(String(env.PANEL_RUN_ID || "").includes("client_payload.panel_run"), "PANEL_RUN_ID should read client_payload.panel_run");
check(!("REQUEST" in env) && !("PANEL_SECRET" in env), "request text and secrets must not be top-level env values");

const job = workflow?.jobs?.agent;
check(Boolean(job), "jobs.agent is missing");
check(job?.["timeout-minutes"] === 90, "jobs.agent.timeout-minutes should stay 90");
const steps = Array.isArray(job?.steps) ? job.steps : [];
const step = (name) => steps.find((item) => item?.name === name);

const runSteps = steps.filter((item) => typeof item?.run === "string");
for (const item of runSteps) {
  if (item.name === "Summary (metadata only)" || item.name === "Fail if the agent failed") continue;
  const firstLine = item.run.trimStart().split(/\r?\n/u)[0];
  check(
    firstLine === 'exec >> "$RUNNER_TEMP/ci.log" 2>&1',
    `step "${item.name || "(uses)"}" must redirect stdout/stderr to $RUNNER_TEMP/ci.log first`,
  );
}

const start = step("Panel start (silent)");
const startRun = start?.run || "";
check(startRun.includes("/api/status"), "Panel start step must POST /api/status");
check(startRun.includes("github_run_id") && startRun.includes("github_run_url"), "Panel start step must send the GitHub run id and url");
check(startRun.includes("PANEL_RUN_ID") && startRun.includes("PANEL_SECRET"), "Panel start step must require the panel run id and secret");
check(!/set -e/.test(startRun) && /exit 0/.test(startRun), "Panel start step must never fail the job");

const agent = step("Agent");
const agentRun = agent?.run || "";
check(Boolean(agent?.id === "agent"), "Agent step must have id: agent");
check(agentRun.includes('--format json'), "Agent step must call opencode with --format json");
check(agentRun.includes("--thinking"), "Agent step must pass --thinking so reasoning events are emitted");
check(agentRun.includes("/api/heartbeat"), "Agent step must send heartbeats");
check(agentRun.includes("/api/status"), "Agent step must report the active model to the panel");
check(agentRun.includes("/api/events"), "forward.js must POST parsed events to /api/events");
check(agentRun.includes("JSON.parse"), "forward.js must parse NDJSON lines into objects");
check(agentRun.includes("jq -j 'select(.type==\"text\") | .part.text // empty'"), "report extraction must concatenate text deltas with jq -j");
check(agentRun.includes("SESS_ARGS=(--session \"$SESSION_IN\")"), "Agent step must support resuming a session");
check(!/printenv|cat "\$GITHUB_EVENT_PATH"|echo "\$REQUEST"|echo "\$CONTEXT"/.test(agentRun), "Agent step must not echo the request or environment");

const report = step("Panel report (silent)");
const reportRun = report?.run || "";
check(reportRun.includes("/api/report") && reportRun.includes("/api/log"), "Panel report step must POST /api/report and /api/log");
check(reportRun.includes("--rawfile report") && reportRun.includes("--rawfile log"), "Panel report step must build bodies with jq --rawfile");
check(reportRun.includes('--data-binary "@$RUNNER_TEMP/report-body.json"'), "Panel report step must send the report body from a file");
check(reportRun.includes("attempts") && reportRun.includes("github_run_id") && reportRun.includes("github_run_url"), "Panel report step must include attempts and the GitHub run link");
check(!/--arg report "\$\(cat /.test(reportRun), "Panel report step must not pass large payloads on the argv");
check(!/ci-logs\//.test(rootText), "workflow comments/output must not claim logs are committed under ci-logs/");
check(!/raw log are on the private branch|Raw log: on the panel/i.test(rootText), "workflow must not claim raw logs live on a private git branch");

const summary = step("Summary (metadata only)")?.run || "";
check(summary.includes("GITHUB_STEP_SUMMARY"), "summary step must write GITHUB_STEP_SUMMARY");
check(!summary.includes("REQUEST") && !summary.includes("PANEL_SECRET"), "summary step must not reference request text or secrets");

const failStep = step("Fail if the agent failed");
check(failStep?.if === "steps.agent.outputs.rc != '0'", "final step must fail the job when the agent failed");

if (failures.length) {
  console.error("Workflow check failed:");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`Workflow OK: ${steps.length} steps, ${runSteps.length} silent run steps, both copies identical.`);
