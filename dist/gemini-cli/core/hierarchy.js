// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const crypto = require("node:crypto");
const { clock } = require("./store");
const { oneLine } = require("./text");
const { ranksInUse } = require("./config");

const ORDER_FIELDS = ["RANK", "SUPERIOR", "OVERALL GOAL", "YOUR TASK", "CONTEXT", "BOUNDARIES",
  "SUBORDINATES", "DONE WHEN", "STOP AND REPORT IF", "REPORT"];
const REPORT_FIELDS = ["OUTCOME", "DONE", "EVIDENCE", "DECISIONS MADE", "PROBLEMS", "NEEDED FROM SUPERIOR"];
const NOTHING = /^\W*(none|nothing|no|n\/a|no (known |open |remaining )?problems?)\W*$/i;
const MAX_CORRECTIONS = 2;
// A spawn the user never approved must not occupy a slot forever.
const PENDING_MS = 120000;
const ACTIVE = "status IN ('active', 'reported', 'correcting')";

const ORDER_TEMPLATE = `ORDER ID: a short unique name you choose, such as login-server-1
RANK: the new agent's rank
SUPERIOR: your rank and code
OVERALL GOAL: what the whole effort is for, copied word for word
YOUR TASK: what it must achieve
CONTEXT: decisions made, files to read, things tried and rejected
BOUNDARIES: what it may change and what it must not touch
SUBORDINATES: how many it may create and their highest rank, or "none"
DONE WHEN: verifiable criteria
STOP AND REPORT IF: cases it must not decide alone
REPORT: ${REPORT_FIELDS.join(", ")}`;

/** Reads "FIELD: value" blocks; a value runs until the next known field. Markdown decoration is ignored. */
function parseFields(text, names) {
  const fields = {};
  let current = null;
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^[\s>*#_-]*([A-Z][A-Z ]*[A-Z])[*_]*\s*:[*_]*\s*(.*)$/.exec(line);
    if (match && names.includes(match[1])) {
      current = match[1];
      fields[current] = match[2];
    } else if (current) {
      fields[current] += "\n" + line;
    }
  }
  for (const name of Object.keys(fields)) fields[name] = fields[name].trim();
  return fields;
}

function missing(fields, names) {
  return names.filter((name) => !fields[name]);
}

