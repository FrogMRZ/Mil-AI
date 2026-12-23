// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const { serve } = require("./core/host");

const EVENTS = { PreToolUse: "before", PostToolUse: "after", PreInvocation: "before-model" };
const READERS = new Set(["read_file", "search_web", "list_resources", "read_resource"]);
const WRITERS = new Set(["write_file", "edit_file"]);
const SERVICE = new Set(["research", "browser", "image-generator"]);

/** The last report found in the conversation file, for agents that end without sending one to their superior. */
function lastReport(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8").slice(-400000);
  } catch {
    return "";
  }
  let found = "";
  const visit = (value) => {
    if (typeof value === "string") {
      if (/^\W*OUTCOME\W*:/m.test(value) && /^\W*NEEDED FROM SUPERIOR\W*:/m.test(value) && !/completed \/ partial/.test(value)) found = value;
    } else if (value && typeof value === "object") Object.values(value).forEach(visit);
  };
  for (const line of text.split("\n")) {
    try { visit(JSON.parse(line)); } catch { /* the first line may be cut in half */ }
  }
  return found;
}

function translate(input) {
  const name = input.hookEventName;
  if (!input.rootConversationId) throw new Error("Mil-AI needs Antigravity CLI 1.5.22 or later, or the Antigravity App 2.38.0 or later: this version does not say which agent is acting.");
  const agent = input.conversationId === input.rootConversationId ? null : input.conversationId;
  const event = { event: EVENTS[name], session: input.rootConversationId, agent, cwd: input.cwd || (input.workspacePaths || [])[0] || process.cwd(),
    interactive: true, hookRuns: true, silent: true };
  if (name === "Stop") {
    // Not idle: something is still running in the background, so nothing is over yet.
    if (input.fullyIdle === false) return null;
    if (!agent) return { ...event, event: "stop" };
    return { ...event, event: "agent-stop", message: lastReport(input.transcriptPath), final: input.terminationReason !== "NO_TOOL_CALL",
      reportWith: " Send the report to your superior with send_message." };
  }
  const call = input.toolCall;
  if (!call) return event;
  const args = call.args || {};
  Object.assign(event, { callId: call.id, tool: call.name, input: args, failed: Boolean(input.error), error: input.error || "" });
  if (call.name === "run_command") {
    const output = String(input.result || "");
    const failed = event.failed || /exited with code [1-9]/i.test(output);
    return { ...event, type: "shell", command: String(args.CommandLine || ""), background: Boolean(args.IsDaemon) || /running in (the )?background/i.test(output.slice(0, 500)),
      failed, error: event.error || (failed ? output.slice(0, 20000) : "") };
  }
  if (WRITERS.has(call.name)) return { ...event, type: "write", paths: [args.Path] };
  if (READERS.has(call.name)) return { ...event, type: "read" };
  if (call.name === "call_mcp_tool") return { ...event, type: "external", tool: `mcp__${args.ServerName}__${args.ToolName}`, input: args.Arguments || {} };
  if (/^(mcp|browser)_/.test(call.name)) return { ...event, type: "external" };
  if (call.name === "invoke_subagent") {
    return { ...event, type: "spawn", orders: (args.Subagents || []).map((item) => ({ prompt: item.Prompt, agentKind: item.TypeName || "self", service: SERVICE.has(item.TypeName) })) };
  }
  if (call.name === "send_message" && agent) return { ...event, type: "handback", message: String(args.Message || ""), mayBeQuestion: true };
  return { ...event, type: "internal" };
}

function answer(decision, event, input) {
  if (event.event === "before-model") return decision.context ? { injectSteps: [{ systemMessage: { systemMessage: decision.context } }] } : {};
  if (event.event === "agent-stop") return decision.block ? { decision: "continue", reason: decision.reason } : {};
  if (event.event !== "before") return {};
  if (decision.block) return { decision: "deny", reason: decision.reason };
  return decision.command ? { decision: "allow", overwrite: { CommandLine: decision.command } } : {};
}

serve({
  platform: "antigravity",
  // Fixed by the platform and documented: ten layers below the main agent.
  levels: () => 10,
  translate,
  answer,
  warn: (message) => {
    // Any other output or exit code would be ignored without telling anyone.
    process.stderr.write(message);
    return {};
  },
  gate: (input) => input.hookEventName === "PreToolUse" && /^(run_command|write_file|edit_file|call_mcp_tool|invoke_subagent|(mcp|browser)_.*)$/.test((input.toolCall || {}).name),
});
