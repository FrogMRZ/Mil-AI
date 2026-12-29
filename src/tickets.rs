// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

//! One queue per resource. Ticket states:
//!   waiting  in the queue
//!   offered  first in line, must use the turn within the grace period
//!   held     has the turn
//!   asking   the time is over, "Do you still need it?" is pending
//! Kinds: "auto" lasts for one action and is released when it ends; "kept" lasts until released or expired.

use crate::config::Config;
use crate::store::Store;
use crate::util::Res;
use rusqlite::Row;
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub struct Ticket {
    pub id: i64,
    pub resource: String,
    pub owner: String,
    pub kind: String,
    pub state: String,
    pub expires: i64,
}

fn ticket(row: &Row) -> rusqlite::Result<Ticket> {
    Ok(Ticket { id: row.get("id")?, resource: row.get("resource")?, owner: row.get("owner")?, kind: row.get("kind")?, state: row.get("state")?,
        expires: row.get::<_, Option<i64>>("expires")?.unwrap_or(0) })
}

/// Agents wondered whether they still held a resource, and reported it as a problem.
pub fn ending(kind: &str) -> &'static str {
    if kind == "auto" { " The ticket is for one action only and is released automatically when that action ends." } else { "" }
}

#[derive(Debug)]
pub enum Answer {
    Granted { notes: Vec<String> },
    /// The agent's own time is over.
    Over { resource: String },
    Queued { resource: String, turn: Ticket, position: i64, kind: String },
    /// It already has a ticket for something else.
    NotQueued { resource: String, turn: Option<Ticket>, other: Ticket },
}

#[derive(Debug, PartialEq)]
pub enum Renewal {
    Gone,
    Running,
    Offered,
    Held,
    Waiting(i64),
}

pub struct Queue<'a> {
    pub store: &'a Store,
    pub config: &'a Config,
}

