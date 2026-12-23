// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const { serve } = require("./core/host");

const SHELLS = new Set(["Bash", "PowerShell", "Monitor"]);
const WRITERS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const READERS = new Set(["Read", "Grep", "Glob", "LSP", "WebFetch", "WebSearch"]);
// Agent types used for general work: they need a complete order. Any other type is a service agent.
const WORK_TYPES = new Set(["general-purpose", "claude", "fork"]);
const EVENTS = { PreToolUse: "before", PostToolUse: "after", PostToolUseFailure: "after", PostToolBatch: "batch", PermissionDenied: "batch",
  SubagentStart: "agent-start",
  SubagentStop: "agent-stop", SessionStart: "session-start", SessionEnd: "session-end", UserPromptSubmit: "prompt", Stop: "stop" };

/** Subagent layers allowed below the main conversation: 3 unless the user changed it. */
function levels() {
  const value = process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH;
  return /^\d+$/.test(value || "") ? Number(value) : 3;
}

function translate(input) {
  const tool = input.tool_name;
  const args = input.tool_input || {};
  const response = input.tool_response && typeof input.tool_response === "object" ? input.tool_response : {};
  const event = {
    event: EVENTS[input.hook_event_name], session: input.session_id, agent: input.agent_id || null,
    agentType: input.agent_type || null, cwd: input.cwd, project: process.env.CLAUDE_PROJECT_DIR || input.cwd,
    interactive: !/^sdk-/.test(process.env.CLAUDE_CODE_ENTRYPOINT || ""), callId: input.tool_use_id, tool, input: args,
    failed: input.hook_event_name === "PostToolUseFailure", error: typeof input.error === "string" ? input.error : "",
    message: input.last_assistant_message || "", callIds: input.tool_calls ? input.tool_calls.map((call) => call.tool_use_id) : [input.tool_use_id],
  };
  // The main conversation may carry an agent type too, but only subagents have an id.
  if (!tool || event.event === "batch") return event;
  if (SHELLS.has(tool)) {
    return { ...event, type: "shell", command: String(args.command || ""),
      background: tool === "Monitor" || Boolean(args.run_in_background || response.backgroundTaskId) };
  }
  if (WRITERS.has(tool)) return { ...event, type: "write", paths: [args.file_path || args.notebook_path] };
  if (READERS.has(tool)) return { ...event, type: "read" };
  if (tool === "Agent" || tool === "Task") {
    const type = args.subagent_type || "general-purpose";
    return { ...event, type: "spawn", prompt: args.prompt, service: !WORK_TYPES.has(type), agentKind: type, spawned: response.agentId };
  }
  if (tool === "SubagentHandback") return { ...event, type: "handback", message: String(args.message || "") };
  return { ...event, type: tool.startsWith("mcp__") ? "external" : "internal" };
}

function answer(decision, event, input) {
  const name = input.hook_event_name || "PreToolUse";
  if (name === "SubagentStop") return decision.block ? { decision: "block", reason: decision.reason } : null;
  if (["SessionEnd", "Stop", "PermissionDenied"].includes(name)) return null;
  const output = { hookEventName: name };
  if (decision.block) Object.assign(output, { permissionDecision: "deny", permissionDecisionReason: decision.reason });
  else if (decision.approve) Object.assign(output, { permissionDecision: "allow", permissionDecisionReason: "Mil-AI's own command" });
  if (!decision.block && decision.context) output.additionalContext = decision.context;
  return Object.keys(output).length > 1 ? { hookSpecificOutput: output } : null;
}

const GUARDED = /^(Bash|PowerShell|Monitor|Write|Edit|MultiEdit|NotebookEdit|Agent|Task|mcp__.*)$/;

if (process.env.GROK_HOOK_EVENT) require("./grok.js");
else serve({
  platform: "claude-code",
  levels,
  translate,
  answer,
  warn: (message) => ({ systemMessage: message }),
  gate: (input) => input.hook_event_name === "PreToolUse" && GUARDED.test(input.tool_name),
});
