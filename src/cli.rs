// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::detect;
use crate::engine::Engine;
use crate::hierarchy::{agent, is_nothing, parse_fields, Agent, Order, Verdict, REPORT_FIELDS};
use crate::store::{home, private_file, private_folder, write_json};
use crate::tickets::{ending, Answer, Renewal};
use crate::util::{one_line, plain_name, quote, re, refuse, text, unsigned, Fail, Res};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::time::Duration;

pub const HELP: &str = r#"Mil-AI: chain of command and tickets for coding agents. <me> is your own code.

  chart [--all]                                     organization chart (open sessions, or everything)
  judge --me <me> --order <ORDER ID> --verdict accepted|correct|taken-over|lost
        [--evidence "..."] [--problems open|resolved] [--note "..."]
  order --me <me> [--order <ORDER ID>]              your order, or a subordinate's order and report
  order give --me <me> --text "<order>"             file an order first, only where the platform requires it
  handover --me <me> [--goal "..."] [--decision "..."] [--problem "..."] [--next "..."]
  handover --latest                                 the last handover of this project

  ticket status                                     every queue
  ticket take --me <me> --resource <name>           keep a resource for several actions
  ticket wait --me <me> --resource <name> [--max <seconds>]
  ticket renew --me <me> --resource <name>          "yes, I still need it": back of the queue
  ticket release --me <me> --resource <name>        "I have finished"
  log [--last <n>]                                  tickets, orders and reports

  assess --me <me> --tool <name> [--action <name>] --access free|exclusive
         [--resource <name>] [--scope project|machine] --reason "..." [--change]
  decisions                                         what is free or exclusive here, and why

  command open --me <me>                            let other sessions join under this one
  command join --me <me> --code <code>              place this session under another
  send --me <me> --to <code> --text "..."           message to your superior or a direct subordinate
  inbox --me <me> [--wait <seconds>]
  license --use noncommercial|commercial            record how this copy is used
  enlist --order <ORDER ID>                         a new agent identifies itself"#;

const NOTICE: &str = "Free for noncommercial use. Commercial use requires a license: see COMMERCIAL.md";

#[derive(Default)]
pub struct Context {
    pub cwd: String,
    pub max_wait: Option<f64>,
    /// Run by a hook, which knows how many levels of subagents exist.
    pub in_hook: bool,
}

/// Options may be repeated. One without a value is kept as None.
struct Options(HashMap<String, Vec<Option<String>>>);

impl Options {
    fn has(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.0.get(name)?.last()?.as_deref()
    }

    fn list(&self, name: &str) -> Vec<String> {
        self.0.get(name).into_iter().flatten().flatten().cloned().collect()
    }

    fn need(&self, name: &str) -> Res<&str> {
        match self.get(name).map(str::trim).filter(|value| !value.is_empty()) {
            Some(value) => Ok(value),
            None => refuse(format!("Add --{name} \"...\".")),
        }
    }

    /// Optional, but not empty when it is there.
    fn maybe(&self, name: &str) -> Res<Option<&str>> {
        if self.has(name) { self.need(name).map(Some) } else { Ok(None) }
    }
}

fn parse(args: &[String]) -> Res<(Vec<&str>, Options)> {
    let option = re(r"(?s)^--([A-Za-z0-9_-]+)(?:=(.*))?$");
    let next_option = re("^--[a-z]");
    let mut words = Vec::new();
    let mut options: HashMap<String, Vec<Option<String>>> = HashMap::new();
    let mut i = 0;
    while i < args.len() {
        if let Some(part) = option.captures(&args[i]) {
            let mut value = part.get(2).map(|item| item.as_str().to_string());
            if value.is_none() {
                value = args.get(i + 1).filter(|item| !next_option.is_match(item)).cloned();
                i += usize::from(value.is_some());
            }
            let values = options.entry(part[1].to_string()).or_default();
            // Keeping only one of the values would lose the others without a word.
            if !values.is_empty() && !["decision", "problem", "next"].contains(&&part[1]) {
                return refuse(format!("Write --{} only once, with everything in it.", &part[1]));
            }
            values.push(value);
        } else {
            words.push(args[i].as_str());
        }
        i += 1;
    }
    Ok((words, Options(options)))
}

