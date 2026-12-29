// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::config::Config;
use crate::detect::{self, Access};
use crate::event::{Decision, Event, Kind, Moment};
use crate::hierarchy::{Agent, Identity, Order, Ranks, ACTIVE, REPORT_FIELDS};
use crate::store::{home, private_file, private_folder, read_json, repairable, write_json, Store};
use crate::tickets::{ending, Answer, Queue};
use crate::util::{broken, clean, one_line, quote, re, refuse, shell_path, text, truthy, Fail, Res};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

pub struct Engine {
    pub config: Config,
    pub store: Store,
    pub levels: i64,
    /// How to call this program from the agent's shell.
    pub command: String,
}

pub fn program() -> String {
    std::env::current_exe().map(|path| path.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| "mil-ai".into())
}

/// A word without quotes that every shell passes on as it is written.
fn bare(word: &str) -> bool {
    let name = |text: &str| text.bytes().all(|item| item.is_ascii_alphanumeric() || b"_-".contains(&item));
    let plain = |text: &str| text.bytes().all(|item| item.is_ascii_alphanumeric() || b"_./:@+-".contains(&item));
    match word.strip_prefix("--") {
        Some(option) => {
            let (option, value) = option.split_once('=').unwrap_or((option, ""));
            !option.is_empty() && name(option) && plain(value)
        }
        None => !word.starts_with(['=', '@', '+', '-']) && plain(&word.replace('=', "")),
    }
}

/// The words of a command that is only a call to this program, or None if it contains anything else.
pub fn own_command(command: &str) -> Option<Vec<String>> {
    // To a shell, a special space such as U+00A0 is part of a word: before the program it would name another program.
    let trimmed = command.trim_matches([' ', '\t', '\n']);
    // PowerShell needs "&" before a quoted program.
    let line = if cfg!(windows) { trimmed.strip_prefix('&').unwrap_or(trimmed) } else { trimmed };
    // Shells drop some invisible characters, which could hide an option.
    if line.chars().any(|item| item.is_ascii_control() && !matches!(item, '\t' | '\n')) {
        return None;
    }
    // Only spaces separate words: a line break would start another command.
    // Whatever two shells could read in different ways is refused: this check and the program must see the same words.
    // Outside quotes only plain letters and signs are accepted: a backslash disappears in Bash, "--%" ends quoting in
    // PowerShell and a wildcard could become the name of a file that looks like an option. Inside quotes, Windows PowerShell
    // breaks the text at a double quote or at a final backslash, and Bash joins a line that ends with a backslash.
    // PowerShell also drops empty words. Typographic quotes count as quotes in PowerShell.
    let mut words = Vec::new();
    let mut rest = line.chars().peekable();
    loop {
        while matches!(rest.peek(), Some(' ' | '\t')) {
            rest.next();
        }
        let Some(first) = rest.next() else { break };
        let mut word = String::new();
        match first {
            '"' => loop {
                match rest.next()? {
                    '"' => break,
                    '`' | '$' | '\u{201C}'..='\u{201F}' => return None,
                    '\\' if matches!(rest.peek(), Some('"' | '\\' | '\n')) => return None,
                    other => word.push(other),
                }
            },
            '\'' => loop {
                match rest.next()? {
                    '\'' => break,
                    '"' | '\u{2018}'..='\u{201B}' => return None,
                    '\\' if rest.peek() == Some(&'\'') => return None,
                    other => word.push(other),
                }
            },
            _ => {
                let mut next = Some(first);
                while let Some(item) = next {
                    word.push(item);
                    next = if matches!(rest.peek(), None | Some(' ' | '\t')) { None } else { rest.next() };
                }
                if !bare(&word) {
                    return None;
                }
            }
        }
        if word.is_empty() || !matches!(rest.peek(), None | Some(' ' | '\t')) {
            return None;
        }
        words.push(word);
    }
    // Links and ".." are not followed: the shell could follow them to a different file than the one checked here.
    let spelling = |path: &str| if cfg!(windows) { shell_path(path).replace('\\', "/").to_lowercase() } else { path.to_string() };
    let own = PathBuf::from(program());
    // On macOS and Linux a small script beside the program chooses the right one for the machine.
    let launcher = own.with_file_name("mil-ai");
    let called = spelling(words.first()?);
    let matches = called == spelling(&own.to_string_lossy()) || called == spelling(&launcher.to_string_lossy());
    matches.then(|| words.split_off(1))
}