impl Queue<'_> {
    fn end(&self, ticket: &Ticket, event: &str, detail: &str) -> Res<()> {
        self.store.run("DELETE FROM operations WHERE ticket = ?", &[&ticket.id])?;
        self.store.run("DELETE FROM tickets WHERE id = ?", &[&ticket.id])?;
        self.store.log(event, &ticket.owner, &ticket.resource, detail)
    }

    /// Ends a ticket against its owner's will. The owner must learn it, or would go on as if it still had the turn.
    fn revoke(&self, ticket: &Ticket, event: &str, detail: &str) -> Res<()> {
        self.end(ticket, event, detail)?;
        self.store.message("Mil-AI", &ticket.owner,
            &format!("You no longer have the ticket for \"{}\": {detail}. Do not use it without a new ticket.", ticket.resource))
    }

    fn mine(&self, owner: &str, resource: &str) -> Res<Option<Ticket>> {
        self.store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", &[&resource, &owner], ticket)
    }

    fn running(&self, ticket: &Ticket) -> Res<bool> {
        self.store.exists("SELECT 1 FROM operations WHERE ticket = ?", &[&ticket.id])
    }

    /// Brings a queue up to date and returns the ticket that has the turn, if any.
    fn sweep(&self, resource: &str) -> Res<Option<Ticket>> {
        let now = self.store.now();
        let grace = (self.config.grace_seconds * 1000.0) as i64;
        let overrun = (self.config.overrun_minutes * 60000.0) as i64;
        loop {
            let Some(turn) = self.store.get("SELECT * FROM tickets WHERE resource = ? AND state <> 'waiting'", &[&resource], ticket)? else {
                let Some(next) = self.store.get("SELECT * FROM tickets WHERE resource = ? AND state = 'waiting' ORDER BY id LIMIT 1", &[&resource], ticket)? else {
                    return Ok(None);
                };
                self.store.run("UPDATE tickets SET state = 'offered', since = ?, expires = ? WHERE id = ?", &[&now, &(now + grace), &next.id])?;
                self.store.log("ticket-offered", &next.owner, resource, "")?;
                continue;
            };
            if now <= turn.expires {
                return Ok(Some(turn));
            }
            if turn.state == "offered" {
                self.revoke(&turn, "ticket-lapsed", "the turn was not used in time")?;
            } else if turn.state == "asking" {
                self.revoke(&turn, "ticket-expired", "its time was over and there was no answer")?;
            } else if self.running(&turn)? {
                // Something is still running: passing the turn now would cause the collision tickets exist to avoid.
                if now <= turn.expires + overrun {
                    return Ok(Some(turn));
                }
                self.store.run("INSERT OR REPLACE INTO uncertain (resource, note) VALUES (?, ?)",
                    &[&resource, &format!("an operation of {} never reported its end", turn.owner)])?;
                self.revoke(&turn, "ticket-overrun", "operation still running at the maximum limit")?;
            } else {
                self.store.run("UPDATE tickets SET state = 'asking', since = ?, expires = ? WHERE id = ?", &[&now, &(now + grace), &turn.id])?;
                self.store.log("ticket-asked", &turn.owner, resource, "")?;
            }
        }
    }

    fn position(&self, ticket: &Ticket) -> Res<i64> {
        self.store.count("SELECT COUNT(*) FROM tickets WHERE resource = ? AND state = 'waiting' AND id <= ?", &[&ticket.resource, &ticket.id])
    }

    fn grant(&self, owner: &str, resource: &str, keep: bool, call: Option<&str>) -> Res<()> {
        let now = self.store.now();
        let expires = now + self.config.duration(resource);
        let kind = if keep { "kept" } else { "auto" };
        match self.mine(owner, resource)? {
            None => {
                self.store.run("INSERT INTO tickets (resource, owner, kind, state, since, expires) VALUES (?, ?, ?, 'held', ?, ?)", &[&resource, &owner, &kind, &now, &expires])?;
                self.store.log("ticket-taken", owner, resource, kind)?;
            }
            Some(own) => {
                if own.state == "offered" {
                    self.store.run("UPDATE tickets SET state = 'held', since = ?, expires = ? WHERE id = ?", &[&now, &expires, &own.id])?;
                    self.store.log("ticket-taken", owner, resource, &own.kind)?;
                }
                if keep {
                    self.store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", &[&own.id])?;
                }
            }
        }
        if let (Some(call), Some(own)) = (call, self.mine(owner, resource)?) {
            self.store.run("INSERT OR IGNORE INTO operations (call_id, ticket, started) VALUES (?, ?, ?)", &[&call, &own.id, &now])?;
        }
        Ok(())
    }

    /// Asks for the turn on every resource at once: all of them or none.
    pub fn request(&self, owner: &str, resources: &[String], keep: bool, call: Option<&str>) -> Res<Answer> {
        self.store.tx(|| {
            let wanted: BTreeSet<&String> = resources.iter().collect();
            let mut blocked = None;
            for resource in &wanted {
                let Some(turn) = self.sweep(resource)? else { continue };
                if turn.owner == owner {
                    // The same agent cannot start new work once its time is over.
                    if turn.state == "asking" || self.store.now() > turn.expires {
                        return Ok(Answer::Over { resource: resource.to_string() });
                    }
                } else if blocked.is_none() {
                    blocked = Some((resource.to_string(), turn));
                }
            }
            let Some((resource, turn)) = blocked else {
                let mut notes = Vec::new();
                for resource in &wanted {
                    self.grant(owner, resource, keep, call)?;
                    if let Some(doubt) = self.store.get("SELECT note FROM uncertain WHERE resource = ?", &[resource], |row| row.get::<_, String>(0))? {
                        notes.push(format!("Check the state of {resource} before relying on it: {doubt}."));
                        self.store.run("DELETE FROM uncertain WHERE resource = ?", &[resource])?;
                    }
                }
                return Ok(Answer::Granted { notes });
            };
            let mine = match self.mine(owner, &resource)? {
                Some(own) => {
                    if keep {
                        self.store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", &[&own.id])?;
                    }
                    own
                }
                None => {
                    // Waiting for one resource while occupying another is how deadlocks start.
                    if let Some(other) = self.store.get("SELECT * FROM tickets WHERE owner = ? LIMIT 1", &[&owner], ticket)? {
                        return Ok(Answer::NotQueued { resource, turn: Some(turn), other });
                    }
                    self.enqueue(owner, &resource, if keep { "kept" } else { "auto" })?;
                    self.store.log("ticket-queued", owner, &resource, "")?;
                    self.mine(owner, &resource)?.expect("just inserted")
                }
            };
            let position = self.position(&mine)?;
            Ok(Answer::Queued { resource, turn, position, kind: mine.kind })
        })
    }

    fn enqueue(&self, owner: &str, resource: &str, kind: &str) -> Res<()> {
        self.store.run("INSERT INTO tickets (resource, owner, kind, state, since) VALUES (?, ?, ?, 'waiting', ?)", &[&resource, &owner, &kind, &self.store.now()])
    }

    pub fn take(&self, owner: &str, resource: &str) -> Res<Answer> {
        self.store.tx(|| {
            if let Some(other) = self.store.get("SELECT * FROM tickets WHERE owner = ? AND resource <> ? LIMIT 1", &[&owner, &resource], ticket)? {
                return Ok(Answer::NotQueued { resource: resource.to_string(), turn: None, other });
            }
            self.request(owner, &[resource.to_string()], true, None)
        })
    }

    /// An action ended. In the background it is only launched, so the ticket stays until it is released.
    pub fn finish(&self, owner: &str, call: &str, background: bool) -> Res<Vec<String>> {
        self.store.tx(|| {
            let mut kept = Vec::new();
            for own in self.store.all("SELECT t.* FROM tickets t JOIN operations o ON o.ticket = t.id WHERE o.call_id = ? AND t.owner = ?", &[&call, &owner], ticket)? {
                self.store.run("DELETE FROM operations WHERE call_id = ? AND ticket = ?", &[&call, &own.id])?;
                if own.kind != "auto" {
                    continue;
                }
                if background {
                    self.store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", &[&own.id])?;
                    kept.push(own.resource);
                } else if !self.running(&own)? {
                    self.end(&own, "ticket-released", "action finished")?;
                    self.sweep(&own.resource)?;
                }
            }
            Ok(kept)
        })
    }

    /// Forgets operations whose end was never reported, for example after an interruption.
    pub fn forget_operations(&self, owner: &str) -> Res<()> {
        self.store.tx(|| {
            for own in self.store.all("SELECT DISTINCT t.* FROM tickets t JOIN operations o ON o.ticket = t.id WHERE t.owner = ?", &[&owner], ticket)? {
                self.store.run("DELETE FROM operations WHERE ticket = ?", &[&own.id])?;
                if own.kind == "auto" {
                    self.end(&own, "ticket-released", "action interrupted")?;
                    self.sweep(&own.resource)?;
                }
            }
            Ok(())
        })
    }

    pub fn release(&self, owner: &str, resource: &str) -> Res<bool> {
        self.store.tx(|| {
            let Some(own) = self.mine(owner, resource)? else { return Ok(false) };
            self.end(&own, if own.state == "waiting" { "ticket-left" } else { "ticket-released" }, "")?;
            self.sweep(resource)?;
            Ok(true)
        })
    }

    pub fn release_all(&self, owner: &str, why: &str) -> Res<()> {
        self.store.tx(|| {
            for own in self.store.all("SELECT * FROM tickets WHERE owner = ?", &[&owner], ticket)? {
                self.end(&own, "ticket-released", why)?;
                self.sweep(&own.resource)?;
            }
            Ok(())
        })
    }

    /// "Yes, I still need it": back of the queue. Alone in the queue, the turn comes straight back.
    pub fn renew(&self, owner: &str, resource: &str) -> Res<Renewal> {
        self.store.tx(|| {
            self.sweep(resource)?;
            let Some(own) = self.mine(owner, resource)? else { return Ok(Renewal::Gone) };
            match own.state.as_str() {
                "waiting" => return Ok(Renewal::Waiting(self.position(&own)?)),
                "offered" => return Ok(Renewal::Offered),
                _ => {}
            }
            if self.running(&own)? {
                return Ok(Renewal::Running);
            }
            self.end(&own, "ticket-renewed", "")?;
            self.enqueue(owner, resource, "kept")?;
            if self.sweep(resource)?.is_some_and(|turn| turn.owner == owner) {
                self.grant(owner, resource, true, None)?;
                return Ok(Renewal::Held);
            }
            let mine = self.mine(owner, resource)?.expect("just inserted");
            Ok(Renewal::Waiting(self.position(&mine)?))
        })
    }

    /// This agent's ticket, brought up to date, with its position in the queue.
    pub fn look(&self, owner: &str, resource: &str) -> Res<Option<(Ticket, i64)>> {
        self.store.tx(|| {
            self.sweep(resource)?;
            self.mine(owner, resource)?.map(|own| self.position(&own).map(|place| (own, place))).transpose()
        })
    }

    /// Tickets of this agent that need its attention: a pending question or a turn that has come.
    pub fn pending(&self, owner: &str) -> Res<Vec<Ticket>> {
        let mine = self.store.all("SELECT resource FROM tickets WHERE owner = ?", &[&owner], |row| row.get::<_, String>(0))?;
        if mine.is_empty() {
            return Ok(Vec::new());
        }
        self.store.tx(|| {
            for resource in &mine {
                self.sweep(resource)?;
            }
            self.store.all("SELECT * FROM tickets WHERE owner = ? AND state IN ('asking', 'offered')", &[&owner], ticket)
        })
    }

    pub fn status(&self) -> Res<Vec<(Ticket, bool)>> {
        self.store.tx(|| {
            for resource in self.store.all("SELECT DISTINCT resource FROM tickets", &[], |row| row.get::<_, String>(0))? {
                self.sweep(&resource)?;
            }
            let all = self.store.all("SELECT * FROM tickets ORDER BY resource, state = 'waiting', id", &[], ticket)?;
            all.into_iter().map(|item| self.running(&item).map(|running| (item, running))).collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// The queue on its own, with a clock the test moves by hand.
    struct Bench {
        store: Store,
        config: Config,
    }

    impl Bench {
        fn new() -> Bench {
            let store = Store::in_memory();
            store.clock.set(Some(1_000_000));
            Bench { store, config: Config::from(json!({})) }
        }

        fn queue(&self) -> Queue<'_> {
            Queue { store: &self.store, config: &self.config }
        }

        fn pass(&self, seconds: i64) {
            self.store.clock.set(Some(self.store.now() + seconds * 1000));
        }

        fn take(&self, owner: &str, resource: &str) -> Answer {
            self.queue().take(owner, resource).unwrap()
        }

        fn act(&self, owner: &str, resources: &[&str], call: &str) -> Answer {
            let resources: Vec<String> = resources.iter().map(|item| item.to_string()).collect();
            self.queue().request(owner, &resources, false, Some(call)).unwrap()
        }

        fn state(&self, owner: &str) -> Option<String> {
            self.queue().look(owner, "r").unwrap().map(|(ticket, _)| ticket.state)
        }

        fn logged(&self, event: &str) -> bool {
            self.store.exists("SELECT 1 FROM log WHERE event = ?", &[&event]).unwrap()
        }
    }

    fn granted(answer: &Answer) -> bool {
        matches!(answer, Answer::Granted { .. })
    }

    fn place(answer: &Answer) -> i64 {
        if let Answer::Queued { position, .. } = answer { *position } else { 0 }
    }

    #[test]
    fn first_come_first_served() {
        let bench = Bench::new();
        assert!(granted(&bench.take("a", "r")));
        assert_eq!(place(&bench.take("b", "r")), 1);
        assert_eq!(place(&bench.take("c", "r")), 2);
        bench.queue().release("a", "r").unwrap();
        assert!(!granted(&bench.take("c", "r")));
        assert!(granted(&bench.take("b", "r")));
    }

    #[test]
    fn an_expired_ticket_without_an_answer_passes_on() {
        let bench = Bench::new();
        bench.take("a", "r");
        bench.take("b", "r");
        bench.pass(301);
        assert_eq!(bench.queue().pending("a").unwrap()[0].state, "asking");
        assert_eq!(bench.state("b").unwrap(), "waiting");
        bench.pass(61);
        assert_eq!(bench.state("b").unwrap(), "offered");
        assert_eq!(bench.state("a"), None);
        assert!(bench.logged("ticket-expired"));
        assert!(bench.store.exists("SELECT 1 FROM messages WHERE recipient = 'a' AND body LIKE 'You no longer have the ticket for \"r\"%'", &[]).unwrap());
    }

    #[test]
    fn still_needed_means_the_back_of_the_queue() {
        let bench = Bench::new();
        bench.take("a", "r");
        bench.pass(301);
        assert_eq!(bench.queue().renew("a", "r").unwrap(), Renewal::Held);
        bench.take("b", "r");
        bench.take("c", "r");
        bench.pass(301);
        assert_eq!(bench.queue().renew("a", "r").unwrap(), Renewal::Waiting(2));
        assert!(granted(&bench.take("b", "r")));
    }

    #[test]
    fn a_turn_nobody_uses_moves_on() {
        let bench = Bench::new();
        bench.take("a", "r");
        bench.take("b", "r");
        bench.take("c", "r");
        bench.queue().release("a", "r").unwrap();
        bench.pass(61);
        assert_eq!(bench.state("c").unwrap(), "offered");
        assert!(bench.logged("ticket-lapsed"));
    }

    #[test]
    fn a_running_operation_keeps_the_turn_up_to_the_limit() {
        let bench = Bench::new();
        bench.act("a", &["r"], "1");
        bench.act("b", &["r"], "2");
        bench.pass(400);
        assert_eq!(bench.state("b").unwrap(), "waiting");
        assert!(matches!(bench.act("a", &["r"], "3"), Answer::Over { .. }));
        bench.pass(600);
        assert_eq!(bench.state("b").unwrap(), "offered");
        let Answer::Granted { notes } = bench.act("b", &["r"], "4") else { panic!("refused") };
        assert!(notes[0].contains("Check the state"));
    }

    #[test]
    fn single_actions_release_at_once_and_background_ones_do_not() {
        let bench = Bench::new();
        bench.act("a", &["r"], "1");
        bench.queue().finish("a", "1", false).unwrap();
        assert_eq!(bench.state("a"), None);
        bench.act("a", &["r"], "2");
        assert_eq!(bench.queue().finish("a", "2", true).unwrap(), ["r"]);
        assert!(!granted(&bench.act("b", &["r"], "3")));
    }

    #[test]
    fn no_mutual_waiting_and_no_deadlock() {
        let bench = Bench::new();
        assert!(granted(&bench.take("a", "r")));
        assert!(granted(&bench.take("b", "s")));
        assert!(matches!(bench.take("a", "s"), Answer::NotQueued { .. }));
        assert!(matches!(bench.act("b", &["r"], "x"), Answer::NotQueued { .. }));
        assert_eq!(bench.state("b"), None);
    }

    #[test]
    fn several_resources_are_all_or_none() {
        let bench = Bench::new();
        bench.take("a", "s");
        assert!(!granted(&bench.act("b", &["r", "s"], "x")));
        assert_eq!(bench.state("b"), None);
    }
}