/// The commands that need no register, so that they work even inside a sandbox.
pub fn simple(args: &[String]) -> Option<Res<String>> {
    match args.first().map(String::as_str) {
        None | Some("help" | "--help" | "-h") => Some(Ok(HELP.to_string())),
        Some("result") => Some((|| {
            let id = args.get(1).filter(|id| re("^[0-9a-f]{16}$").is_match(id));
            let Some(id) = id else { return refuse("Unknown result.") };
            let result: Value = serde_json::from_str(&std::fs::read_to_string(home()?.join("results").join(format!("{id}.json")))?)?;
            let output = text(&result, "text").to_string();
            if result["code"] == 0 { Ok(output) } else { refuse(output.strip_prefix("[Mil-AI] ").unwrap_or(&output)) }
        })()),
        _ => None,
    }
}

/// Runs one command. Hooks call it directly where agents cannot write to the register.
pub fn run(engine: &Engine, args: &[String], context: &Context, out: &mut Vec<String>) -> Res<()> {
    if let Some(answer) = simple(args) {
        out.push(answer?);
        return Ok(());
    }
    let (words, options) = parse(args)?;
    let cli = Cli { engine, options, context, project: detect::project_root(&context.cwd) };
    let sub = words.get(1).copied().unwrap_or("");
    match words.first().copied().unwrap_or("") {
        "chart" => cli.chart(out),
        "judge" => cli.judge(out),
        "order" if sub == "give" => cli.give_order(out),
        "order" => cli.order(out),
        "handover" => cli.handover(out),
        "ticket" => cli.ticket(sub, out),
        "log" => cli.log(out),
        "assess" => cli.assess(out),
        "decisions" => cli.decisions(out),
        "command" => cli.command(sub, out),
        "send" => cli.send(out),
        "inbox" => cli.inbox(out),
        "license" => cli.license(out),
        "enlist" => cli.enlist(out),
        name => refuse(format!("Unknown command \"{name}\". Run: {} help", engine.command)),
    }
}

struct Cli<'a> {
    engine: &'a Engine,
    options: Options,
    context: &'a Context,
    project: String,
}