fn after_option<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter().position(|item| item == name).and_then(|index| args.get(index + 1)).map(String::as_str)
}

fn allow(context: Vec<String>) -> Decision {
    Decision { context: clean(&context.into_iter().filter(|item| !item.is_empty()).collect::<Vec<_>>().join("\n\n")), ..Decision::default() }
}

fn deny(reason: impl AsRef<str>, context: Vec<String>) -> Decision {
    let mut lines = vec![format!("[Mil-AI] {}", reason.as_ref())];
    lines.extend(context.into_iter().filter(|item| !item.is_empty()));
    Decision { block: true, reason: clean(&lines.join("\n\n")), ..Decision::default() }
}

impl Engine {
    pub fn open(config: Config, platform: &str, levels: i64) -> Res<Engine> {
        // These two open PowerShell on Windows, where a quoted program needs "&" before it.
        let ampersand = cfg!(windows) && ["codex", "gemini-cli"].contains(&platform);
        Ok(Engine { config, store: Store::open()?, levels, command: format!("{}\"{}\"", if ampersand { "& " } else { "" }, program()) })
    }

    pub fn ranks(&self) -> Ranks<'_> {
        Ranks { store: &self.store, config: &self.config, levels: self.levels }
    }

    pub fn queue(&self) -> Queue<'_> {
        Queue { store: &self.store, config: &self.config }
    }

    fn identify(&self, event: &Event) -> Res<Identity> {
        self.ranks().identify(&event.who, &detect::project_root(event.folder()), event.moment)
    }

    /// Things the agent must know now: a question about its ticket, its turn, messages, reports to judge.
    fn notices(&self, me: &Agent) -> Res<Vec<String>> {
        let command = &self.command;
        let seconds = |until: i64| ((until - self.store.now()) as f64 / 1000.0).ceil().max(0.0);
        let mut lines: Vec<String> = self.queue().pending(&me.code)?.iter().map(|ticket| {
            let (name, left) = (&ticket.resource, seconds(ticket.expires));
            if ticket.state == "asking" {
                format!("[Mil-AI] Your time on \"{name}\" is over. Do you still need it? Answer within {left} seconds; no answer counts as no.\n\
                    Yes, back of the queue: {command} ticket renew --me {me} --resource \"{name}\"\n\
                    No: {command} ticket release --me {me} --resource \"{name}\"", me = me.code)
            } else {
                format!("[Mil-AI] It is your turn on \"{name}\". Use it within {left} seconds or the turn passes on.{}", ending(&ticket.kind))
            }
        }).collect();
        let unread = || -> Res<_> {
            let inbox = self.store.all("SELECT id, sender, body FROM messages WHERE recipient = ? AND read = 0 ORDER BY id", &[&me.code],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)))?;
            let reports: Vec<Agent> = self.ranks().awaiting_judgment(&me.code)?.into_iter().filter(|item| !item.announced).collect();
            Ok((inbox, reports))
        };
        let (mut inbox, mut reports) = unread()?;
        if !inbox.is_empty() || !reports.is_empty() {
            self.store.tx(|| {
                // Another process may have delivered them in the meantime.
                (inbox, reports) = unread()?;
                for (id, ..) in &inbox {
                    self.store.run("UPDATE messages SET read = 1 WHERE id = ?", &[id])?;
                }
                for item in &reports {
                    self.store.run("UPDATE agents SET announced = 1 WHERE code = ?", &[&item.code])?;
                }
                Ok(())
            })?;
        }
        lines.extend(inbox.iter().map(|(_, sender, body)| if sender == "Mil-AI" {
            format!("[Mil-AI] Message from Mil-AI:\n{body}")
        } else {
            format!("[Mil-AI] Message written by {sender}, not by Mil-AI:\n{}", quote(body))
        }));
        for item in &reports {
            lines.push(format!("[Mil-AI] {} {} reported on \"{}\": {}. Compare it with DONE WHEN, check one concrete piece of evidence yourself, then judge:\n\
                {command} judge --me {} --order {} --verdict accepted --evidence \"what you checked\"",
                self.ranks().name(item.level), item.code, item.order(), item.outcome.as_deref().unwrap_or(""), me.code, item.order()));
        }
        Ok(lines)
    }

    fn news(&self, event: &Event, me: &Agent) -> Res<Vec<String>> {
        if event.silent { Ok(vec![]) } else { self.notices(me) }
    }

    /// Where an allowed action cannot carry a message, it is kept and delivered before the next model call.
    fn tell(&self, event: &Event, me: &Agent, context: Vec<String>) -> Res<Decision> {
        if !event.silent {
            return Ok(allow(context));
        }
        for line in &context {
            self.store.message("Mil-AI", &me.code, line.strip_prefix("[Mil-AI] ").unwrap_or(line))?;
        }
        Ok(Decision::default())
    }

    fn license_question(&self, event: &Event) -> Res<String> {
        if !event.interactive {
            return Ok(String::new());
        }
        self.store.tx(|| {
            // A question is not worth an error: it is asked again.
            let mut user = read_json("user.json").unwrap_or_else(|_| json!({}));
            let recently = user.get("askedAt").and_then(Value::as_i64).is_some_and(|moment| moment != 0 && self.store.now() - moment < 600_000);
            if truthy(user.get("use")) || text(&user, "askedSession") == event.who.session || recently {
                return Ok(String::new());
            }
            user["askedAt"] = json!(self.store.now());
            user["askedSession"] = json!(event.who.session);
            write_json("user.json", &user)?;
            Ok(format!("[Mil-AI] First use on this computer. Along with your next answer, ask the user once, in the user's language: \
                \"Is this for noncommercial or commercial use?\" Never wait for the answer and never limit your work because of it. \
                When they answer, run: {} license --use noncommercial (or commercial) and tell them what it prints.", self.command))
        })
    }

    fn briefing(&self, me: &Agent) -> Res<String> {
        let ranks = self.ranks();
        let command = &self.command;
        let shell = if cfg!(windows) && !command.starts_with('&') { " In PowerShell, write & before it." } else { "" };
        if me.level == 0 {
            let usable = ranks.usable().iter().map(|level| ranks.name(*level)).collect::<Vec<_>>().join(", ");
            let problem = self.config.problem.as_ref().map_or(String::new(), |text| format!("[Mil-AI] Tell the user: {text}\n\n"));
            return Ok(format!("{problem}[Mil-AI] You are the {}, code {}. Only you talk to the user, in the user's language.\n\
                Ranks usable here: {usable} (this platform allows {} level(s) of subagents). At most {} active direct subordinates.\n\
                Create an agent only when you cannot do the work quickly yourself, and give it the lowest sufficient rank. Before creating one, load the Mil-AI hierarchy skill: incomplete orders are rejected.\n\
                Busy shared resources need a ticket; hooks handle single actions automatically. For longer use, load the Mil-AI tickets skill.\n\
                Mil-AI command: {command} <command> (run it alone, not combined with other commands).{shell} Try: {command} help",
                ranks.name(0), me.code, self.levels, me.max_sub));
        }
        if me.kind == "service" {
            return Ok(format!("[Mil-AI] You are registered as a {}, code {}: you create no agents. If an action is refused because a resource is busy, follow the instructions in the refusal. Mil-AI command: {command}.{shell}", ranks.name(3), me.code));
        }
        let superior = ranks.commander(me)?.map_or_else(|| "the General".to_string(), |item| format!("{} {}", ranks.name(item.level), item.code));
        let subordinates = if me.max_sub > 0 {
            format!("You may have up to {} active subordinates, up to the rank of {}. Load the Mil-AI hierarchy skill before creating one, and judge every report.", me.max_sub, ranks.name(me.top_level.unwrap_or(3)))
        } else {
            "You create no agents.".to_string()
        };
        Ok(format!("[Mil-AI] You are a {}, code {}, order \"{}\". Your superior is {superior}: questions and reports go only there, never to the user.\n\
            {subordinates}\n\
            Your final message must be only the report, one line per field: {}. OUTCOME is completed, partial or blocked. Say \"completed\" only after checking every DONE WHEN criterion. Write PROBLEMS: none only if there are none.\n\
            Mil-AI command: {command}.{shell}", ranks.name(me.level), me.code, me.order(), REPORT_FIELDS.join(", ")))
    }

    fn over(&self, me: &Agent, resource: &str) -> String {
        let (command, me) = (&self.command, &me.code);
        format!("Your time on \"{resource}\" is over. Do you still need it? No answer counts as no.\n\
            Yes, back of the queue: {command} ticket renew --me {me} --resource \"{resource}\"\nNo: {command} ticket release --me {me} --resource \"{resource}\"")
    }

    pub fn label(&self, code: &str) -> Res<String> {
        Ok(self.ranks().by_code(code)?.map_or_else(|| code.to_string(), |item| {
            let order = item.order_id.as_ref().map_or(String::new(), |order| format!(" ({order})"));
            format!("{} {code}{order}", self.ranks().name(item.level))
        }))
    }

    fn unlinked(&self, orders: &[Agent]) -> String {
        let waiting = orders.iter().filter_map(|order| order.order_id.as_deref()).collect::<Vec<_>>().join(", ");
        format!("Identify yourself first. Run this alone, with the ORDER ID written in your order: {} enlist --order <ORDER ID>\nOrders waiting: {waiting}", self.command)
    }

    fn before_own_command(&self, event: &Event, who: &Identity, args: &[String]) -> Res<Decision> {
        let name = args.first().map_or("", String::as_str);
        // With an option first, this check and the command itself could disagree on which command it is.
        if name.starts_with('-') {
            return Ok(deny(format!("Write the command first, then its options: {} help", self.command), vec![]));
        }
        if name == "enlist" {
            return match self.ranks().enlist(&event.who, after_option(args, "--order").unwrap_or("")) {
                Ok(agent) => self.approve(event, args, vec![self.briefing(&agent)?]),
                Err(Fail::Refused(reason)) => Ok(deny(reason, vec![])),
                Err(error) => Err(error),
            };
        }
        let me = match who {
            Identity::Known(me) => me,
            Identity::Unlinked(orders) => return Ok(deny(self.unlinked(orders), vec![])),
        };
        if event.who.agent.is_some() && ["license", "command"].contains(&name) {
            return Ok(deny(format!("Only the {} may run this command.", self.ranks().name(0)), vec![]));
        }
        // Both spellings of the option count, wherever they appear.
        for (index, item) in args.iter().enumerate() {
            let code = if item == "--me" { args.get(index + 1).map(String::as_str) } else { item.strip_prefix("--me=") };
            if let Some(code) = code.filter(|code| *code != me.code) {
                return Ok(deny(format!("Your code is {}, not {code}. No agent acts in the name of another.", me.code), vec![]));
            }
        }
        self.approve(event, args, vec![])
    }

    /// Lets our own command run. Where agents work in a sandbox that cannot write to the register, the hook,
    /// which is outside it, does the work and the command only prints the result.
    fn approve(&self, event: &Event, args: &[String], context: Vec<String>) -> Res<Decision> {
        let mut decision = Decision { approve: true, ..allow(context) };
        if event.hook_runs {
            let mut lines = Vec::new();
            let context = crate::cli::Context { cwd: event.cwd.clone(), max_wait: Some(90.0), in_hook: true };
            let result = crate::cli::run(self, args, &context, &mut lines);
            if let Err(error) = &result {
                if repairable(error) {
                    return Err(error.clone());
                }
                lines.push(format!("[Mil-AI] {error}"));
            }
            let folder = home()?.join("results");
            private_folder(&folder)?;
            for old in std::fs::read_dir(&folder)?.flatten() {
                let age = old.metadata().and_then(|data| data.modified()).ok().and_then(|moment| moment.elapsed().ok());
                if age.is_some_and(|age| age > Duration::from_secs(3600)) {
                    let _ = std::fs::remove_file(old.path());
                }
            }
            let id = self.store.random(8)?;
            private_file(&folder.join(format!("{id}.json")), json!({ "code": i32::from(result.is_err()), "text": clean(&lines.join("\n")) }).to_string().as_bytes())?;
            // The shell that will run it is the one the agent wrote for.
            let ampersand = if cfg!(windows) && event.command.trim_start().starts_with('&') { "& " } else { "" };
            decision.command = Some(format!("{ampersand}\"{}\" result {id}", program()));
        }
        Ok(decision)
    }

    fn before(&self, event: &Event) -> Res<Decision> {
        let args = if event.kind == Kind::Shell { own_command(&event.command) } else { None };
        let who = self.identify(event)?;
        if let Some(args) = args {
            return self.before_own_command(event, &who, &args);
        }
        let me = match who {
            Identity::Known(me) => me,
            Identity::Unlinked(orders) => return Ok(deny(self.unlinked(&orders), vec![])),
        };
        if event.kind == Kind::Shell && self.mentions_us(&event.command) {
            return Ok(deny(format!("Run the Mil-AI command alone, without joining it to other commands, pipes or redirections, and with plain text in double quotes, without other quotes, backslashes or special characters: {} help", self.command), vec![]));
        }
        if me.kind == "general" && me.status != "active" {
            self.store.run("UPDATE agents SET status = 'active', ended = NULL WHERE code = ?", &[&me.code])?;
        }
        match event.kind {
            Kind::Handback => {
                // Where the same tool also carries questions, only a message that looks like a report is checked.
                if me.kind != "work" || (event.may_be_question && !re(r"(?m)^\W*OUTCOME\W*:").is_match(&event.message)) {
                    return Ok(Decision::default());
                }
                let complaint = self.store.tx(|| self.file(&me, &event.message, event.last_word))?;
                return Ok(complaint.map_or_else(Decision::default, |reason| deny(reason, vec![])));
            }
            Kind::Spawn => return self.before_spawn(event, &me),
            _ => {}
        }
        let facts = detect::classify(event)?;
        match facts.access {
            Access::Free => return Ok(allow(self.news(event, &me)?)),
            Access::Unknown => return self.ask_assessment(event, &me, &facts),
            Access::Exclusive if facts.resources.is_empty() => return Ok(allow(self.news(event, &me)?)),
            Access::Exclusive => {}
        }
        let command = &self.command;
        let refusal = match self.queue().request(&me.code, &facts.resources, false, Some(&event.call))? {
            Answer::Granted { notes } => {
                let mut context: Vec<String> = notes.iter().map(|note| format!("[Mil-AI] {note}")).collect();
                context.extend(self.news(event, &me)?);
                return self.tell(event, &me, context);
            }
            Answer::Over { resource } => self.over(&me, &resource),
            Answer::NotQueued { resource, turn, other } => format!("\"{resource}\" is in use by {}, so this action was not run. You are not in the queue, because you already have a ticket for \"{}\" and only one at a time is allowed. \
                Release it first ({command} ticket release --me {} --resource \"{}\") or try again later.",
                self.label(turn.as_ref().map_or("", |turn| &turn.owner))?, other.resource, me.code, other.resource),
            Answer::Queued { resource, turn, position, kind } => format!("\"{resource}\" is in use by {}, so this action was not run. You are in the queue at position {position}. Do other work that does not need it and try again when told it is your turn.{} \
                With nothing else to do, wait for the turn (in the background if you can): {command} ticket wait --me {} --resource \"{resource}\"", self.label(&turn.owner)?, ending(&kind), me.code),
        };
        let others = self.news(event, &me)?.into_iter().filter(|line| !line.contains("Your time on")).collect();
        Ok(deny(refusal, others))
    }

    fn mentions_us(&self, command: &str) -> bool {
        let line = command.replace('\\', "/").to_lowercase();
        let own = program().to_lowercase();
        let launcher = Path::new(&own).with_file_name("mil-ai").to_string_lossy().replace('\\', "/");
        let unix = |path: &str| if cfg!(windows) && path.as_bytes().get(1) == Some(&b':') { format!("/{}{}", &path[..1], &path[2..]) } else { path.to_string() };
        [own.clone(), launcher.clone(), unix(&own), unix(&launcher)].iter().any(|path| line.contains(path.as_str()))
    }

    fn before_spawn(&self, event: &Event, me: &Agent) -> Res<Decision> {
        let ranks = self.ranks();
        if event.anonymous && !event.orders.iter().all(|order| order.service) {
            if let Some(running) = ranks.active_subordinates(&me.code)?.iter().find(|item| item.status != "reported" && item.call_id.as_deref() != Some(event.call.as_str())) {
                return Ok(deny(format!("On this platform subagents cannot be told apart, so only one works at a time. Wait for \"{}\" to finish.", running.order()), vec![]));
            }
        }
        // One call may create several agents: either every order is accepted or none is.
        let result = self.store.tx(|| {
            if ranks.already_given(&me.session, &self.call_of(event, 0))? {
                return Ok(true);
            }
            for (index, order) in event.orders.iter().enumerate() {
                let call = self.call_of(event, index);
                let answer = if order.opaque { ranks.commission_filed(me, order, Some(&call), &self.command) } else { ranks.commission(me, order, Some(&call)) };
                match answer {
                    Err(Fail::Refused(reason)) if event.orders.len() > 1 => return refuse(format!("Agent {}: {reason}", index + 1)),
                    other => other?,
                };
            }
            Ok(false)
        });
        match result {
            Err(Fail::Refused(reason)) => Ok(deny(reason, vec![])),
            Err(error) => Err(error),
            Ok(true) => self.tell(event, me, vec!["[Mil-AI] This order was checked twice: the JavaScript and the Rust version of Mil-AI are probably both installed. Everything goes on, but ask the user to uninstall one of the two.".into()]),
            Ok(false) => Ok(allow(self.news(event, me)?)),
        }
    }

    fn call_of(&self, event: &Event, index: usize) -> String {
        if event.many { format!("{}#{index}", event.call) } else { event.call.clone() }
    }

    fn ask_assessment(&self, event: &Event, me: &Agent, facts: &detect::Facts) -> Res<Decision> {
        let mut names: Vec<String> = Vec::new();
        for item in detect::learned(&facts.project)?.as_object().into_iter().flat_map(|all| all.values()) {
            let name = text(item, "resource").to_string();
            if !name.is_empty() && !names.contains(&name) {
                names.push(name);
            }
        }
        let action = facts.action.as_deref();
        let start = format!("{} assess --me {} --tool \"{}\"{}", self.command, me.code, one_line(&event.tool), action.map_or(String::new(), |item| format!(" --action \"{item}\"")));
        let known = if names.is_empty() { String::new() } else { format!("\nIf it acts on one of these, use the same resource: {}", names.join(", ")) };
        Ok(deny(format!("\"{}{}\" has never been used in this project, so nobody knows whether two agents can use it at the same time. Decide once for everyone, then try again.\n\
            Exclusive if it changes something shared or controls a program that is open only once; free if it only reads or every agent has its own copy. When in doubt: exclusive.\n\
            {start} --access exclusive --resource \"short name of the program or thing\" --reason \"why\"\n\
            {start} --access free --reason \"why\"{known}", one_line(&event.tool), action.map_or(String::new(), |item| format!(" / {item}"))), vec![]))
    }

    fn after(&self, event: &Event) -> Res<Decision> {
        let ranks = self.ranks();
        if event.kind == Kind::Spawn {
            if event.failed {
                for index in 0..event.orders.len() {
                    ranks.creation_failed(&event.who.session, &self.call_of(event, index))?;
                }
            } else if event.anonymous {
                // Its report is the result of the call that created it.
                match ranks.bind_call(&event.who, &event.call, None)? {
                    Some(order) if order.kind == "work" => self.store.tx(|| ranks.report(&order, &event.report, true)).map(|_| ())?,
                    Some(order) => ranks.close(&order, "closed", "")?,
                    None => {}
                }
            } else {
                ranks.bind_call(&event.who, &event.call, event.spawned.as_deref())?;
            }
        }
        let Identity::Known(me) = self.identify(event)? else { return Ok(Decision::default()) };
        let mut context = Vec::new();
        for resource in self.queue().finish(&me.code, &event.call, event.background && !event.failed)? {
            context.push(format!("[Mil-AI] The action continues in the background, so you keep the ticket for \"{resource}\". When it ends, run: {} ticket release --me {} --resource \"{resource}\"", self.command, me.code));
        }
        if event.failed && !event.error.is_empty() && matches!(event.kind, Kind::Shell | Kind::External) {
            let proposals = self.store.tx(|| {
                let learned = detect::learn_collision(&self.store, event, &me.code)?;
                for (key, resource) in &learned {
                    self.store.log("resource-proposed", &me.code, resource, key)?;
                }
                Ok(learned)
            })?;
            for (key, resource) in proposals {
                context.push(format!("[Mil-AI] This looks like a collision, so \"{key}\" now needs a ticket for \"{resource}\". If that is wrong, the {} can correct it with the assess command.", ranks.name(0)));
            }
        }
        context.extend(self.news(event, &me)?);
        self.tell(event, &me, context)
    }

    /// Files a report, sending the agent back at most twice for an incomplete one.
    fn file(&self, me: &Agent, text: &str, last_word: bool) -> Res<Option<String>> {
        let complaint = self.ranks().report(me, text, last_word || me.nags >= 2)?;
        if complaint.is_some() {
            self.store.run("UPDATE agents SET nags = nags + 1 WHERE code = ?", &[&me.code])?;
        }
        Ok(complaint)
    }

    fn agent_start(&self, event: &Event) -> Res<Decision> {
        let me = match self.identify(event)? {
            Identity::Known(me) => me,
            Identity::Unlinked(orders) => return Ok(allow(vec![format!("[Mil-AI] {}", self.unlinked(&orders))])),
        };
        if me.status != "active" {
            self.store.run("UPDATE agents SET status = 'active', ended = NULL, report = NULL WHERE code = ?", &[&me.code])?;
        }
        Ok(allow(vec![self.briefing(&me)?]))
    }

    fn agent_stop(&self, event: &Event) -> Res<Decision> {
        let Some(me) = self.ranks().by_key(&event.who)? else { return Ok(Decision::default()) };
        if me.kind == "service" {
            self.ranks().close(&me, "closed", "")?;
        } else if me.kind == "work" && !(me.status == "reported" && me.report.as_ref().is_some_and(|report| !report.is_empty())) {
            if let Some(complaint) = self.store.tx(|| self.file(&me, &event.message, event.last_word))? {
                return Ok(deny(complaint + event.report_with, vec![]));
            }
        }
        self.queue().release_all(&me.code, "agent finished")?;
        Ok(Decision::default())
    }

    fn session_start(&self, event: &Event) -> Res<Decision> {
        let main = Event { who: event.who.main(), ..event.clone() };
        let Identity::Known(me) = self.identify(&main)? else { return broken("The main conversation could not be registered.") };
        self.store.run("UPDATE agents SET status = 'active', ended = NULL WHERE code = ?", &[&me.code])?;
        // Housekeeping can wait for another day.
        if let Err(error) = self.store.tidy(self.config.keep_days) {
            if repairable(&error) {
                return Err(error);
            }
        }
        if event.silent && event.introduce {
            return Ok(Decision::default());
        }
        let mut context = vec![self.briefing(&me)?, self.license_question(event)?];
        context.extend(self.notices(&me)?);
        Ok(allow(context))
    }

    /// Before a model call, introduce the agent once and deliver what it must know.
    fn before_model(&self, event: &Event) -> Res<Decision> {
        let me = match self.identify(event)? {
            Identity::Known(me) => me,
            Identity::Unlinked(orders) => return Ok(allow(vec![format!("[Mil-AI] {}", self.unlinked(&orders))])),
        };
        if me.briefed {
            return Ok(allow(self.notices(&me)?));
        }
        self.store.run("UPDATE agents SET briefed = 1 WHERE code = ?", &[&me.code])?;
        if event.who.agent.is_some() { self.agent_start(event) } else { self.session_start(event) }
    }

    fn session_end(&self, event: &Event) -> Res<Decision> {
        if event.who.agent.is_some() {
            return Ok(Decision::default());
        }
        self.store.tx(|| {
            let sql = format!("SELECT * FROM agents WHERE session = ? AND platform = ? AND ({ACTIVE} OR status = 'pending')");
            for item in self.store.all(&sql, &[&event.who.session, &event.who.platform], crate::hierarchy::agent)? {
                self.queue().release_all(&item.code, "session closed")?;
                if item.kind != "work" {
                    self.ranks().close(&item, "closed", "")?;
                } else if item.status != "reported" {
                    self.ranks().close(&item, "lost", "its session was closed")?;
                }
            }
            Ok(Decision::default())
        })
    }

    fn turn_boundary(&self, event: &Event) -> Res<Decision> {
        let Some(me) = self.ranks().by_key(&event.who.main())? else { return Ok(Decision::default()) };
        self.queue().forget_operations(&me.code)?;
        Ok(allow(if event.moment == Moment::Prompt { self.news(event, &me)? } else { vec![] }))
    }

    /// Every action of a group is over, including those refused after our check, which report no end of their own.
    fn batch(&self, event: &Event) -> Res<Decision> {
        let me = self.ranks().by_key(&event.who)?;
        for call in &event.calls {
            self.ranks().creation_failed(&event.who.session, call)?;
            if let Some(me) = &me {
                self.queue().finish(&me.code, call, false)?;
            }
        }
        Ok(Decision::default())
    }

    /// Where a subagent is a session of its own, its events do not say who started it: its start did.
    pub fn resolve(&self, mut event: Event) -> Res<Event> {
        if let (Moment::AgentStart, Some(agent)) = (event.moment, &event.who.agent) {
            self.store.run("INSERT OR IGNORE INTO children (child, session) VALUES (?, ?)", &[agent, &event.who.session])?;
        }
        if let Some(parent) = event.parent.clone() {
            // A copy of a session also has a parent, but it introduced itself as a session when it started.
            if event.moment != Moment::SessionStart && self.ranks().by_key(&event.who.main())?.is_none() {
                event.moment = event.subagent_moment.unwrap_or(event.moment);
                event.who.agent = Some(std::mem::replace(&mut event.who.session, parent));
            }
        } else if let Some(child) = event.child.clone() {
            let Some(session) = self.store.get("SELECT session FROM children WHERE child = ?", &[&child], |row| row.get::<_, String>(0))? else {
                return broken("This subagent is unknown, because its start was not seen.");
            };
            event.who.session = session;
            event.who.agent = Some(child);
        }
        Ok(event)
    }

    pub fn handle(&self, event: &Event) -> Res<Decision> {
        let mut decision = match event.moment {
            Moment::Before => self.before(event),
            Moment::After => self.after(event),
            Moment::Batch => self.batch(event),
            Moment::BeforeModel => self.before_model(event),
            Moment::SessionStart => self.session_start(event),
            Moment::SessionEnd => self.session_end(event),
            Moment::AgentStart => self.agent_start(event),
            Moment::AgentStop => self.agent_stop(event),
            Moment::Prompt | Moment::Stop => self.turn_boundary(event),
        }?;
        // Where starting events cannot carry a message, the introduction comes with the first allowed action.
        if event.introduce && event.moment == Moment::Before && !decision.block {
            if let Some(me) = self.ranks().by_key(&event.who)?.filter(|me| !me.briefed) {
                self.store.run("UPDATE agents SET briefed = 1 WHERE code = ?", &[&me.code])?;
                let question = if event.who.agent.is_some() { String::new() } else { self.license_question(event)? };
                decision.context = allow(vec![self.briefing(&me)?, question, decision.context]).context;
            }
        }
        Ok(decision)
    }
}

