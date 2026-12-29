// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::config::{ranks_in_use, Config};
use crate::store::Store;
use crate::event::Moment;
use crate::util::{clip, one_line, re, refuse, Res};
use rusqlite::Row;
use std::collections::HashMap;

pub const ORDER_FIELDS: [&str; 11] = ["ORDER ID", "RANK", "SUPERIOR", "OVERALL GOAL", "YOUR TASK", "CONTEXT", "BOUNDARIES",
    "SUBORDINATES", "DONE WHEN", "STOP AND REPORT IF", "REPORT"];
pub const REPORT_FIELDS: [&str; 6] = ["OUTCOME", "DONE", "EVIDENCE", "DECISIONS MADE", "PROBLEMS", "NEEDED FROM SUPERIOR"];
pub const ACTIVE: &str = "status IN ('active', 'reported', 'correcting')";
const MAX_CORRECTIONS: i64 = 2;
/// A spawn the user never approved must not occupy a slot forever.
const PENDING_MS: i64 = 120_000;
const HOUR_MS: i64 = 3_600_000;

pub const ORDER_TEMPLATE: &str = "ORDER ID: a short unique name you choose, such as login-server-1
RANK: the new agent's rank
SUPERIOR: your rank and code
OVERALL GOAL: what the whole effort is for, copied word for word
YOUR TASK: what it must achieve
CONTEXT: decisions made, files to read, things tried and rejected
BOUNDARIES: what it may change and what it must not touch
SUBORDINATES: how many it may create and their highest rank, or \"none\"
DONE WHEN: verifiable criteria
STOP AND REPORT IF: cases it must not decide alone
REPORT: OUTCOME, DONE, EVIDENCE, DECISIONS MADE, PROBLEMS, NEEDED FROM SUPERIOR";

pub fn is_nothing(text: &str) -> bool {
    re(r"(?i)^\W*(none|nothing|no|n/a|no (known |open |remaining )?problems?)\W*$").is_match(text)
}

/// Reads "FIELD: value" blocks; a value runs until the next known field. Markdown decoration is ignored.
pub fn parse_fields(text: &str, names: &[&'static str]) -> HashMap<&'static str, String> {
    let head = re(r"^[\s>*#_-]*([A-Z][A-Z ]*[A-Z])[*_]*\s*:[*_]*\s*(.*)$");
    let mut fields: HashMap<&'static str, String> = HashMap::new();
    let mut current = None;
    for line in text.lines() {
        let found = head.captures(line).and_then(|part| names.iter().find(|name| **name == &part[1]).map(|name| (*name, part[2].to_string())));
        if let Some((name, value)) = found {
            fields.insert(name, value);
            current = Some(name);
        } else if let Some(value) = current.and_then(|name| fields.get_mut(name)) {
            value.push('\n');
            value.push_str(line);
        }
    }
    fields.values_mut().for_each(|value| *value = value.trim().to_string());
    fields
}

fn missing(fields: &HashMap<&'static str, String>, names: &[&'static str]) -> Vec<&'static str> {
    names.iter().filter(|name| fields.get(*name).is_none_or(String::is_empty)).copied().collect()
}

#[derive(Debug, Clone, Default)]
pub struct Agent {
    pub code: String,
    pub key: Option<String>,
    pub platform: String,
    pub session: String,
    pub kind: String,
    pub level: i64,
    pub depth: i64,
    pub superior: Option<String>,
    pub order_id: Option<String>,
    pub call_id: Option<String>,
    pub agent_type: Option<String>,
    pub goal: Option<String>,
    pub task: Option<String>,
    pub order_text: Option<String>,
    pub max_sub: i64,
    pub top_level: Option<i64>,
    pub status: String,
    pub corrections: i64,
    pub nags: i64,
    pub report: Option<String>,
    pub outcome: Option<String>,
    pub problems: Option<String>,
    pub problems_open: bool,
    pub announced: bool,
    pub project: Option<String>,
    pub created: i64,
    pub started: Option<i64>,
    pub ended: Option<i64>,
    pub briefed: bool,
}

impl Agent {
    pub fn order(&self) -> &str {
        self.order_id.as_deref().unwrap_or("")
    }

    pub fn in_service(&self) -> bool {
        ["active", "reported", "correcting"].contains(&self.status.as_str())
    }
}

