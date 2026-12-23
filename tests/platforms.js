// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// Each platform described in its own words: how it names tools and events, and how it reads an answer.
// Shapes come from the official documentation, schemas and source code, not from a live run.
const path = require("node:path");
const { programOf, run } = require("./helpers");

const root = (name) => path.join(__dirname, "..", "dist", name);

async function call(box, name, input, env) {
  const result = await run(programOf(name), ["hook", name], { ...box, input: JSON.stringify(input), env });
  if (result.code !== 0 || (result.stderr && !result.stderr.startsWith("[Mil-AI] The check failed"))) throw new Error(`${name} hook failed (${result.code}): ${result.stderr}`);
  return result.stdout ? JSON.parse(result.stdout) : {};
}

const codex = {
  name: "codex", levels: 1, idle: { env: { CODEX_HOME: path.join(__dirname, "missing") } },
  base: (box, who) => ({ session_id: who.session || "s1", cwd: box.project, model: "m", permission_mode: "default", transcript_path: null, turn_id: "t", ...(who.agent && { agent_id: who.agent, agent_type: "default" }) }),
  tools: {
    shell: (command) => ["Bash", { command }],
    write: (file) => ["apply_patch", { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch` }],
    external: (server, tool, args) => [`mcp__${server}__${tool}`, args],
    spawn: (prompt) => ["spawn_agent", { message: prompt, agent_type: "default" }],
    free: ["update_plan", {}],
  },
  async event(box, name, who, extra) {
    const names = { before: "PreToolUse", after: "PostToolUse", start: "SubagentStart", stop: "SubagentStop", session: "SessionStart", end: "SessionEnd" };
    const [tool, input] = extra.tool || [];
    const output = await call(box, "codex", { ...codex.base(box, who), hook_event_name: names[name], ...(tool && { tool_name: tool, tool_input: input, tool_use_id: extra.call }),
      ...(name === "after" && { tool_response: extra.response ?? {} }), ...(name === "stop" && { last_assistant_message: extra.message, stop_hook_active: false }) }, codex.idle.env);
    const specific = output.hookSpecificOutput || {};
    if (specific.permissionDecision === "allow" && !specific.updatedInput) throw new Error("Codex rejects allow without updatedInput");
    return { denied: specific.permissionDecision === "deny" || output.decision === "block", reason: specific.permissionDecisionReason || output.reason || "",
      context: specific.additionalContext || "", command: specific.updatedInput && specific.updatedInput.command, warning: output.systemMessage };
  },
};

const antigravity = {
  name: "antigravity", levels: 10,
  tools: {
    shell: (command) => ["run_command", { CommandLine: command, WaitMsBeforeAsync: 5000 }],
    write: (file) => ["edit_file", { Path: file, Target: "a", Replacement: "b" }],
    external: (server, tool, args) => ["call_mcp_tool", { ServerName: server, ToolName: tool, Arguments: args }],
    spawn: (...prompts) => ["invoke_subagent", { Subagents: prompts.map((Prompt) => ({ Prompt, Role: "worker", TypeName: "self" })) }],
    free: ["manage_task", { Action: "list" }],
  },
  async event(box, name, who, extra) {
    const names = { before: "PreToolUse", after: "PostToolUse", start: "PreInvocation", stop: "Stop", session: "PreInvocation" };
    const [tool, args] = extra.tool || [];
    const rootConversationId = who.session || "s1";
    const output = await call(box, "antigravity", { hookEventName: names[name], cwd: box.project, workspacePaths: [box.project], conversationId: who.agent || rootConversationId, rootConversationId,
      transcriptPath: extra.transcript || "missing", modelName: "m", ...(tool && { toolCall: { id: extra.call, name: tool, args }, stepIdx: 1 }), ...(name === "after" && { result: "", error: "" }),
      ...(names[name] === "PreInvocation" && { invocationNum: 0, initialNumSteps: 0 }), ...(name === "stop" && { terminationReason: "NO_TOOL_CALL", fullyIdle: true, executionNum: 1 }) });
    const step = (output.injectSteps || [])[0];
    return { denied: ["deny", "continue"].includes(output.decision), reason: output.reason || "", context: step ? step.systemMessage.systemMessage : "", command: output.overwrite && output.overwrite.CommandLine };
  },
  /** A subagent reports by sending a message, then stops. */
  async finish(box, who, message) {
    const sent = await antigravity.event(box, "before", who, { tool: ["send_message", { Recipient: "s1", Message: message }], call: `m${Math.random()}` });
    return sent.denied ? sent : antigravity.event(box, "stop", who, {});
  },
};

const grok = {
  name: "grok-build", levels: 1, lateIntroduction: true,
  tools: {
    shell: (command) => ["run_terminal_command", { command, description: "x" }],
    write: (file) => ["search_replace", { file_path: file, old_string: "a", new_string: "b" }],
    external: (server, tool, args) => [`${server}__${tool}`, args],
    spawn: (prompt) => ["spawn_subagent", { prompt, description: "x", subagent_type: "general-purpose" }],
    free: ["todo_write", {}],
  },
  async raw(box, name, session, fields) {
    // As Grok Build serializes it: camelCase keys plus snake_case aliases.
    const input = { hookEventName: name, hook_event_name: name, sessionId: session, session_id: session, cwd: box.project, workspaceRoot: box.project, timestamp: "", ...fields };
    const output = await call(box, "claude-code", input, { GROK_HOOK_EVENT: name });
    const specific = output.hookSpecificOutput || {};
    return { denied: ["deny", "block"].includes(output.decision), reason: output.reason || "", context: specific.additionalContext || "", command: specific.updatedInput && specific.updatedInput.command };
  },
  async event(box, name, who, extra) {
    const parent = who.session || "s1";
    const [toolName, toolInput] = extra.tool || [];
    const call = { toolName, tool_name: toolName, toolInput, tool_input: toolInput, toolUseId: extra.call, tool_use_id: extra.call, toolInputTruncated: false, ...(who.agent && { subagentType: "general-purpose" }) };
    if (name === "session") {
      await grok.raw(box, "session_start", parent, { source: "startup" });
      return grok.raw(box, "pre_tool_use", parent, { ...call, toolName: "todo_write", tool_name: "todo_write", toolInput: {}, tool_input: {}, toolUseId: "x" });
    }
    if (name === "start") {
      await grok.raw(box, "subagent_start", parent, { subagentId: who.agent, subagentType: "general-purpose" });
      return grok.raw(box, "pre_tool_use", who.agent, { ...call, toolName: "todo_write", tool_name: "todo_write", toolInput: {}, tool_input: {}, toolUseId: "y" });
    }
    if (name === "stop") return grok.raw(box, "subagent_stop", who.agent, { subagentId: who.agent, subagentType: "general-purpose", lastAssistantMessage: extra.message });
    return grok.raw(box, name === "before" ? "pre_tool_use" : "post_tool_use", who.agent || parent, { ...call, ...(name === "after" && { toolResult: {}, isBackgrounded: false }) });
  },
};

const vibe = {
  name: "mistral-vibe", levels: 1,
  tools: {
    shell: (command) => ["file_system.bash", { command, timeout_seconds: 30 }],
    write: (file) => ["file_system.edit", { file_path: file, old_string: "a", new_string: "b" }],
    external: (server, tool, args) => [`mcp_${server}.${tool}`, args],
    spawn: (prompt) => ["agents.spawn", { name: "worker", message: prompt }],
    free: ["vibe.todo", {}],
  },
  async event(box, name, who, extra) {
    const names = { before: "pre_tool", after: "post_tool", start: "pre_agent", stop: "post_agent", session: "session_start", end: "session_end" };
    const parent = who.session || "s1";
    const [tool, input] = extra.tool || [];
    const output = await call(box, "mistral-vibe", { session_id: who.agent || parent, parent_session_id: who.agent ? parent : extra.parent || null, transcript_path: "", cwd: box.project, hook_event_name: names[name],
      ...(tool && { tool_name: tool, tool_call_id: extra.call, tool_input: input }), ...(name === "after" && { tool_status: "success", tool_output: {}, tool_output_text: "", tool_error: null, duration_ms: 0 }),
      ...(name === "session" && { source: extra.parent ? "fork" : "startup", agent_name: "vibe", model: "m" }), ...(name === "stop" && { agent_name: "x", turn_id: "t", response_text: extra.message }), ...(name === "start" && { agent_name: "x", turn_id: "t", prompt: "p" }) });
    const specific = output.hook_specific_output || {};
    return { denied: output.decision === "deny", reason: output.reason || "", context: specific.additional_context || "", command: specific.tool_input && specific.tool_input.command };
  },
};

const gemini = {
  name: "gemini-cli", levels: 1, identifiesAgents: false,
  tools: {
    shell: (command) => ["run_shell_command", { command }],
    write: (file) => ["replace", { file_path: file, instruction: "x", old_string: "a", new_string: "b" }],
    external: (server, tool, args) => [`mcp_${server}_${tool}`, args],
    spawn: (prompt) => ["invoke_agent", { agent_name: "generalist", prompt }],
    free: ["write_todos", { todos: [] }],
  },
  async event(box, name, who, extra) {
    const names = { before: "BeforeTool", after: "AfterTool", session: "SessionStart", prompt: "BeforeAgent" };
    const [tool, input] = extra.tool || [];
    const output = await call(box, "gemini-cli", { session_id: who.session || "s1", transcript_path: "", cwd: box.project, hook_event_name: names[name], timestamp: "",
      ...(tool && { tool_name: tool, tool_input: input }), ...(name === "after" && { tool_response: { llmContent: extra.response || "", returnDisplay: "" } }), ...(name === "session" && { source: "startup" }), ...(name === "prompt" && { prompt: "p" }) });
    const specific = output.hookSpecificOutput || {};
    return { denied: output.decision === "deny", reason: output.reason || "", context: specific.additionalContext || "", command: specific.tool_input && specific.tool_input.command };
  },
};

module.exports = { platforms: [codex, antigravity, grok, vibe, gemini], root };
