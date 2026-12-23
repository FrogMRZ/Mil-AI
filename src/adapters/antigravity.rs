// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use super::{is_one_of, Adapter};
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::{Order, Who};
use crate::util::{broken, clip, object, re, some_text, text, truthy, Res};
use serde_json::{json, Value};

const WRITERS: &[&str] = &["write_file", "edit_file"];
const READERS: &[&str] = &["read_file", "search_web", "list_resources", "read_resource"];
const SERVICE: &[&str] = &["research", "browser", "image-generator"];

pub const ADAPTER: Adapter = Adapter {
    platform: "antigravity",
    // Fixed by the platform and documented: ten layers below the main agent.
    levels: || 10,
    translate,
    answer,
    // Any output it does not expect would be ignored, so warnings go to the error stream.
    warning: None,
    gate: |input| {
        let tool = text(&input["toolCall"], "name");
        text(input, "hookEventName") == "PreToolUse" && (is_one_of(&["run_command", "call_mcp_tool", "invoke_subagent"], tool) || is_one_of(WRITERS, tool) || external(tool))
    },
};

fn external(tool: &str) -> bool {
    tool.starts_with("mcp_") || tool.starts_with("browser_")
}

/// The last report found in the conversation file, for agents that end without sending one to their superior.
fn last_report(file: &str) -> String {
    fn visit(value: &Value, found: &mut String) {
        match value {
            Value::String(line) => {
                if re(r"(?m)^\W*OUTCOME\W*:").is_match(line) && re(r"(?m)^\W*NEEDED FROM SUPERIOR\W*:").is_match(line) && !line.contains("completed / partial") {
                    found.clone_from(line);
                }
            }
            Value::Array(items) => items.iter().for_each(|item| visit(item, found)),
            Value::Object(items) => items.values().for_each(|item| visit(item, found)),
            _ => {}
        }
    }
    let content = std::fs::read(file).unwrap_or_default();
    let tail = String::from_utf8_lossy(&content[content.len().saturating_sub(400_000)..]).into_owned();
    let mut found = String::new();
    // The first line may be cut in half.
    for value in tail.lines().filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        visit(&value, &mut found);
    }
    found
}

fn translate(input: &Value) -> Res<Option<Event>> {
    let root = text(input, "rootConversationId");
    if root.is_empty() {
        return broken("Mil-AI needs Antigravity CLI 1.5.22 or later, or the Antigravity App 2.38.0 or later: this version does not say which agent is acting.");
    }
    let agent = some_text(input, "conversationId").filter(|id| id != root);
    let inside = agent.is_some();
    let cwd = some_text(input, "cwd").or_else(|| input["workspacePaths"][0].as_str().map(str::to_string)).unwrap_or_else(|| ".".into());
    let mut event = Event { who: Who { platform: "antigravity".into(), session: root.into(), agent, agent_type: None }, cwd, interactive: true, hook_runs: true, silent: true, ..Event::default() };
    event.moment = match text(input, "hookEventName") {
        "PreToolUse" => Moment::Before,
        "PostToolUse" => Moment::After,
        "PreInvocation" => Moment::BeforeModel,
        // Not idle: something is still running in the background, so nothing is over yet.
        "Stop" if input["fullyIdle"] == false => return Ok(None),
        "Stop" if inside => {
            event.message = last_report(text(input, "transcriptPath"));
            event.last_word = text(input, "terminationReason") != "NO_TOOL_CALL";
            event.report_with = " Send the report to your superior with send_message.";
            Moment::AgentStop
        }
        "Stop" => Moment::Stop,
        _ => return Ok(None),
    };
    let call = &input["toolCall"];
    let tool = text(call, "name");
    if tool.is_empty() {
        return Ok(Some(event));
    }
    let args = &call["args"];
    event.call = text(call, "id").into();
    event.tool = tool.into();
    event.input = args.clone();
    event.error = text(input, "error").into();
    event.failed = !event.error.is_empty();
    if tool == "run_command" {
        let output = text(input, "result");
        event.kind = Kind::Shell;
        event.command = text(args, "CommandLine").into();
        event.background = truthy(args.get("IsDaemon")) || re(r"(?i)running in (the )?background").is_match(&clip(output, 500));
        event.failed |= re(r"(?i)exited with code [1-9]").is_match(output);
        if event.failed && event.error.is_empty() {
            event.error = clip(output, 20000);
        }
    } else if is_one_of(WRITERS, tool) {
        event.kind = Kind::Write;
        event.paths = some_text(args, "Path").into_iter().collect();
    } else if tool == "call_mcp_tool" {
        event.kind = Kind::External;
        event.tool = format!("mcp__{}__{}", text(args, "ServerName"), text(args, "ToolName"));
        event.input = args["Arguments"].clone();
    } else if tool == "invoke_subagent" {
        event.kind = Kind::Spawn;
        event.many = true;
        event.orders = args["Subagents"].as_array().into_iter().flatten().map(|item| {
            let kind = some_text(item, "TypeName").unwrap_or_else(|| "self".into());
            Order { prompt: text(item, "Prompt").into(), service: is_one_of(SERVICE, &kind), agent_type: Some(kind), ..Order::default() }
        }).collect();
    } else if tool == "send_message" && inside {
        event.kind = Kind::Handback;
        event.message = text(args, "Message").into();
        event.may_be_question = true;
    } else {
        event.kind = if is_one_of(READERS, tool) { Kind::Read } else if external(tool) { Kind::External } else { Kind::Internal };
    }
    Ok(Some(event))
}

fn answer(decision: &Decision, event: &Event, _: &Value) -> Option<Value> {
    Some(match event.moment {
        Moment::BeforeModel if !decision.context.is_empty() => json!({ "injectSteps": [{ "systemMessage": { "systemMessage": decision.context } }] }),
        Moment::AgentStop if decision.block => json!({ "decision": "continue", "reason": decision.reason }),
        Moment::Before if decision.block => json!({ "decision": "deny", "reason": decision.reason }),
        Moment::Before => match &decision.command {
            Some(command) => object(vec![("decision", json!("allow")), ("overwrite", json!({ "CommandLine": command }))]),
            None => json!({}),
        },
        _ => json!({}),
    })
}