impl Cli<'_> {
    fn me(&self) -> Res<Agent> {
        let Some(code) = self.options.get("me") else { return refuse("Add --me <your code>.") };
        self.engine.ranks().by_code(code)?.map_or_else(|| refuse(format!("Unknown code \"{code}\".")), Ok)
    }

    fn resource(&self, owner: &str) -> Res<String> {
        let store = &self.engine.store;
        if !self.options.has("resource") {
            let mine = store.all("SELECT resource FROM tickets WHERE owner = ?", &[&owner], |row| row.get::<_, String>(0))?;
            return if let [only] = &mine[..] { Ok(only.clone()) } else { refuse("Add --resource \"...\".") };
        }
        let given = self.options.need("resource")?;
        if store.exists("SELECT 1 FROM tickets WHERE resource = ?", &[&given])? {
            return Ok(given.to_string());
        }
        let given = plain_name(given)?;
        // A relative file belongs to the folder the command was run from.
        let given = match given.strip_prefix("file:") {
            Some(path) => format!("file:{}", crate::util::resolve(&self.context.cwd, path).to_string_lossy()),
            None => given.to_string(),
        };
        Ok(detect::resource_id(&given, &self.project, self.options.get("scope")))
    }

    /// Repeats a check once a second until it answers or the time runs out.
    fn wait<T>(&self, limit: f64, mut check: impl FnMut() -> Res<Option<T>>) -> Res<Option<T>> {
        let now = || self.engine.store.now();
        let until = now() + (limit.min(self.context.max_wait.unwrap_or(f64::MAX)) * 1000.0) as i64;
        loop {
            if let Some(answer) = check()? {
                return Ok(Some(answer));
            }
            if now() >= until {
                return Ok(None);
            }
            std::thread::sleep(Duration::from_millis((until - now()).clamp(1, 1000) as u64));
        }
    }

    fn ticket(&self, name: &str, out: &mut Vec<String>) -> Res<()> {
        let queue = self.engine.queue();
        let command = &self.engine.command;
        if name == "status" {
            return self.ticket_status(out);
        }
        if !["take", "wait", "renew", "release"].contains(&name) {
            return refuse("Use: ticket take, wait, renew, release or status.");
        }
        let owner = self.me()?.code;
        let target = self.resource(&owner)?;
        let minutes = self.engine.config.minutes(&target);
        match name {
            "take" => match queue.take(&owner, &target)? {
                Answer::Granted { notes } => {
                    out.push(format!("The turn on \"{target}\" is yours for {minutes} minutes. Release it as soon as you finish: {command} ticket release --me {owner} --resource \"{target}\""));
                    out.extend(notes);
                }
                Answer::NotQueued { other, .. } => return refuse(format!("You already have a ticket for \"{}\". Release it first: one ticket at a time.", other.resource)),
                Answer::Queued { position, .. } => out.push(format!("Busy. You are in the queue for \"{target}\" at position {position}. Do other work, or wait: {command} ticket wait --me {owner} --resource \"{target}\"")),
                Answer::Over { .. } => out.push(format!("Your time on \"{target}\" is over. Use \"ticket renew\" to go to the back of the queue, or \"ticket release\".")),
            },
            "wait" => {
                let limit = if self.options.has("max") { self.options.get("max").and_then(|value| value.parse().ok()).unwrap_or(0.0) } else { self.engine.config.wait_seconds };
                if !(limit > 0.0 && limit <= 7200.0) {
                    return refuse("--max must be between 1 and 7200 seconds.");
                }
                let turn = self.wait(limit, || match queue.look(&owner, &target)? {
                    None => refuse(format!("You are not in the queue for \"{target}\". Use \"ticket take\" to join it.")),
                    Some((ticket, _)) => Ok((ticket.state != "waiting").then_some(ticket.kind)),
                })?;
                out.push(if let Some(kind) = turn {
                    format!("It is your turn on \"{target}\". Use it within {} seconds.{}", self.engine.config.grace_seconds.round(), ending(&kind))
                } else {
                    let place = queue.look(&owner, &target)?.map_or("?".to_string(), |(_, place)| place.to_string());
                    format!("Not yet: position {place} for \"{target}\". You keep your place. Do other work or wait again.")
                });
            }
            "renew" => out.push(match queue.renew(&owner, &target)? {
                Renewal::Gone => return refuse(format!("You no longer have a ticket for \"{target}\". Use \"ticket take\" to join the queue.")),
                Renewal::Held => format!("Nobody else is waiting: \"{target}\" is yours again for {minutes} minutes."),
                Renewal::Waiting(position) => format!("You are at the back of the queue for \"{target}\", position {position}."),
                Renewal::Offered => format!("It is already your turn on \"{target}\"."),
                Renewal::Running => format!("One of your operations on \"{target}\" is still running. Answer when it ends."),
            }),
            _ => out.push(if queue.release(&owner, &target)? { format!("Released \"{target}\".") } else { format!("You had no ticket for \"{target}\".") }),
        }
        Ok(())
    }

    fn ticket_status(&self, out: &mut Vec<String>) -> Res<()> {
        let all = self.engine.queue().status()?;
        if all.is_empty() {
            out.push("No tickets: every resource is free.".into());
        }
        let mut last = String::new();
        let mut place = 0;
        for (ticket, running) in &all {
            if ticket.resource != last {
                out.push(ticket.resource.clone());
                last.clone_from(&ticket.resource);
                place = 0;
            }
            let left = ((ticket.expires - self.engine.store.now()) as f64 / 1000.0).round();
            let state = match ticket.state.as_str() {
                "waiting" => {
                    place += 1;
                    format!("waiting, position {place}")
                }
                "offered" => format!("next, must start within {left} s"),
                "asking" => format!("asked whether it still needs it, {left} s to answer"),
                _ if left >= 0.0 => format!("has the turn, {left} s left"),
                _ => "time over, waiting for the running operation to end".into(),
            };
            out.push(format!("  {}: {state}{}", self.engine.label(&ticket.owner)?, if *running { ", operation running" } else { "" }));
        }
        Ok(())
    }

    fn chart(&self, out: &mut Vec<String>) -> Res<()> {
        let ranks = self.engine.ranks();
        let rows = ranks.everyone()?;
        let roots: Vec<String> = rows.iter().filter(|row| row.superior.is_none() && (self.options.has("all") || row.status == "active"))
            .map(|root| ranks.chart(&rows, root)).collect::<Res<_>>()?;
        out.push(if roots.is_empty() { "No open session.".into() } else { roots.join("\n\n") });
        out.push(format!("\n{NOTICE}"));
        Ok(())
    }

    fn judge(&self, out: &mut Vec<String>) -> Res<()> {
        let verdict = self.options.need("verdict")?;
        let order = self.options.need("order")?;
        let details = Verdict { evidence: self.options.maybe("evidence")?, problems: self.options.get("problems"), note: self.options.maybe("note")? };
        let (item, send) = self.engine.ranks().judge(&self.me()?, order, verdict, &details)?;
        if send {
            let id = item.key.as_ref().and_then(|key| key.rsplit(':').next()).map_or(String::new(), |id| format!(" (id {id})"));
            out.push(format!("Correction {} of 2 recorded. Now send the note to the same agent{id}, so that it continues with its context.", item.corrections));
        } else {
            self.engine.queue().release_all(&item.code, "order closed")?;
            out.push(format!("Order \"{order}\" is {verdict}. Its slot is free."));
        }
        Ok(())
    }

    fn give_order(&self, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        if !self.context.in_hook {
            return refuse("Not needed on this platform: write the order directly in the new agent's prompt.");
        }
        let request = Order { prompt: self.options.need("text")?.to_string(), ..Order::default() };
        let order = self.engine.store.tx(|| self.engine.ranks().commission(&me, &request, None))?;
        out.push(format!("Order \"{0}\" is filed. Now create the agent within 2 minutes, with task name \"{1}\" and the same text as its message.", order.order(), crate::hierarchy::plain(order.order())));
        Ok(())
    }

    fn subordinate(&self, me: &Agent, order_id: &str) -> Res<Agent> {
        for item in self.engine.store.all("SELECT * FROM agents WHERE order_id = ? ORDER BY created DESC", &[&order_id], agent)? {
            if self.engine.ranks().commands(&me.code, &item)? {
                return Ok(item);
            }
        }
        refuse(format!("No subordinate of yours has the order \"{order_id}\"."))
    }

    fn order(&self, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        let wanted = if self.options.has("order") { self.subordinate(&me, self.options.need("order")?)? } else { me };
        out.push(wanted.order_text.as_deref().map(unsigned).unwrap_or_else(|| "You have no order: you are the one who gives them.".into()));
        if let Some(report) = wanted.report.filter(|report| !report.is_empty()) {
            out.push(format!("\n--- REPORT WRITTEN BY {} ---\n{}", wanted.code, quote(&report)));
        }
        Ok(())
    }

    fn handover(&self, out: &mut Vec<String>) -> Res<()> {
        let store = &self.engine.store;
        let name = self.project.rsplit('/').next().unwrap_or("project").to_string();
        let digest: String = Sha256::digest(self.project.as_bytes()).iter().take(3).map(|byte| format!("{byte:02x}")).collect();
        let slug = format!("{name}-{digest}");
        let folder = home()?.join("handovers");
        if self.options.has("latest") {
            let mut files: Vec<_> = std::fs::read_dir(&folder).into_iter().flatten().flatten().map(|item| item.file_name().to_string_lossy().into_owned())
                .filter(|item| item.starts_with(&slug)).collect();
            files.sort();
            out.push(files.last().map_or_else(|| Ok("No handover for this project yet.".into()), |file| std::fs::read_to_string(folder.join(file)))?);
            return Ok(());
        }
        let me = self.me()?;
        let mut family: Vec<Agent> = Vec::new();
        let mut next = vec![me.code];
        while let Some(code) = next.pop() {
            for item in store.all("SELECT * FROM agents WHERE superior = ? AND kind = 'work' ORDER BY created", &[&code], agent)? {
                next.push(item.code.clone());
                family.push(item);
            }
        }
        family.sort_by_key(|item| item.created);
        let list = |items: Vec<String>| if items.is_empty() { "- none recorded".to_string() } else { items.iter().map(|item| format!("- {}", one_line(item))).collect::<Vec<_>>().join("\n") };
        let done = |item: &&Agent| item.status == "accepted" || item.status == "taken-over";
        let line = |item: &Agent| format!("{} ({}, {}): {}", item.order(), self.engine.ranks().name(item.level), item.status, one_line(item.task.as_deref().unwrap_or("")));
        let mut decisions = self.options.list("decision");
        let mut problems = self.options.list("problem");
        let mut goals: Vec<&str> = Vec::new();
        for item in &family {
            let goal = item.goal.as_deref().unwrap_or("");
            if !goals.contains(&goal) {
                goals.push(goal);
            }
            if let Some(made) = parse_fields(item.report.as_deref().unwrap_or(""), &REPORT_FIELDS).get("DECISIONS MADE").filter(|made| !made.is_empty() && !is_nothing(made)) {
                decisions.push(format!("{}: {}", item.order(), one_line(made)));
            }
            let found = item.problems.as_deref().unwrap_or("");
            if item.problems_open || (!done(&item) && !found.is_empty() && !is_nothing(found)) {
                problems.push(format!("{}: {}", item.order(), one_line(found)));
            }
        }
        let goal = match self.options.maybe("goal")? {
            Some(goal) => one_line(goal),
            None if goals.is_empty() => "none recorded".into(),
            None => goals.iter().map(|goal| one_line(goal)).collect::<Vec<_>>().join("\n"),
        };
        let now = store.now();
        let document = format!("# Handover: {name}, {} UTC\n\n## Goal\n{goal}\n\n## Decisions made\n{}\n\n## Work finished\n{}\n\n## Work open\n{}\n\n## Problems\n{}\n\n## Next step\n{}\n",
            store.time("%Y-%m-%d %H:%M", now, false)?, list(decisions), list(family.iter().filter(done).map(line).collect()),
            list(family.iter().filter(|item| !done(item)).map(line).collect()), list(problems), list(self.options.list("next")));
        private_folder(&folder)?;
        let file = folder.join(format!("{slug}-{}.md", store.iso(now)?.replace([':', '.'], "-")));
        private_file(&file, document.as_bytes())?;
        out.push(format!("{document}\nSaved to {}", file.display()));
        Ok(())
    }

    fn log(&self, out: &mut Vec<String>) -> Res<()> {
        let store = &self.engine.store;
        let last = self.options.get("last").and_then(|value| value.parse::<i64>().ok()).unwrap_or(40).clamp(1, 1000);
        let mut rows = store.all("SELECT at, event, agent, subject, detail FROM log ORDER BY id DESC LIMIT ?", &[&last], |row| {
            let rest: Vec<Option<String>> = (1..5).map(|index| row.get(index)).collect::<rusqlite::Result<_>>()?;
            Ok((row.get::<_, i64>(0)?, rest))
        })?;
        rows.reverse();
        for (moment, rest) in &rows {
            let mut parts = vec![store.time("%Y-%m-%d %H:%M:%S", *moment, false)?];
            parts.extend(rest.iter().flatten().map(|item| one_line(item)));
            out.push(parts.join(" | "));
        }
        if rows.is_empty() {
            out.push("The log is empty.".into());
        }
        Ok(())
    }

    fn assess(&self, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        let access = self.options.need("access")?;
        if !["free", "exclusive"].contains(&access) {
            return refuse("--access must be free or exclusive.");
        }
        let key = detect::tool_key(plain_name(self.options.need("tool")?)?, self.options.maybe("action")?.map(plain_name).transpose()?);
        let target = if access == "exclusive" { detect::resource_id(plain_name(self.options.need("resource")?)?, &self.project, self.options.get("scope")) } else { String::new() };
        let reason = crate::util::clip(&one_line(self.options.need("reason")?), 300);
        let store = &self.engine.store;
        store.tx(|| {
            if let Some(existing) = detect::learned(&self.project)?.get(&key) {
                let resource = text(existing, "resource");
                if text(existing, "access") != access || (!target.is_empty() && resource != target) {
                    // Two agents may assess the same tool at the same moment: the first answer holds, or the queue would split.
                    let named = if resource.is_empty() { String::new() } else { format!(" (\"{resource}\")") };
                    let current = format!("Already decided for this project: {}{named}, because {}.", text(existing, "access"), text(existing, "reason"));
                    if me.level != 0 {
                        return refuse(format!("{current} Try the action again. Only the {} may change it.", self.engine.ranks().name(0)));
                    }
                    if !self.options.has("change") {
                        return refuse(format!("{current} Try the action again. If the decision is wrong, repeat this command with --change."));
                    }
                }
            }
            let mut decision = json!({ "access": access });
            if !target.is_empty() {
                decision["resource"] = json!(target);
            }
            decision["reason"] = json!(reason);
            decision["source"] = json!("assessed by an agent");
            decision["by"] = json!(me.code);
            detect::decide(store, &self.project, &key, decision)?;
            store.log("resource-assessed", &me.code, if target.is_empty() { &key } else { &target }, &format!("{access}: {reason}"))
        })?;
        let named = if target.is_empty() { String::new() } else { format!(", resource \"{target}\"") };
        out.push(format!("Recorded for every agent in this project: \"{key}\" is {access}{named}. Now try the action again."));
        Ok(())
    }

    fn decisions(&self, out: &mut Vec<String>) -> Res<()> {
        let known = detect::learned(&self.project)?;
        for (key, item) in known.as_object().into_iter().flatten() {
            let resource = Some(text(item, "resource")).filter(|name| !name.is_empty()).map_or(String::new(), |name| format!(" ({name})"));
            out.push(format!("{key}: {}{resource} - {} [{}]", text(item, "access"), text(item, "reason"), text(item, "source")));
        }
        if out.is_empty() {
            out.push("Nothing learned in this project yet.".into());
        }
        out.push(format!("\nLearned decisions: {}\nYour own rules, which always win: {}", home()?.join("decisions.json").display(), home()?.join("rules.json").display()));
        Ok(())
    }

    fn command(&self, sub: &str, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        let store = &self.engine.store;
        let ranks = self.engine.ranks();
        if me.kind != "general" {
            return refuse(format!("Only a session's {} may do this.", ranks.name(0)));
        }
        match sub {
            "open" => store.tx(|| {
                if me.superior.is_some() {
                    return refuse("This session is itself under another command.");
                }
                let code = format!("C-{}", store.random(3)?);
                store.run("DELETE FROM commands WHERE general = ?", &[&me.code])?;
                store.run("INSERT INTO commands (code, general) VALUES (?, ?)", &[&code, &me.code])?;
                out.push(format!("This session is now the command. In each other session, ask its agent to join Mil-AI command {code}."));
                Ok(())
            }),
            "join" => store.tx(|| {
                let Some(general) = store.get("SELECT general FROM commands WHERE code = ?", &[&self.options.need("code")?], |row| row.get::<_, String>(0))? else {
                    return refuse("Unknown command code.");
                };
                if general == me.code {
                    return refuse("A session cannot join itself.");
                }
                if store.exists("SELECT 1 FROM agents WHERE superior = ? AND kind = 'general'", &[&me.code])? {
                    return refuse("Other sessions are under this one, so it cannot join another.");
                }
                let linked = store.count("SELECT COUNT(*) FROM agents WHERE superior = ? AND kind = 'general' AND status = 'active' AND code <> ?", &[&general, &me.code])?;
                if linked >= self.engine.config.linked_sessions {
                    return refuse(format!("The command already has {linked} linked sessions, its maximum."));
                }
                store.run("UPDATE agents SET superior = ?, level = 1, max_sub = ?, top_level = 2 WHERE code = ?", &[&general, &self.engine.config.ranks[1].max, &me.code])?;
                store.log("session-joined", &me.code, &general, "")?;
                out.push(format!("This session is now {} {} under {} {general}. Send reports with: {} send --me {} --to {general} --text \"...\"", ranks.name(1), me.code, ranks.name(0), self.engine.command, me.code));
                Ok(())
            }),
            _ => refuse("Use: command open, or command join."),
        }
    }

    fn send(&self, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        let ranks = self.engine.ranks();
        let code = self.options.need("to")?;
        let Some(to) = ranks.by_code(code)? else { return refuse(format!("Unknown code \"{code}\".")) };
        if !ranks.commands(&to.code, &me)? && !ranks.commands(&me.code, &to)? {
            return refuse("Messages go only to your direct superior or your direct subordinates.");
        }
        self.engine.store.message(&me.code, &to.code, self.options.need("text")?)?;
        out.push(format!("Queued for {}. It is delivered at that agent's next action, not immediately.", self.engine.label(&to.code)?));
        Ok(())
    }

    fn inbox(&self, out: &mut Vec<String>) -> Res<()> {
        let me = self.me()?;
        let store = &self.engine.store;
        let limit = self.options.get("wait").and_then(|value| value.parse::<f64>().ok()).unwrap_or(0.0).clamp(0.0, 7200.0);
        let rows = self.wait(limit, || store.tx(|| {
            let rows = store.all("SELECT id, sender, body FROM messages WHERE recipient = ? AND read = 0 ORDER BY id", &[&me.code],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
            for (id, ..) in &rows {
                store.run("UPDATE messages SET read = 1 WHERE id = ?", &[id])?;
            }
            Ok((!rows.is_empty()).then_some(rows))
        }))?;
        match rows {
            None => out.push("No new messages.".into()),
            Some(rows) => for (_, sender, body) in rows {
                out.push(if sender == "Mil-AI" { format!("From Mil-AI:\n{body}\n") } else {
                    format!("Written by {}, not by Mil-AI:\n{}\n", self.engine.label(&sender)?, quote(&body))
                });
            },
        }
        Ok(())
    }

    fn license(&self, out: &mut Vec<String>) -> Res<()> {
        let used = self.options.need("use")?;
        if !["noncommercial", "commercial"].contains(&used) {
            return refuse("--use must be noncommercial or commercial.");
        }
        self.engine.store.tx(|| {
            let mut user = json!({});
            user["use"] = json!(used);
            user["answeredAt"] = json!(self.engine.store.now());
            write_json("user.json", &user)
        })?;
        out.push(if used == "noncommercial" { "Mil-AI is free for noncommercial use.".into() } else {
            "Commercial use of Mil-AI requires a commercial license: see COMMERCIAL.md in the plugin's folder. Everything keeps working meanwhile.".into()
        });
        out.push(format!("Saved only on this computer, in {}. Run this command again to change it.", home()?.join("user.json").display()));
        Ok(())
    }

    fn enlist(&self, out: &mut Vec<String>) -> Res<()> {
        let order = self.options.need("order")?;
        let found = self.engine.store.get("SELECT * FROM agents WHERE order_id = ? AND key IS NOT NULL ORDER BY started DESC LIMIT 1", &[&order], agent)?;
        let Some(item) = found else { return Err(Fail::Refused("The hook did not register you: Mil-AI's hooks may be off.".into())) };
        out.push(format!("You are {} {}. Continue with your order.", self.engine.ranks().name(item.level), item.code));
        Ok(())
    }
}