pub fn agent(row: &Row) -> rusqlite::Result<Agent> {
    Ok(Agent {
        code: row.get("code")?, key: row.get("key")?, platform: row.get("platform")?, session: row.get("session")?, kind: row.get("kind")?,
        level: row.get("level")?, depth: row.get("depth")?, superior: row.get("superior")?, order_id: row.get("order_id")?, call_id: row.get("call_id")?,
        agent_type: row.get("type")?, goal: row.get("goal")?, task: row.get("task")?, order_text: row.get("order_text")?, max_sub: row.get("max_sub")?,
        top_level: row.get("top_level")?, status: row.get("status")?, corrections: row.get("corrections")?, nags: row.get("nags")?, report: row.get("report")?,
        outcome: row.get("outcome")?, problems: row.get("problems")?, problems_open: row.get("problems_open")?, announced: row.get("announced")?,
        project: row.get("project")?, created: row.get("created")?, started: row.get("started")?, ended: row.get("ended")?, briefed: row.get("briefed")?,
    })
}

/// Who is acting, as the platform describes it.
#[derive(Debug, Clone, Default)]
pub struct Who {
    pub platform: String,
    pub session: String,
    pub agent: Option<String>,
    pub agent_type: Option<String>,
}

impl Who {
    pub fn key(&self) -> String {
        format!("{}:{}:{}", self.platform, self.session, self.agent.as_deref().unwrap_or("main"))
    }

    pub fn main(&self) -> Who {
        Who { agent: None, ..self.clone() }
    }
}

pub enum Identity {
    Known(Agent),
    /// Several orders are waiting, and it has not said which one is its own.
    Unlinked(Vec<Agent>),
}

/// One request to create an agent.
#[derive(Debug, Clone, Default)]
pub struct Order {
    pub prompt: String,
    pub agent_type: Option<String>,
    /// An agent of the platform or of another plugin: recorded, but it needs no complete order.
    pub service: bool,
    /// The platform hides the text from hooks.
    pub opaque: bool,
    pub name: String,
}

#[derive(Default)]
pub struct Verdict<'a> {
    pub evidence: Option<&'a str>,
    pub problems: Option<&'a str>,
    pub note: Option<&'a str>,
}

pub struct Ranks<'a> {
    pub store: &'a Store,
    pub config: &'a Config,
    pub levels: i64,
}