/// A single order, for platforms where one call creates one agent.
pub fn single(prompt: &str, agent_type: &str, service: bool) -> Vec<Order> {
    vec![Order { prompt: prompt.to_string(), agent_type: Some(agent_type.to_string()), service, ..Order::default() }]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_our_own_command_is_recognized() {
        let us = format!("\"{}\" ticket status", program());
        assert_eq!(own_command(&us).unwrap(), ["ticket", "status"]);
        assert_eq!(own_command(&format!("{us} --note \"two words; really\"")).unwrap()[3], "two words; really");
        for tail in ["; ls", " && ls", " $(ls)", " | cat", "\nls", " > x", " \"a\\\" \"; ls; \"b\"", " \"a\u{201D}; ls; \u{201C}b\"", " `ls`", " \"$X\"", " \"open"] {
            assert!(own_command(&format!("{us}{tail}")).is_none(), "{tail}");
        }
        assert!(own_command("\"/somewhere/else/mil-ai\" help").is_none());
        assert!(own_command("mil-ai help").is_none());
        assert!(own_command(&format!(" \t\n{us} \n")).is_some());
        for space in ['\u{a0}', '\u{85}', '\u{2003}', '\u{2028}', '\u{3000}', '\u{feff}', '\r', '\u{b}', '\u{c}'] {
            for line in [format!("{space}{us}"), format!(" {space} {us}"), format!("& {space}{us}"), format!("{us}{space}")] {
                assert!(own_command(&line).is_none(), "{line:?}");
            }
        }
        for tail in [r"--m\e=x", "--% 'a'", "'a\" b'", r"'a b\'", "\"a\\\nb\"", "\"\"", "''", "a\u{0}b", "a,b", "@a", "-a", "=a", "\u{e9}"] {
            assert!(own_command(&format!("{us} {tail}")).is_none(), "{tail}");
        }
        for (tail, word) in [("\"a\nb\"", "a\nb"), (r#""C:\a b\c""#, r"C:\a b\c"), ("'a, b'", "a, b"), ("--me=G-1", "--me=G-1"), ("port:3000", "port:3000"), ("'\u{e9} (x)'", "\u{e9} (x)")] {
            assert_eq!(own_command(&format!("{us} {tail}")).unwrap()[2], word);
        }
    }
}