function create(store, config, levels) {
  const usable = ranksInUse(levels);
  const rankName = (level) => config.ranks[level].name;
  const byCode = (code) => store.get("SELECT * FROM agents WHERE code = ?", code);
  const refuse = (reason) => ({ ok: false, reason });

  function newCode(prefix) {
    for (;;) {
      const code = `${prefix}-${crypto.randomBytes(3).toString("hex")}`;
      if (!byCode(code)) return code;
    }
  }

  function findRank(text) {
    const words = String(text || "").toLowerCase();
    return config.ranks.findIndex((rank) =>
      new RegExp(`(^|[^\\p{L}])${rank.name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?($|[^\\p{L}])`, "u").test(words));
  }

  function insert(agent) {
    const row = { key: null, superior: null, order_id: null, call_id: null, type: null, goal: null, task: null,
      order_text: null, top_level: null, started: null, project: null, ...agent };
    store.run(`INSERT INTO agents (code, key, platform, session, kind, level, depth, superior, order_id, call_id, type,
      goal, task, order_text, max_sub, top_level, status, project, created, started)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.code, row.key, row.platform, row.session, row.kind, row.level, row.depth, row.superior, row.order_id, row.call_id,
    row.type, row.goal, row.task, row.order_text, row.max_sub, row.top_level, row.status, row.project, clock.now(), row.started);
    return byCode(row.code);
  }

  /** After a damaged register was replaced, whoever was already working has a new code and does not know it. */
  function welcomeBack(agent, who) {
    if (["session-start", "agent-start", "before-model"].includes(who.event)) return agent;
    const lost = store.get("SELECT subject FROM log WHERE event = 'register-replaced' AND at > ? ORDER BY id DESC LIMIT 1", clock.now() - 86400000);
    if (lost) {
      store.run("INSERT INTO messages (sender, recipient, body, at) VALUES ('Mil-AI', ?, ?, ?)", agent.code,
        `The register was damaged, so a new one was started. Orders, tickets and reports given before are no longer known. The old file is in ${lost.subject}. Your code is now ${agent.code}. `
        + (agent.kind === "general" ? "Tell the user, and take a new ticket for anything you were using." : "Finish your work and report to your superior as usual."), clock.now());
    }
    return agent;
  }

  /** The same call was accepted a moment ago: two copies of Mil-AI are checking it. */
  function alreadyGiven(session, callId) {
    return Boolean(callId && store.get("SELECT 1 FROM agents WHERE session = ? AND call_id = ? AND status = 'pending' AND created > ?", session, callId, clock.now() - 10000));
  }

  const keyOf = (who) => `${who.platform}:${who.session}:${who.agent || "main"}`;
  const general = (who) => store.get("SELECT * FROM agents WHERE key = ?", keyOf({ ...who, agent: null }));

  function pendingOrders(session) {
    return store.all("SELECT * FROM agents WHERE session = ? AND key IS NULL AND status = 'pending' AND created > ? ORDER BY created",
      session, clock.now() - 3600000);
  }

  /** Connects a running agent to the order it was created for. */
  function bind(order, key) {
    store.tx(() => {
      const previous = store.get("SELECT * FROM agents WHERE key = ?", key);
      if (previous && previous.code === order.code) return;
      if (previous) {
        if (previous.order_id) store.run("UPDATE agents SET key = NULL, status = 'pending', started = NULL, created = ? WHERE code = ?", clock.now(), previous.code);
        else store.run("UPDATE agents SET key = NULL, status = 'closed', ended = ? WHERE code = ?", clock.now(), previous.code);
      }
      store.run("UPDATE agents SET key = ?, status = 'active', started = COALESCE(started, ?) WHERE code = ?", key, clock.now(), order.code);
      store.log("agent-started", order.code, order.order_id, rankName(order.level));
    });
    return byCode(order.code);
  }

  /** The register entry of whoever is acting, or { unlinked } when its order is not known yet. */
  function identify(who, project) {
    const key = keyOf(who);
    const known = store.get("SELECT * FROM agents WHERE key = ?", key);
    if (known) return known;
    return store.tx(() => {
      const again = store.get("SELECT * FROM agents WHERE key = ?", key);
      if (again) return again;
      if (!who.agent) {
        return welcomeBack(insert({ code: newCode("G"), key, platform: who.platform, session: who.session, kind: "general", level: 0,
          depth: 0, max_sub: config.ranks[0].max, top_level: 1, status: "active", started: clock.now(), project }), who);
      }
      const orders = pendingOrders(who.session);
      const sameType = orders.filter((order) => order.type === (who.agentType || order.type));
      if (sameType.length === 1) return bind(sameType[0], key);
      if (orders.length) return { unlinked: true, orders };
      return welcomeBack(insert({ code: newCode("A"), key, platform: who.platform, session: who.session, kind: "service", level: 3,
        depth: 1, superior: identify({ ...who, agent: null }, project).code, type: who.agentType || null, max_sub: 0,
        status: "active", started: clock.now(), project }), who);
    });
  }

  function enlist(who, orderId) {
    return store.tx(() => {
      const order = store.get("SELECT * FROM agents WHERE session = ? AND order_id = ? ORDER BY created DESC LIMIT 1", who.session, orderId);
      if (!order || !who.agent) return refuse(`No order "${orderId}" is waiting for you. Use the ORDER ID written in your order.`);
      if (order.key && order.key !== keyOf(who)) return refuse(`Order "${orderId}" already belongs to another agent.`);
      return { ok: true, agent: bind(order, keyOf(who)) };
    });
  }

  function bindCall(who, callId, agentId) {
    const order = store.get("SELECT * FROM agents WHERE session = ? AND call_id = ? ORDER BY created DESC", who.session, callId);
    if (order && agentId && order.key !== keyOf({ ...who, agent: agentId })) bind(order, keyOf({ ...who, agent: agentId }));
    return order;
  }

  /** Service agents of the platform or of other plugins do not use up a commander's slots. */
  function activeSubordinates(code) {
    return store.all(`SELECT * FROM agents WHERE superior = ? AND kind = 'work' AND depth > 0
      AND (${ACTIVE} OR (status = 'pending' AND created > ?)) ORDER BY created`, code, clock.now() - PENDING_MS);
  }

  /** Checks an attempt to create an agent and, if allowed, registers its order. */
  function commission(me, { prompt, agentKind: type, service, callId }) {
    const order = parseFields(prompt, ["ORDER ID", ...ORDER_FIELDS]);
    if (me.level === 3) {
      return refuse(`A ${rankName(3)} creates no agents. Do the work yourself, or stop and report to your superior that the task must be split.`);
    }
    if (me.depth >= levels) {
      return refuse(`This platform allows ${levels} level(s) of subagents and you are at the last one. Do the work yourself or report to your superior.`);
    }
    if (service && !order.RANK) {
      insert({ code: newCode("A"), platform: me.platform, session: me.session, kind: "service", level: 3, depth: me.depth + 1,
        superior: me.code, call_id: callId, type, max_sub: 0, status: "pending", project: me.project });
      return { ok: true };
    }
    const lacking = missing(order, ["ORDER ID", ...ORDER_FIELDS]);
    if (lacking.length) {
      return refuse(`The order is incomplete. Missing: ${lacking.join(", ")}. Write every field in the prompt, each on its own line:\n${ORDER_TEMPLATE}`);
    }
    const level = findRank(order.RANK);
    const allowed = usable.filter((item) => item > me.level && (me.top_level === null || item >= me.top_level));
    if (level < 0) return refuse(`"${order.RANK}" is not a rank. You may create: ${allowed.map(rankName).join(", ")}.`);
    if (level <= me.level) {
      return refuse(`A ${rankName(me.level)} cannot create a ${rankName(level)}: a new agent's rank must be lower than its creator's. You may create: ${allowed.map(rankName).join(", ")}.`);
    }
    if (!usable.includes(level) || (level < 3 && me.depth + 1 >= levels)) {
      return refuse(`A ${rankName(level)} could not create agents here, because this platform allows ${levels} level(s) of subagents. Create a ${rankName(3)}.`);
    }
    if (!allowed.includes(level)) return refuse(`Your own order allows subordinates up to ${rankName(me.top_level)}.`);

    const none = NOTHING.test(order.SUBORDINATES) || /^\W*(none|0)\b/i.test(order.SUBORDINATES);
    const number = /\d+/.exec(order.SUBORDINATES);
    let maxSub = 0;
    let topLevel = null;
    if (level === 3) {
      if (!none) return refuse(`SUBORDINATES must be "none" for a ${rankName(3)}.`);
    } else {
      if (none) return refuse(`A ${rankName(level)} without subordinates is a useless level. Create a ${rankName(3)} instead.`);
      if (!number) return refuse(`SUBORDINATES must say how many agents the ${rankName(level)} may create (at most ${config.ranks[level].max}) and their highest rank.`);
      maxSub = Number(number[0]);
      if (maxSub > config.ranks[level].max) return refuse(`A ${rankName(level)} may have at most ${config.ranks[level].max} active subordinates, not ${maxSub}.`);
      topLevel = findRank(order.SUBORDINATES);
      if (topLevel < 0) return refuse(`SUBORDINATES must also name the highest rank the ${rankName(level)} may create.`);
      if (topLevel <= level) return refuse(`A ${rankName(level)} cannot be allowed to create a ${rankName(topLevel)}: the rank must be lower.`);
    }
    if (!/^[\w.-]{1,60}$/.test(order["ORDER ID"])) return refuse("ORDER ID must be a single short name made of letters, digits, dots, hyphens or underscores.");
    if (store.get("SELECT 1 FROM agents WHERE session = ? AND order_id = ? AND (status <> 'pending' OR created > ?)", me.session, order["ORDER ID"], clock.now() - PENDING_MS)) {
      return refuse(`ORDER ID "${order["ORDER ID"]}" was already used in this session. Choose another.`);
    }
    const active = activeSubordinates(me.code);
    if (active.length >= me.max_sub) {
      return refuse(`You already have ${active.length} active subordinates, your maximum: ${active.map((item) => `${item.order_id} (${item.status})`).join(", ")}. `
        + "Judge the finished ones, wait for one to finish, or do the work yourself.");
    }
    const row = insert({ code: newCode("A"), platform: me.platform, session: me.session, kind: "work", level, depth: me.depth + 1,
      superior: me.code, order_id: order["ORDER ID"], call_id: callId, type, goal: order["OVERALL GOAL"], task: order["YOUR TASK"],
      order_text: prompt, max_sub: maxSub, top_level: topLevel, status: "pending", project: me.project });
    store.log("order-given", me.code, row.order_id, `${rankName(level)}: ${row.task.slice(0, 200)}`);
    return { ok: true, order: row };
  }

  const plain = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "_");

  /** On platforms that hide the order's text from hooks, the order is filed first and matched by name. */
  function commissionFiled(me, { orderName, agentKind: type, service, callId }, command) {
    if (service && me.level < 3 && me.depth < levels) return commission(me, { prompt: "", type, agentKind: type, service, callId });
    const order = store.all("SELECT * FROM agents WHERE superior = ? AND key IS NULL AND status = 'pending' AND kind = 'work' AND created > ? ORDER BY created DESC",
      me.code, clock.now() - 3600000).find((item) => plain(item.order_id) === plain(orderName));
    if (!order) {
      if (me.level === 3 || me.depth >= levels) return commission(me, { prompt: "", agentKind: type });
      return refuse(`This platform hides the order from Mil-AI, so file it first, then create the agent with the ORDER ID as its task name and the same text as its message:\n${command} order give --me ${me.code} --text "<the whole order>"\nThe order's fields:\n${ORDER_TEMPLATE}`);
    }
    const others = activeSubordinates(me.code).filter((item) => item.code !== order.code);
    if (others.length >= me.max_sub) return refuse(`You already have ${others.length} active subordinates, your maximum. Judge the finished ones or wait.`);
    store.run("UPDATE agents SET call_id = ?, type = ?, created = ? WHERE code = ?", callId, type || null, clock.now(), order.code);
    return { ok: true, order };
  }

  function creationFailed(session, callId) {
    const order = store.get("SELECT * FROM agents WHERE session = ? AND call_id = ? AND status = 'pending'", session, callId);
    if (order) close(order, order.kind === "work" ? "lost" : "closed", "the agent could not be created");
  }

  function close(agent, status, why) {
    store.run("UPDATE agents SET status = ?, ended = ?, judgment = COALESCE(?, judgment) WHERE code = ?", status, clock.now(), why || null, agent.code);
    if (agent.kind === "work") store.log(`order-${status}`, agent.code, agent.order_id, why);
  }

  /** Nearest superior still in service: when one is interrupted, its subordinates pass to the next one up. */
  function commander(agent) {
    let superior = agent.superior && byCode(agent.superior);
    while (superior && superior.superior && !["active", "reported", "correcting"].includes(superior.status)) superior = byCode(superior.superior);
    return superior || null;
  }

  function awaitingJudgment(code) {
    return store.all("SELECT * FROM agents WHERE kind = 'work' AND status = 'reported' ORDER BY ended")
      .filter((agent) => (commander(agent) || {}).code === code);
  }

  /** Files a report. The answer is a reason to send the agent back, or null when the report is complete. */
  function report(agent, text, force) {
    const fields = parseFields(text, REPORT_FIELDS);
    if (!force) {
      const lacking = missing(fields, REPORT_FIELDS);
      if (lacking.length) return `Your final message must be a report with every field. Missing: ${lacking.join(", ")}. Use one line per field: ${REPORT_FIELDS.join(", ")}.`;
      if (!/^\W*(completed|partial|blocked)\b/i.test(fields.OUTCOME)) return "OUTCOME must be completed, partial or blocked.";
      const unjudged = awaitingJudgment(agent.code);
      if (unjudged.length) return `Judge your subordinates before reporting: ${unjudged.map((item) => item.order_id).join(", ")}.`;
      const open = store.all("SELECT * FROM agents WHERE superior = ? AND problems_open = 1", agent.code);
      if (open.length && NOTHING.test(fields.PROBLEMS)) {
        return `PROBLEMS says there are none, but these are still open and must be passed up: ${open.map((item) => `${item.order_id}: ${oneLine(item.problems)}`).join(" | ")}`;
      }
    }
    const outcome = (/^\W*(completed|partial|blocked)\b/i.exec(fields.OUTCOME || "") || [, "unclear"])[1].toLowerCase();
    store.run("UPDATE agents SET report = ?, outcome = ?, problems = ?, status = 'reported', ended = ?, announced = 0 WHERE code = ?",
      String(text || "").slice(0, 20000), outcome, fields.PROBLEMS || "The report did not follow the format.", clock.now(), agent.code);
    store.log("report", agent.code, agent.order_id, outcome);
    return null;
  }

  function judge(me, orderId, verdict, { evidence, problems, note } = {}) {
    return store.tx(() => {
      const agent = store.all("SELECT * FROM agents WHERE order_id = ? ORDER BY created DESC", orderId)
        .find((item) => (commander(item) || {}).code === me.code);
      if (!agent) return refuse(`No subordinate of yours has the order "${orderId}".`);
      if (["accepted", "taken-over", "lost"].includes(agent.status)) return refuse(`Order "${orderId}" is already closed (${agent.status}).`);
      if (verdict === "accepted") {
        if (agent.status !== "reported") return refuse(`Order "${orderId}" has no report yet (${agent.status}).`);
        if (!evidence) return refuse("Say which concrete evidence you checked yourself: --evidence \"file, test or result\".");
        const hasProblems = !NOTHING.test(agent.problems || "none");
        if (hasProblems && !["open", "resolved"].includes(problems)) {
          return refuse(`The report lists problems: ${oneLine(agent.problems)}\nAdd --problems resolved or --problems open. Open ones must appear in your own report.`);
        }
        store.run("UPDATE agents SET problems_open = ? WHERE code = ?", hasProblems && problems === "open" ? 1 : 0, agent.code);
      } else if (verdict === "correct") {
        if (agent.status !== "reported") return refuse(`Order "${orderId}" has no report to correct (${agent.status}).`);
        if (!note) return refuse("Say what is missing: --note \"...\".");
        if (agent.corrections >= MAX_CORRECTIONS) {
          return refuse(`Order "${orderId}" was already corrected ${MAX_CORRECTIONS} times. Take it over, change approach, or report to your superior.`);
        }
        store.run("UPDATE agents SET status = 'correcting', corrections = corrections + 1, nags = 0, report = NULL WHERE code = ?", agent.code);
        store.log("order-correct", agent.code, orderId, note);
        return { ok: true, agent: byCode(agent.code), send: true };
      } else if (!["taken-over", "lost"].includes(verdict)) {
        return refuse("--verdict must be accepted, correct, taken-over or lost.");
      }
      close(agent, verdict, evidence || note);
      return { ok: true, agent: byCode(agent.code) };
    });
  }

  function chart() {
    const rows = store.all("SELECT * FROM agents ORDER BY created");
    const time = (value) => (value ? new Date(value).toTimeString().slice(0, 5) : "--:--");
    const describe = (agent) => {
      const what = agent.kind === "general" ? `session on ${agent.platform}${agent.project ? `, ${agent.project}` : ""}`
        : agent.kind === "service" ? `service agent ${oneLine(agent.type)}`.trim() : `${agent.order_id}: ${oneLine(agent.task.split("\n")[0].slice(0, 80))}`;
      return `${rankName(agent.level)} ${agent.code} | ${what} | ${agent.status}${agent.outcome ? ` (${agent.outcome})` : ""} | ${time(agent.started || agent.created)}-${agent.ended ? time(agent.ended) : ""}`;
    };
    const lines = [];
    const walk = (agent, prefix) => {
      const children = rows.filter((row) => row.superior === agent.code);
      children.forEach((child, index) => {
        const last = index === children.length - 1;
        lines.push(`${prefix}${last ? "└── " : "├── "}${describe(child)}`);
        walk(child, prefix + (last ? "    " : "│   "));
      });
    };
    return { rows, render: (root) => { lines.length = 0; lines.push(describe(root)); walk(root, ""); return lines.join("\n"); } };
  }

  return { alreadyGiven, activeSubordinates, awaitingJudgment, bindCall, byCode, chart, close, commander, commission, commissionFiled, creationFailed,
    enlist, general, identify, judge, keyOf, rankName, report, usable };
}

module.exports = { ACTIVE, NOTHING, ORDER_FIELDS, ORDER_TEMPLATE, REPORT_FIELDS, create, parseFields };