impl Ranks<'_> {
    pub fn usable(&self) -> &'static [i64] {
        ranks_in_use(self.levels)
    }

    pub fn name(&self, level: i64) -> &str {
        &self.config.ranks[level.clamp(0, 3) as usize].name
    }

    fn max(&self, level: i64) -> i64 {
        self.config.ranks[level.clamp(0, 3) as usize].max
    }

    pub fn by_code(&self, code: &str) -> Res<Option<Agent>> {
        self.store.get("SELECT * FROM agents WHERE code = ?", &[&code], agent)
    }

    pub fn by_key(&self, who: &Who) -> Res<Option<Agent>> {
        self.store.get("SELECT * FROM agents WHERE key = ?", &[&who.key()], agent)
    }

    fn new_code(&self, prefix: &str) -> Res<String> {
        loop {
            let code = format!("{prefix}-{}", self.store.random(3)?);
            if self.by_code(&code)?.is_none() {
                return Ok(code);
            }
        }
    }

    fn find_rank(&self, text: &str) -> Option<i64> {
        let words = text.to_lowercase();
        self.config.ranks.iter().position(|rank| {
            re(&format!(r"(^|[^\p{{L}}]){}s?($|[^\p{{L}}])", regex::escape(&rank.name.to_lowercase()))).is_match(&words)
        }).map(|level| level as i64)
    }

    fn insert(&self, row: Agent) -> Res<Agent> {
        self.store.run("INSERT INTO agents (code, key, platform, session, kind, level, depth, superior, order_id, call_id, type,
            goal, task, order_text, max_sub, top_level, status, project, created, started)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            &[&row.code, &row.key, &row.platform, &row.session, &row.kind, &row.level, &row.depth, &row.superior, &row.order_id, &row.call_id, &row.agent_type,
                &row.goal, &row.task, &row.order_text, &row.max_sub, &row.top_level, &row.status, &row.project, &self.store.now(), &row.started])?;
        Ok(self.by_code(&row.code)?.expect("just inserted"))
    }

    fn pending_orders(&self, session: &str) -> Res<Vec<Agent>> {
        self.store.all("SELECT * FROM agents WHERE session = ? AND key IS NULL AND status = 'pending' AND created > ? ORDER BY created",
            &[&session, &(self.store.now() - HOUR_MS)], agent)
    }

    /// Connects a running agent to the order it was created for.
    fn bind(&self, order: &Agent, key: &str) -> Res<Agent> {
        self.store.tx(|| {
            let now = self.store.now();
            let previous = self.store.get("SELECT * FROM agents WHERE key = ?", &[&key], agent)?;
            if let Some(previous) = previous {
                if previous.code == order.code {
                    return Ok(previous);
                }
                if previous.order_id.is_some() {
                    self.store.run("UPDATE agents SET key = NULL, status = 'pending', started = NULL, created = ? WHERE code = ?", &[&now, &previous.code])?;
                } else {
                    self.store.run("UPDATE agents SET key = NULL, status = 'closed', ended = ? WHERE code = ?", &[&now, &previous.code])?;
                }
            }
            self.store.run("UPDATE agents SET key = ?, status = 'active', started = COALESCE(started, ?) WHERE code = ?", &[&key, &now, &order.code])?;
            self.store.log("agent-started", &order.code, order.order(), self.name(order.level))?;
            Ok(self.by_code(&order.code)?.expect("just updated"))
        })
    }

    /// The register entry of whoever is acting.
    /// After a damaged register was replaced, whoever was already working has a new code and does not know it.
    fn welcome_back(&self, item: Agent, moment: Moment) -> Res<Identity> {
        if ![Moment::SessionStart, Moment::AgentStart, Moment::BeforeModel].contains(&moment) {
            let day = self.store.now() - 86_400_000;
            let lost = self.store.get("SELECT subject FROM log WHERE event = 'register-replaced' AND at > ? ORDER BY id DESC LIMIT 1", &[&day], |row| row.get::<_, String>(0))?;
            if let Some(file) = lost {
                let next = if item.kind == "general" { "Tell the user, and take a new ticket for anything you were using." } else { "Finish your work and report to your superior as usual." };
                self.store.message("Mil-AI", &item.code, &format!("The register was damaged, so a new one was started. Orders, tickets and reports given before are no longer known. \
                    The old file is in {file}. Your code is now {}. {next}", item.code))?;
            }
        }
        Ok(Identity::Known(item))
    }

    /// The same call was accepted a moment ago: two copies of Mil-AI are checking it.
    pub fn already_given(&self, session: &str, call: &str) -> Res<bool> {
        Ok(!call.is_empty() && self.store.exists("SELECT 1 FROM agents WHERE session = ? AND call_id = ? AND status = 'pending' AND created > ?",
            &[&session, &call, &(self.store.now() - 10_000)])?)
    }

    pub fn identify(&self, who: &Who, project: &str, moment: Moment) -> Res<Identity> {
        if let Some(known) = self.by_key(who)? {
            return Ok(Identity::Known(known));
        }
        self.store.tx(|| {
            if let Some(known) = self.by_key(who)? {
                return Ok(Identity::Known(known));
            }
            let fresh = Agent { key: Some(who.key()), platform: who.platform.clone(), session: who.session.clone(), status: "active".into(),
                started: Some(self.store.now()), project: Some(project.to_string()), ..Agent::default() };
            if who.agent.is_none() {
                return self.welcome_back(self.insert(Agent { code: self.new_code("G")?, kind: "general".into(), max_sub: self.max(0), top_level: Some(1), ..fresh })?, moment);
            }
            let orders = self.pending_orders(&who.session)?;
            let same: Vec<&Agent> = orders.iter().filter(|order| who.agent_type.is_none() || order.agent_type == who.agent_type).collect();
            if let [only] = same[..] {
                return Ok(Identity::Known(self.bind(only, &who.key())?));
            }
            if !orders.is_empty() {
                return Ok(Identity::Unlinked(orders));
            }
            let superior = match self.identify(&who.main(), project, moment)? {
                Identity::Known(main) => Some(main.code),
                Identity::Unlinked(_) => None,
            };
            self.welcome_back(self.insert(Agent { code: self.new_code("A")?, kind: "service".into(), level: 3, depth: 1, superior, agent_type: who.agent_type.clone(), ..fresh })?, moment)
        })
    }

    pub fn enlist(&self, who: &Who, order_id: &str) -> Res<Agent> {
        self.store.tx(|| {
            let order = self.store.get("SELECT * FROM agents WHERE session = ? AND order_id = ? ORDER BY created DESC LIMIT 1", &[&who.session, &order_id], agent)?;
            let (Some(order), Some(_)) = (order, &who.agent) else {
                return refuse(format!("No order \"{order_id}\" is waiting for you. Use the ORDER ID written in your order."));
            };
            if order.key.as_ref().is_some_and(|key| *key != who.key()) {
                return refuse(format!("Order \"{order_id}\" already belongs to another agent."));
            }
            self.bind(&order, &who.key())
        })
    }

    /// The order given with this call, connected to the agent it created when the platform names it.
    pub fn bind_call(&self, who: &Who, call: &str, agent_id: Option<&str>) -> Res<Option<Agent>> {
        let order = self.store.get("SELECT * FROM agents WHERE session = ? AND call_id = ? ORDER BY created DESC", &[&who.session, &call], agent)?;
        if let (Some(order), Some(id)) = (&order, agent_id) {
            let key = Who { agent: Some(id.to_string()), ..who.clone() }.key();
            if order.key.as_ref() != Some(&key) {
                self.bind(order, &key)?;
            }
        }
        Ok(order)
    }

    /// Service agents of the platform or of other plugins do not use up a commander's slots.
    pub fn active_subordinates(&self, code: &str) -> Res<Vec<Agent>> {
        self.store.all(&format!("SELECT * FROM agents WHERE superior = ? AND kind = 'work' AND depth > 0
            AND ({ACTIVE} OR (status = 'pending' AND created > ?)) ORDER BY created"), &[&code, &(self.store.now() - PENDING_MS)], agent)
    }

    /// Checks an attempt to create an agent and, if allowed, registers its order.
    pub fn commission(&self, me: &Agent, request: &Order, call: Option<&str>) -> Res<Agent> {
        let order = parse_fields(&request.prompt, &ORDER_FIELDS);
        let field = |name: &str| order.get(name).map_or("", String::as_str);
        let soldier = self.name(3);
        if me.level == 3 {
            return refuse(format!("A {soldier} creates no agents. Do the work yourself, or stop and report to your superior that the task must be split."));
        }
        if me.depth >= self.levels {
            return refuse(format!("This platform allows {} level(s) of subagents and you are at the last one. Do the work yourself or report to your superior.", self.levels));
        }
        let fresh = Agent { platform: me.platform.clone(), session: me.session.clone(), depth: me.depth + 1, superior: Some(me.code.clone()), call_id: call.map(str::to_string),
            agent_type: request.agent_type.clone(), status: "pending".into(), project: me.project.clone(), ..Agent::default() };
        if request.service && field("RANK").is_empty() {
            return self.insert(Agent { code: self.new_code("A")?, kind: "service".into(), level: 3, ..fresh });
        }
        let lacking = missing(&order, &ORDER_FIELDS);
        if !lacking.is_empty() {
            return refuse(format!("The order is incomplete. Missing: {}. Write every field in the prompt, each on its own line:\n{ORDER_TEMPLATE}", lacking.join(", ")));
        }
        let allowed: Vec<i64> = self.usable().iter().copied().filter(|item| *item > me.level && me.top_level.is_none_or(|top| *item >= top)).collect();
        let choices = allowed.iter().map(|item| self.name(*item)).collect::<Vec<_>>().join(", ");
        let Some(level) = self.find_rank(field("RANK")) else {
            return refuse(format!("\"{}\" is not a rank. You may create: {choices}.", field("RANK")));
        };
        let rank = self.name(level);
        if level <= me.level {
            return refuse(format!("A {} cannot create a {rank}: a new agent's rank must be lower than its creator's. You may create: {choices}.", self.name(me.level)));
        }
        if !self.usable().contains(&level) || (level < 3 && me.depth + 1 >= self.levels) {
            return refuse(format!("A {rank} could not create agents here, because this platform allows {} level(s) of subagents. Create a {soldier}.", self.levels));
        }
        if !allowed.contains(&level) {
            return refuse(format!("Your own order allows subordinates up to {}.", self.name(me.top_level.unwrap_or(3))));
        }
        let subordinates = field("SUBORDINATES");
        let none = is_nothing(subordinates) || re(r"(?i)^\W*(none|0)\b").is_match(subordinates);
        let (mut max_sub, mut top_level) = (0, None);
        if level == 3 {
            if !none {
                return refuse(format!("SUBORDINATES must be \"none\" for a {soldier}."));
            }
        } else {
            let most = self.max(level);
            if none {
                return refuse(format!("A {rank} without subordinates is a useless level. Create a {soldier} instead."));
            }
            let Some(number) = re(r"[0-9]+").find(subordinates) else {
                return refuse(format!("SUBORDINATES must say how many agents the {rank} may create (at most {most}) and their highest rank."));
            };
            max_sub = number.as_str().parse().unwrap_or(i64::MAX);
            if max_sub > most {
                return refuse(format!("A {rank} may have at most {most} active subordinates, not {}.", number.as_str()));
            }
            top_level = self.find_rank(subordinates);
            match top_level {
                None => return refuse(format!("SUBORDINATES must also name the highest rank the {rank} may create.")),
                Some(top) if top <= level => return refuse(format!("A {rank} cannot be allowed to create a {}: the rank must be lower.", self.name(top))),
                Some(_) => {}
            }
        }
        let id = field("ORDER ID");
        if !re(r"^[A-Za-z0-9_.-]{1,60}$").is_match(id) {
            return refuse("ORDER ID must be a single short name made of letters, digits, dots, hyphens or underscores.");
        }
        if self.store.exists("SELECT 1 FROM agents WHERE session = ? AND order_id = ? AND (status <> 'pending' OR created > ?)", &[&me.session, &id, &(self.store.now() - PENDING_MS)])? {
            return refuse(format!("ORDER ID \"{id}\" was already used in this session. Choose another."));
        }
        let active = self.active_subordinates(&me.code)?;
        if active.len() as i64 >= me.max_sub {
            let list = active.iter().map(|item| format!("{} ({})", item.order(), item.status)).collect::<Vec<_>>().join(", ");
            return refuse(format!("You already have {} active subordinates, your maximum: {list}. Judge the finished ones, wait for one to finish, or do the work yourself.", active.len()));
        }
        let row = self.insert(Agent { code: self.new_code("A")?, kind: "work".into(), level, order_id: Some(id.to_string()), goal: Some(field("OVERALL GOAL").to_string()),
            task: Some(field("YOUR TASK").to_string()), order_text: Some(request.prompt.clone()), max_sub, top_level, ..fresh })?;
        self.store.log("order-given", &me.code, id, &format!("{rank}: {}", clip(field("YOUR TASK"), 200)))?;
        Ok(row)
    }

    /// On platforms that hide the order's text from hooks, the order is filed first and matched by name.
    pub fn commission_filed(&self, me: &Agent, request: &Order, call: Option<&str>, command: &str) -> Res<Agent> {
        if request.service || me.level == 3 || me.depth >= self.levels {
            return self.commission(me, &Order { prompt: String::new(), ..request.clone() }, call);
        }
        let filed = self.store.all("SELECT * FROM agents WHERE superior = ? AND key IS NULL AND status = 'pending' AND kind = 'work' AND created > ? ORDER BY created DESC",
            &[&me.code, &(self.store.now() - HOUR_MS)], agent)?;
        let Some(order) = filed.into_iter().find(|item| plain(item.order()) == plain(&request.name)) else {
            return refuse(format!("This platform hides the order from Mil-AI, so file it first, then create the agent with the ORDER ID as its task name and the same text as its message:\n{command} order give --me {} --text \"<the whole order>\"\nThe order's fields:\n{ORDER_TEMPLATE}", me.code));
        };
        let others = self.active_subordinates(&me.code)?.iter().filter(|item| item.code != order.code).count();
        if others as i64 >= me.max_sub {
            return refuse(format!("You already have {others} active subordinates, your maximum. Judge the finished ones or wait."));
        }
        self.store.run("UPDATE agents SET call_id = ?, type = ?, created = ? WHERE code = ?", &[&call, &request.agent_type, &self.store.now(), &order.code])?;
        Ok(order)
    }

    pub fn creation_failed(&self, session: &str, call: &str) -> Res<()> {
        let order = self.store.get("SELECT * FROM agents WHERE session = ? AND call_id = ? AND status = 'pending'", &[&session, &call], agent)?;
        match order {
            Some(order) => self.close(&order, if order.kind == "work" { "lost" } else { "closed" }, "the agent could not be created"),
            None => Ok(()),
        }
    }

    pub fn close(&self, agent: &Agent, status: &str, why: &str) -> Res<()> {
        let judgment = Some(why).filter(|text| !text.is_empty());
        self.store.run("UPDATE agents SET status = ?, ended = ?, judgment = COALESCE(?, judgment) WHERE code = ?", &[&status, &self.store.now(), &judgment, &agent.code])?;
        if agent.kind == "work" {
            self.store.log(&format!("order-{status}"), &agent.code, agent.order(), why)?;
        }
        Ok(())
    }

    /// Nearest superior still in service: when one is interrupted, its subordinates pass to the next one up.
    pub fn commander(&self, agent: &Agent) -> Res<Option<Agent>> {
        let mut next = agent.superior.clone();
        while let Some(superior) = next.map(|code| self.by_code(&code)).transpose()?.flatten() {
            if superior.superior.is_none() || superior.in_service() {
                return Ok(Some(superior));
            }
            next = superior.superior;
        }
        Ok(None)
    }

    pub fn commands(&self, code: &str, agent: &Agent) -> Res<bool> {
        Ok(self.commander(agent)?.is_some_and(|superior| superior.code == code))
    }

    pub fn awaiting_judgment(&self, code: &str) -> Res<Vec<Agent>> {
        let mut mine = Vec::new();
        for item in self.store.all("SELECT * FROM agents WHERE kind = 'work' AND status = 'reported' ORDER BY ended", &[], agent)? {
            if self.commands(code, &item)? {
                mine.push(item);
            }
        }
        Ok(mine)
    }

    /// Files a report. The answer is a reason to send the agent back, or None when the report is complete.
    pub fn report(&self, agent_row: &Agent, text: &str, force: bool) -> Res<Option<String>> {
        let fields = parse_fields(text, &REPORT_FIELDS);
        let field = |name: &str| fields.get(name).map_or("", String::as_str);
        let outcome = re(r"(?i)^\W*(completed|partial|blocked)\b").captures(field("OUTCOME")).map(|part| part[1].to_lowercase());
        if !force {
            let lacking = missing(&fields, &REPORT_FIELDS);
            if !lacking.is_empty() {
                return Ok(Some(format!("Your final message must be a report with every field. Missing: {}. Use one line per field: {}.", lacking.join(", "), REPORT_FIELDS.join(", "))));
            }
            if outcome.is_none() {
                return Ok(Some("OUTCOME must be completed, partial or blocked.".into()));
            }
            let unjudged = self.awaiting_judgment(&agent_row.code)?;
            if !unjudged.is_empty() {
                return Ok(Some(format!("Judge your subordinates before reporting: {}.", unjudged.iter().map(Agent::order).collect::<Vec<_>>().join(", "))));
            }
            let open = self.store.all("SELECT * FROM agents WHERE superior = ? AND problems_open = 1", &[&agent_row.code], agent)?;
            if !open.is_empty() && is_nothing(field("PROBLEMS")) {
                let list = open.iter().map(|item| format!("{}: {}", item.order(), one_line(item.problems.as_deref().unwrap_or("")))).collect::<Vec<_>>().join(" | ");
                return Ok(Some(format!("PROBLEMS says there are none, but these are still open and must be passed up: {list}")));
            }
        }
        let outcome = outcome.unwrap_or_else(|| "unclear".into());
        let problems = Some(field("PROBLEMS")).filter(|text| !text.is_empty()).unwrap_or("The report did not follow the format.");
        self.store.run("UPDATE agents SET report = ?, outcome = ?, problems = ?, status = 'reported', ended = ?, announced = 0 WHERE code = ?",
            &[&clip(text, 20000), &outcome, &problems, &self.store.now(), &agent_row.code])?;
        self.store.log("report", &agent_row.code, agent_row.order(), &outcome)?;
        Ok(None)
    }

    /// Records a superior's verdict. True means that the agent must now receive the correction.
    pub fn judge(&self, me: &Agent, order_id: &str, verdict: &str, with: &Verdict) -> Res<(Agent, bool)> {
        self.store.tx(|| {
            let mut found = None;
            for item in self.store.all("SELECT * FROM agents WHERE order_id = ? ORDER BY created DESC", &[&order_id], agent)? {
                if self.commands(&me.code, &item)? {
                    found = Some(item);
                    break;
                }
            }
            let Some(item) = found else { return refuse(format!("No subordinate of yours has the order \"{order_id}\".")) };
            if ["accepted", "taken-over", "lost"].contains(&item.status.as_str()) {
                return refuse(format!("Order \"{order_id}\" is already closed ({}).", item.status));
            }
            match verdict {
                "accepted" => {
                    if item.status != "reported" {
                        return refuse(format!("Order \"{order_id}\" has no report yet ({}).", item.status));
                    }
                    if with.evidence.is_none() {
                        return refuse("Say which concrete evidence you checked yourself: --evidence \"file, test or result\".");
                    }
                    let problems = item.problems.as_deref().unwrap_or("none");
                    let has_problems = !is_nothing(problems);
                    if has_problems && !matches!(with.problems, Some("open" | "resolved")) {
                        return refuse(format!("The report lists problems: {}\nAdd --problems resolved or --problems open. Open ones must appear in your own report.", one_line(problems)));
                    }
                    self.store.run("UPDATE agents SET problems_open = ? WHERE code = ?", &[&(has_problems && with.problems == Some("open")), &item.code])?;
                }
                "correct" => {
                    if item.status != "reported" {
                        return refuse(format!("Order \"{order_id}\" has no report to correct ({}).", item.status));
                    }
                    let Some(note) = with.note else { return refuse("Say what is missing: --note \"...\".") };
                    if item.corrections >= MAX_CORRECTIONS {
                        return refuse(format!("Order \"{order_id}\" was already corrected {MAX_CORRECTIONS} times. Take it over, change approach, or report to your superior."));
                    }
                    self.store.run("UPDATE agents SET status = 'correcting', corrections = corrections + 1, nags = 0, report = NULL WHERE code = ?", &[&item.code])?;
                    self.store.log("order-correct", &item.code, order_id, note)?;
                    return Ok((self.by_code(&item.code)?.expect("just updated"), true));
                }
                "taken-over" | "lost" => {}
                _ => return refuse("--verdict must be accepted, correct, taken-over or lost."),
            }
            self.close(&item, verdict, with.evidence.or(with.note).unwrap_or(""))?;
            Ok((self.by_code(&item.code)?.expect("just updated"), false))
        })
    }

    pub fn everyone(&self) -> Res<Vec<Agent>> {
        self.store.all("SELECT * FROM agents ORDER BY created, rowid", &[], agent)
    }

    fn describe(&self, item: &Agent) -> Res<String> {
        let what = match item.kind.as_str() {
            "general" => format!("session on {}{}", item.platform, item.project.as_ref().map_or(String::new(), |project| format!(", {project}"))),
            "service" => format!("service agent {}", one_line(item.agent_type.as_deref().unwrap_or(""))).trim().to_string(),
            _ => format!("{}: {}", item.order(), one_line(&clip(item.task.as_deref().unwrap_or("").lines().next().unwrap_or(""), 80))),
        };
        let outcome = item.outcome.as_ref().map_or(String::new(), |outcome| format!(" ({outcome})"));
        let start = self.store.time("%H:%M", item.started.unwrap_or(item.created), true)?;
        let end = item.ended.map(|moment| self.store.time("%H:%M", moment, true)).transpose()?.unwrap_or_default();
        Ok(format!("{} {} | {what} | {}{outcome} | {start}-{end}", self.name(item.level), item.code, item.status))
    }

    pub fn chart(&self, rows: &[Agent], root: &Agent) -> Res<String> {
        let mut lines = vec![self.describe(root)?];
        self.branch(rows, &root.code, "", &mut lines)?;
        Ok(lines.join("\n"))
    }

    fn branch(&self, rows: &[Agent], code: &str, prefix: &str, lines: &mut Vec<String>) -> Res<()> {
        let children: Vec<&Agent> = rows.iter().filter(|row| row.superior.as_deref() == Some(code)).collect();
        for (index, child) in children.iter().enumerate() {
            let last = index + 1 == children.len();
            lines.push(format!("{prefix}{}{}", if last { "└── " } else { "├── " }, self.describe(child)?));
            self.branch(rows, &child.code, &format!("{prefix}{}", if last { "    " } else { "│   " }), lines)?;
        }
        Ok(())
    }
}

/// Task names on some platforms allow only lowercase letters, digits and underscores.
pub fn plain(name: &str) -> String {
    re("[^a-z0-9]+").replace_all(&name.to_lowercase(), "_").into_owned()
}
