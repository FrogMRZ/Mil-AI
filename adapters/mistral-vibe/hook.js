// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const { serve } = require("./core/host");

const EVENTS = { pre_tool: "before", post_tool: "after", pre_agent: "prompt", post_agent: "stop", session_start: "session-start", session_end: "session-end" };
const SUBAGENT_EVENTS = { pre_agent: "agent-start", post_agent: "agent-stop" };
const READERS = new Set(["file_system.read_file", "vibe.web_search", "vibe.web_fetch"]);
const WRITERS = new Set(["file_system.write_file", "file_system.edit"]);
const SHELLS = new Set(["file_system.bash", "process.start"]);
const SPAWNERS = new Set(["agents.spawn", "subagent.spawn"]);

function translate(input) {
  const name = input.hook_event_name;
  const event = { event: EVENTS[name], session: input.session_id, agent: null, cwd: input.cwd, interactive: true, hookRuns: true,
    // A session with a parent is a subagent, unless it is a copy of another session: the core tells them apart.
    parent: input.parent_session_id || null, subagentEvent: SUBAGENT_EVENTS[name],
    // Before a tool runs, a hook can refuse or rewrite it, but not add a message for the model.
    silent: name === "pre_tool", message: input.response_text || "" };
  const tool = input.tool_name;
  if (!tool) return event;
  const args = input.tool_input || {};
  Object.assign(event, { callId: input.tool_call_id, tool, input: args, failed: input.tool_status === "failure", error: String(input.tool_error || "") });
  if (SHELLS.has(tool)) {
    const output = input.tool_output || {};
    const failed = event.failed || Boolean(output.returncode || output.exit_code);
    return { ...event, type: "shell", command: String(args.command || ""), background: tool === "process.start", failed,
      error: event.error || (failed ? String(input.tool_output_text || "").slice(0, 20000) : "") };
  }
  if (WRITERS.has(tool)) return { ...event, type: "write", paths: [args.file_path || args.path] };
  if (READERS.has(tool)) return { ...event, type: "read" };
  if (SPAWNERS.has(tool)) {
    const type = args.config_name || "generic";
    return { ...event, type: "spawn", prompt: args.message, agentKind: type, service: type !== "generic" };
  }
  return { ...event, type: /^mcp_/.test(tool) ? "external" : "internal" };
}

function answer(decision, event, input) {
  if (decision.block) return { decision: "deny", reason: decision.reason };
  if (event.event === "before") return decision.command ? { hook_specific_output: { tool_input: { ...input.tool_input, command: decision.command } } } : null;
  return decision.context && event.event !== "stop" && event.event !== "session-end" ? { hook_specific_output: { additional_context: decision.context } } : null;
}

serve({
  platform: "mistral-vibe",
  // Fixed by the platform: a subagent cannot start another one.
  levels: () => 1,
  translate,
  answer,
  warn: (message) => ({ system_message: message }),
  gate: (input) => input.hook_event_name === "pre_tool" && (SHELLS.has(input.tool_name) || WRITERS.has(input.tool_name) || SPAWNERS.has(input.tool_name) || /^mcp_/.test(input.tool_name)),
});
