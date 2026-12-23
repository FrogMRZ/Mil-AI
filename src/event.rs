// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::hierarchy::{Order, Who};
use serde_json::Value;

/// What happened, in words common to every platform.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Moment {
    #[default]
    Before,
    After,
    /// A group of actions is over, including those refused after our check.
    Batch,
    /// Before a model call, on platforms without starting events for agents.
    BeforeModel,
    SessionStart,
    SessionEnd,
    AgentStart,
    AgentStop,
    Prompt,
    Stop,
}

/// What kind of action a tool performs.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Kind {
    #[default]
    None,
    Shell,
    Write,
    Read,
    /// Private to the agent or harmless.
    Internal,
    /// A tool from outside the platform.
    External,
    Spawn,
    /// A report on its way to the superior.
    Handback,
}

#[derive(Debug, Clone, Default)]
pub struct Event {
    pub moment: Moment,
    pub who: Who,
    pub cwd: String,
    pub project: String,
    /// Somebody may answer a question.
    pub interactive: bool,
    /// Agents may be in a sandbox that cannot write to the register: the hook runs our commands for them.
    pub hook_runs: bool,
    /// The answer to this event cannot carry a message for the model.
    pub silent: bool,
    /// Starting events cannot carry a message: the introduction comes with the first allowed action.
    pub introduce: bool,
    /// Set when a subagent is a session of its own: its session id.
    pub child: Option<String>,
    /// Set when a session names a parent: it is a subagent or a copy.
    pub parent: Option<String>,
    pub subagent_moment: Option<Moment>,

    pub kind: Kind,
    pub tool: String,
    pub input: Value,
    pub call: String,
    pub calls: Vec<String>,
    pub command: String,
    pub background: bool,
    pub paths: Vec<String>,
    pub failed: bool,
    pub error: String,

    pub message: String,
    /// The agent will not continue: its report is taken as it is.
    pub last_word: bool,
    pub may_be_question: bool,
    pub report_with: &'static str,

    pub orders: Vec<Order>,
    /// One call creates a list of agents.
    pub many: bool,
    /// The platform cannot tell subagents apart from the main conversation.
    pub anonymous: bool,
    /// The id of the agent that was created.
    pub spawned: Option<String>,
    /// The report of an anonymous subagent, which is the result of the call that created it.
    pub report: String,
}

impl Event {
    pub fn folder(&self) -> &str {
        if self.project.is_empty() { &self.cwd } else { &self.project }
    }
}

#[derive(Debug, Default)]
pub struct Decision {
    pub block: bool,
    pub reason: String,
    pub context: String,
    /// Our own command: no permission needed.
    pub approve: bool,
    /// The command to run instead.
    pub command: Option<String>,
}
