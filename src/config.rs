// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.

use crate::store::read_json;
use crate::util::{Fail, Res};
use serde_json::Value;

pub struct Rank {
    pub name: String,
    pub max: i64,
}

pub struct Config {
    pub ranks: Vec<Rank>,
    pub linked_sessions: i64,
    pub ticket_minutes: f64,
    pub grace_seconds: f64,
    pub overrun_minutes: f64,
    pub wait_seconds: f64,
    /// 0 keeps everything.
    pub keep_days: f64,
    /// A mistake in config.json, to be told to the user.
    pub problem: Option<String>,
    user: Value,
}

impl Config {
    /// Defaults merged with the optional config.json. A bad value falls back to its default.
    pub fn load() -> Res<Config> {
        match read_json("config.json") {
            Ok(user) => Ok(Config::from(user)),
            // Names, limits and times are not worth stopping the work: the defaults do.
            Err(Fail::InFile(_, text)) => Ok(Config { problem: Some(format!("{text} Until then, the default settings apply.")), ..Config::from(Value::Null) }),
            Err(error) => Err(error),
        }
    }

    pub fn from(user: Value) -> Config {
        let positive = |name: &str, fallback: f64| user.get(name).and_then(Value::as_f64).filter(|value| *value > 0.0).unwrap_or(fallback);
        let ranks = [("General", 5), ("Colonel", 4), ("Captain", 3), ("Soldier", 0)].iter().enumerate().map(|(level, (name, max))| {
            let own = user.get("ranks").and_then(|list| list.get(level));
            let own_name = own.and_then(|rank| rank.get("name")).and_then(Value::as_str).map(str::trim).filter(|text| !text.is_empty());
            let own_max = own.and_then(|rank| rank.get("max")).and_then(Value::as_i64).filter(|value| *value > 0);
            // The lowest rank never creates agents: this is a rule, not a preference.
            Rank { name: own_name.unwrap_or(name).to_string(), max: if level == 3 { 0 } else { own_max.unwrap_or(*max) } }
        }).collect();
        Config {
            ranks,
            linked_sessions: positive("linkedSessions", 5.0) as i64,
            ticket_minutes: positive("ticketMinutes", 5.0),
            grace_seconds: positive("graceSeconds", 60.0),
            overrun_minutes: positive("overrunMinutes", 10.0),
            wait_seconds: positive("waitSeconds", 90.0),
            keep_days: if user.get("keepDays").and_then(Value::as_f64) == Some(0.0) { 0.0 } else { positive("keepDays", 30.0) },
            problem: None,
            user,
        }
    }

    /// Subagent layers: what the platform reports, unless the user knows better.
    pub fn levels(&self, platform: &str, detected: i64) -> i64 {
        self.user.get("platforms").and_then(|all| all.get(platform)).and_then(|own| own.get("levels")).and_then(Value::as_i64)
            .filter(|value| *value >= 0).unwrap_or(detected)
    }

    pub fn minutes(&self, resource: &str) -> f64 {
        self.user.get("resources").and_then(|all| all.get(resource)).and_then(|own| own.get("minutes")).and_then(Value::as_f64)
            .filter(|value| *value > 0.0).unwrap_or(self.ticket_minutes)
    }

    pub fn duration(&self, resource: &str) -> i64 {
        (self.minutes(resource) * 60000.0) as i64
    }
}

/// Rank levels usable when the platform allows this many layers of subagents.
pub fn ranks_in_use(levels: i64) -> &'static [i64] {
    match levels {
        3.. => &[0, 1, 2, 3],
        2 => &[0, 2, 3],
        1 => &[0, 3],
        _ => &[0],
    }
}
