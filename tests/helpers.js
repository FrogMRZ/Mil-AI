// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PACKAGE = path.join(__dirname, "..", "dist", "claude-code");

/** A private register and project for one test. */
function sandbox(t, config) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "mil-ai-test-"));
  const home = path.join(folder, "home");
  const project = path.join(folder, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
  if (config) fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
  const box = { folder, home, project, close: () => {} };
  t.after(() => {
    box.close();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return box;
}

function node(args, { home, project, input, env }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: project, env: { ...process.env, CLAUDE_PROJECT_DIR: "", CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "", MIL_AI_HOME: home, GROK_HOOK_EVENT: "", GROK_SUBAGENTS_MAX_DEPTH: "", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(input || "");
  });
}

/** Runs the installed hook exactly as Claude Code does: JSON in, JSON out. */
async function hook(box, name, fields = {}, env) {
  const input = { hook_event_name: name, session_id: "s1", cwd: box.project, ...fields };
  const result = await node([path.join(PACKAGE, "hook.js")], { ...box, input: JSON.stringify(input), env });
  if (result.code !== 0 || result.stderr) throw new Error(`hook failed (${result.code}): ${result.stderr}`);
  const output = result.stdout ? JSON.parse(result.stdout) : {};
  const specific = output.hookSpecificOutput || {};
  return { output, denied: specific.permissionDecision === "deny" || output.decision === "block",
    reason: specific.permissionDecisionReason || output.reason || "", context: specific.additionalContext || "", approved: specific.permissionDecision === "allow" };
}

const cli = (box, ...args) => node([path.join(PACKAGE, "core", "cli.js"), ...args], box);
const codeIn = (text) => /code ([GA]-[0-9a-f]+)/.exec(text)[1];

function order(changes = {}) {
  const fields = { "ORDER ID": "task-1", RANK: "Soldier", SUPERIOR: "General", "OVERALL GOAL": "Ship the site.", "YOUR TASK": "Fix the footer.",
    CONTEXT: "See footer.html.", BOUNDARIES: "Only footer.html.", SUBORDINATES: "none", "DONE WHEN": "The test passes.",
    "STOP AND REPORT IF": "The layout must change.", REPORT: "OUTCOME, DONE, EVIDENCE, DECISIONS MADE, PROBLEMS, NEEDED FROM SUPERIOR", ...changes };
  return Object.entries(fields).filter(([, value]) => value !== null).map(([name, value]) => `${name}: ${value}`).join("\n");
}

function report(changes = {}) {
  const fields = { OUTCOME: "completed", DONE: "Footer fixed.", EVIDENCE: "footer.test passes", "DECISIONS MADE": "none", PROBLEMS: "none", "NEEDED FROM SUPERIOR": "nothing", ...changes };
  return Object.entries(fields).map(([name, value]) => `${name}: ${value}`).join("\n");
}

module.exports = { PACKAGE, cli, codeIn, hook, node, order, report, sandbox };
