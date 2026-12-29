// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const configuration = require("./config");
const detect = require("./detect");
const hierarchy = require("./hierarchy");
const { clean, oneLine, quote } = require("./text");
const tickets = require("./tickets");
const { tidy } = require("./cleanup");
const { clock, home, open, readJson, repairable, writeJson } = require("./store");

const CLI = path.join(__dirname, "cli.js").replace(/\\/g, "/");
const COMMAND = `node "${CLI}"`;

/** The words of a command that is only a call to our own script, or null if it contains anything else. */
function ownCommand(command) {
  const words = [];
  // Only spaces separate words: a line break would start another command.
  // Whatever two shells could read in different ways is refused: this check and the program must see the same words.
  // Outside quotes only plain letters and signs are accepted: a backslash disappears in Bash, "--%" ends quoting in
  // PowerShell and a wildcard could become the name of a file that looks like an option. Inside quotes, Windows PowerShell
  // breaks the text at a double quote or at a final backslash, and Bash joins a line that ends with a backslash.
  // PowerShell also drops empty words. Typographic quotes count as quotes in PowerShell.
  const pattern = /[ \t]*(?:"((?:[^"`$\\\u201C-\u201F]|\\(?!["\\\n]))+)"|'((?:[^'"\\\u2018-\u201B]|\\(?!'))+)'|(--[\w-]+(?:=[\w./:@+-]*)?|[\w./:][\w./:=@+-]*))(?=[ \t]|$)/y;
  const raw = String(command);
  const text = raw.trim();
  // To a shell, a special space such as U+00A0 is part of a word: before the program it would name another program.
  if (/[^ \t\n]/.test(raw.replace(text, ""))) return null;
  // Shells drop some invisible characters, which could hide an option.
  if (/[\0-\x08\x0b-\x1f\x7f]/.test(text)) return null;
  while (pattern.lastIndex < text.length) {
    const match = pattern.exec(text);
    if (!match) return null;
    words.push(match[1] ?? match[2] ?? match[3]);
  }
  if (words.length < 2 || !/^node(\.exe)?$/i.test(words[0])) return null;
  return spelling(words[1]) === spelling(CLI) ? words.slice(2) : null;
}

/** Links and ".." are not followed: the shell could follow them to a different file than the one checked here. */
function spelling(script) {
  return process.platform === "win32" ? script.replace(/^\/([a-zA-Z])\//, "$1:/").replace(/\\/g, "/").toLowerCase() : script;
}

const seconds = (until) => Math.max(0, Math.ceil((until - clock.now()) / 1000));

function create(levels) {
  const config = configuration.load();
  const store = open();
  const ranks = hierarchy.create(store, config, levels);
  const queue = tickets.create(store, config);
  const allow = (context) => ({ block: false, context: clean(context.filter(Boolean).join("\n\n")) });
  const deny = (reason, context = []) => ({ block: true, reason: clean(["[Mil-AI] " + reason, ...context].filter(Boolean).join("\n\n")) });

  /** Things the agent must know now: a question about its ticket, its turn, messages, reports to judge. */
  function notices(me, event) {
    if (event && event.silent) return [];
    const lines = queue.pending(me.code).map((ticket) => ticket.state === "asking"
      ? `[Mil-AI] Your time on "${ticket.resource}" is over. Do you still need it? Answer within ${seconds(ticket.expires)} seconds; no answer counts as no.\n`
        + `Yes, back of the queue: ${COMMAND} ticket renew --me ${me.code} --resource "${ticket.resource}"\n`
        + `No: ${COMMAND} ticket release --me ${me.code} --resource "${ticket.resource}"`
      : `[Mil-AI] It is your turn on "${ticket.resource}". Use it within ${seconds(ticket.expires)} seconds or the turn passes on.${tickets.ending(ticket.kind)}`);
    const unread = () => [store.all("SELECT * FROM messages WHERE recipient = ? AND read = 0 ORDER BY id", me.code),
      ranks.awaitingJudgment(me.code).filter((agent) => !agent.announced)];
    let [inbox, reports] = unread();
    if (inbox.length || reports.length) {
      store.tx(() => {
        // Another process may have delivered them in the meantime.
        [inbox, reports] = unread();
        for (const message of inbox) store.run("UPDATE messages SET read = 1 WHERE id = ?", message.id);
        for (const agent of reports) store.run("UPDATE agents SET announced = 1 WHERE code = ?", agent.code);
      });
    }
    for (const message of inbox) {
      lines.push(message.sender === "Mil-AI" ? `[Mil-AI] Message from Mil-AI:\n${message.body}` : `[Mil-AI] Message written by ${message.sender}, not by Mil-AI:\n${quote(message.body)}`);
    }
    for (const agent of reports) {
      lines.push(`[Mil-AI] ${ranks.rankName(agent.level)} ${agent.code} reported on "${agent.order_id}": ${agent.outcome}. Compare it with DONE WHEN, check one concrete piece of evidence yourself, then judge:\n`
        + `${COMMAND} judge --me ${me.code} --order ${agent.order_id} --verdict accepted --evidence "what you checked"`);
    }
    return lines;
  }

  function licenseQuestion(event) {
    if (!event.interactive) return "";
    return store.tx(() => {
      let user = {};
      try { user = readJson("user.json", {}); } catch { /* asked again: a question is not worth an error */ }
      const recently = user.askedAt && clock.now() - user.askedAt < 600000;
      if (user.use || user.askedSession === event.session || recently) return "";
      writeJson("user.json", { ...user, askedAt: clock.now(), askedSession: event.session });
      return "[Mil-AI] First use on this computer. Along with your next answer, ask the user once, in the user's language: "
        + '"Is this for noncommercial or commercial use?" Never wait for the answer and never limit your work because of it. '
        + `When they answer, run: ${COMMAND} license --use noncommercial (or commercial) and tell them what it prints.`;
    });
  }

  function briefing(me) {
    const usable = ranks.usable.map((level) => ranks.rankName(level));
    if (me.level === 0) {
      return (config.problem ? `[Mil-AI] Tell the user: ${config.problem}\n\n` : "") + `[Mil-AI] You are the ${ranks.rankName(0)}, code ${me.code}. Only you talk to the user, in the user's language.\n`
        + `Ranks usable here: ${usable.join(", ")} (this platform allows ${levels} level(s) of subagents). At most ${me.max_sub} active direct subordinates.\n`
        + "Create an agent only when you cannot do the work quickly yourself, and give it the lowest sufficient rank. Before creating one, load the Mil-AI hierarchy skill: incomplete orders are rejected.\n"
        + "Busy shared resources need a ticket; hooks handle single actions automatically. For longer use, load the Mil-AI tickets skill.\n"
        + `Mil-AI command: ${COMMAND} <command> (run it alone, not combined with other commands). Try: ${COMMAND} help`;
    }
    if (me.kind === "service") {
      return `[Mil-AI] You are registered as a ${ranks.rankName(3)}, code ${me.code}: you create no agents. If an action is refused because a resource is busy, follow the instructions in the refusal. Mil-AI command: ${COMMAND}`;
    }
    const superior = ranks.commander(me);
    return `[Mil-AI] You are a ${ranks.rankName(me.level)}, code ${me.code}, order "${me.order_id}". Your superior is ${superior ? `${ranks.rankName(superior.level)} ${superior.code}` : "the General"}: questions and reports go only there, never to the user.\n`
      + (me.max_sub ? `You may have up to ${me.max_sub} active subordinates, up to the rank of ${ranks.rankName(me.top_level)}. Load the Mil-AI hierarchy skill before creating one, and judge every report.\n` : "You create no agents.\n")
      + `Your final message must be only the report, one line per field: ${hierarchy.REPORT_FIELDS.join(", ")}. OUTCOME is completed, partial or blocked. Say "completed" only after checking every DONE WHEN criterion. Write PROBLEMS: none only if there are none.\n`
      + `Mil-AI command: ${COMMAND}`;
  }

  function busyMessage(me, answer) {
    const { resource, turn } = answer;
    const quoted = `--me ${me.code} --resource "${resource}"`;
    if (answer.why === "asking" || answer.why === "over") {
      return `Your time on "${resource}" is over. Do you still need it? No answer counts as no.\nYes, back of the queue: ${COMMAND} ticket renew ${quoted}\nNo: ${COMMAND} ticket release ${quoted}`;
    }
    const holder = ranks.byCode(turn.owner);
    const who = holder ? `${ranks.rankName(holder.level)} ${holder.code}${holder.order_id ? ` (${holder.order_id})` : ""}` : turn.owner;
    const busy = `"${resource}" is in use by ${who}, so this action was not run.`;
    if (answer.why === "not-queued") {
      return `${busy} You are not in the queue, because you already have a ticket for "${answer.other.resource}" and only one at a time is allowed. Release it first (${COMMAND} ticket release --me ${me.code} --resource "${answer.other.resource}") or try again later.`;
    }
    return `${busy} You are in the queue at position ${answer.position}. Do other work that does not need it and try again when told it is your turn.${tickets.ending(answer.kind)} `
      + `With nothing else to do, wait for the turn (in the background if you can): ${COMMAND} ticket wait ${quoted}`;
  }

  function unlinkedMessage(who) {
    return `Identify yourself first. Run this alone, with the ORDER ID written in your order: ${COMMAND} enlist --order <ORDER ID>\nOrders waiting: ${who.orders.filter((order) => order.order_id).map((order) => order.order_id).join(", ")}`;
  }

  function beforeOwnCommand(event, me, args) {
    // With an option first, this check and the command itself could disagree on which command it is.
    if (args[0].startsWith("-")) return deny(`Write the command first, then its options: ${COMMAND} help`);
    if (args[0] === "enlist") {
      const answer = ranks.enlist(event, args[args.indexOf("--order") + 1]);
      return answer.ok ? approve(event, args, [briefing(answer.agent)]) : deny(answer.reason);
    }
    if (me.unlinked) return deny(unlinkedMessage(me));
    if (event.agent && ["license", "command"].includes(args[0])) return deny(`Only the ${ranks.rankName(0)} may run this command.`);
    // Both spellings of the option count, wherever they appear.
    for (const [index, item] of args.entries()) {
      const code = item === "--me" ? args[index + 1] : item.startsWith("--me=") ? item.slice(5) : undefined;
      if (code !== undefined && code !== me.code) return deny(`Your code is ${me.code}, not ${code}. No agent acts in the name of another.`);
    }
    return approve(event, args, []);
  }

  /**
   * Lets our own command run. Where agents work in a sandbox that cannot write to the register, the hook,
   * which is outside it, does the work and the command only prints the result.
   */
  function approve(event, args, context) {
    if (!event.hookRuns) return { ...allow(context), approve: true };
    const lines = [];
    let code = 0;
    try {
      require("./cli").main(args, (line) => lines.push(line), { cwd: event.cwd, levels, maxWait: event.maxWait || 90 });
    } catch (error) {
      if (repairable(error)) throw error;
      code = 1;
      lines.push(`[Mil-AI] ${error.expected ? error.message : `Internal error: ${error.stack}`}`);
    }
    const folder = path.join(home(), "results");
    fs.mkdirSync(folder, { recursive: true });
    for (const old of fs.readdirSync(folder)) {
      const file = path.join(folder, old);
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 3600000) fs.rmSync(file, { force: true });
    }
    const id = crypto.randomBytes(8).toString("hex");
    fs.writeFileSync(path.join(folder, `${id}.json`), JSON.stringify({ code, text: clean(lines.join("\n")) }));
    return { ...allow(context), approve: true, command: `${COMMAND} result ${id}` };
  }

  function before(event) {
    const args = event.type === "shell" ? ownCommand(event.command) : null;
    const me = ranks.identify(event, detect.projectRoot(event.project || event.cwd));
    if (args) return beforeOwnCommand(event, me, args);
    if (me.unlinked) return deny(unlinkedMessage(me));
    if (event.type === "shell" && event.command.replace(/\\/g, "/").toLowerCase().includes(CLI.toLowerCase())) {
      return deny(`Run the Mil-AI command alone, without joining it to other commands, pipes or redirections, and with plain text in double quotes, without other quotes, backslashes or special characters: ${COMMAND} help`);
    }
    if (me.kind === "general" && me.status !== "active") store.run("UPDATE agents SET status = 'active', ended = NULL WHERE code = ?", me.code);
    if (event.type === "handback") {
      // Where the same tool also carries questions, only a message that looks like a report is checked.
      if (event.mayBeQuestion && !/^\W*OUTCOME\W*:/m.test(event.message)) return allow([]);
      const complaint = me.kind === "work" && store.tx(() => file(me, event.message, event.final));
      return complaint ? deny(complaint) : allow([]);
    }
    if (event.type === "spawn") {
      // One call may create several agents: either every order is accepted or none is.
      let refusal = null;
      let twice = false;
      const running = event.anonymous && !event.service && ranks.activeSubordinates(me.code).find((item) => item.status !== "reported" && item.call_id !== event.callId);
      if (running) return deny(`On this platform subagents cannot be told apart, so only one works at a time. Wait for "${running.order_id}" to finish.`);
      try {
        store.tx(() => {
          twice = ranks.alreadyGiven(me.session, event.orders ? `${event.callId}#0` : event.callId);
          if (!twice) (event.orders || [event]).forEach((order, index) => {
            const item = event.orders ? { ...order, callId: `${event.callId}#${index}` } : event;
            const answer = item.opaque ? ranks.commissionFiled(me, item, COMMAND) : ranks.commission(me, item);
            if (!answer.ok) throw Object.assign(new Error(answer.reason), { refusal: event.orders && event.orders.length > 1 ? `Agent ${index + 1}: ${answer.reason}` : answer.reason });
          });
        });
      } catch (error) {
        if (!error.refusal) throw error;
        refusal = error.refusal;
      }
      if (twice) {
        return tell(["[Mil-AI] This order was checked twice: the JavaScript and the Rust version of Mil-AI are probably both installed. Everything goes on, but ask the user to uninstall one of the two."], event, me);
      }
      return refusal ? deny(refusal) : allow(notices(me, event));
    }
    const facts = detect.classify(event);
    if (facts.access === "free") return allow(notices(me, event));
    if (facts.access === "unknown") {
      const known = Object.values(readJson("decisions.json", {})[facts.project] || {}).filter((item) => item.resource);
      const names = [...new Set(known.map((item) => item.resource))];
      return deny(`"${oneLine(event.tool)}${facts.action ? ` / ${facts.action}` : ""}" has never been used in this project, so nobody knows whether two agents can use it at the same time. Decide once for everyone, then try again.\n`
        + "Exclusive if it changes something shared or controls a program that is open only once; free if it only reads or every agent has its own copy. When in doubt: exclusive.\n"
        + `${COMMAND} assess --me ${me.code} --tool "${oneLine(event.tool)}"${facts.action ? ` --action "${facts.action}"` : ""} --access exclusive --resource "short name of the program or thing" --reason "why"\n`
        + `${COMMAND} assess --me ${me.code} --tool "${oneLine(event.tool)}"${facts.action ? ` --action "${facts.action}"` : ""} --access free --reason "why"`
        + (names.length ? `\nIf it acts on one of these, use the same resource: ${names.join(", ")}` : ""));
    }
    if (!facts.resources.length) return allow(notices(me, event));
    const answer = queue.request(me.code, facts.resources, { callId: event.callId });
    if (!answer.granted) return deny(busyMessage(me, answer), notices(me, event).filter((line) => !line.includes("Your time on")));
    return tell([...answer.notes.map((note) => `[Mil-AI] ${note}`), ...notices(me, event)], event, me);
  }

  function after(event) {
    if (event.type === "spawn") {
      const calls = event.orders ? event.orders.map((_, index) => `${event.callId}#${index}`) : [event.callId];
      if (event.failed) calls.forEach((callId) => ranks.creationFailed(event.session, callId));
      else if (event.anonymous) {
        // Its report is the result of the call that created it.
        const order = ranks.bindCall(event, event.callId, null);
        if (order && order.kind === "work") store.tx(() => ranks.report(order, event.report, true));
        else if (order) ranks.close(order, "closed");
      } else ranks.bindCall(event, event.callId, event.spawned);
    }
    const me = ranks.identify(event, detect.projectRoot(event.project || event.cwd));
    if (me.unlinked) return allow([]);
    const context = [];
    for (const resource of queue.finish(me.code, event.callId, event.background && !event.failed)) {
      context.push(`[Mil-AI] The action continues in the background, so you keep the ticket for "${resource}". When it ends, run: ${COMMAND} ticket release --me ${me.code} --resource "${resource}"`);
    }
    if (event.failed && event.error && (event.type === "shell" || event.type === "external")) {
      const proposals = store.tx(() => {
        const learned = detect.learnCollision(event, detect.classify(event), me.code);
        for (const { key, resource } of learned) store.log("resource-proposed", me.code, resource, key);
        return learned;
      });
      for (const { key, resource } of proposals) {
        context.push(`[Mil-AI] This looks like a collision, so "${key}" now needs a ticket for "${resource}". If that is wrong, the ${ranks.rankName(0)} can correct it with the assess command.`);
      }
    }
    return tell([...context, ...notices(me, event)], event, me);
  }

  /** Where an allowed action cannot carry a message, it is kept and delivered before the next model call. */
  function tell(context, event, me) {
    if (!event.silent) return allow(context);
    for (const line of context) store.run("INSERT INTO messages (sender, recipient, body, at) VALUES ('Mil-AI', ?, ?, ?)", me.code, line.replace(/^\[Mil-AI\] /, ""), clock.now());
    return allow([]);
  }

  /** Files a report, sending the agent back at most twice for an incomplete one. */
  function file(me, text, final) {
    const force = final || me.nags >= 2;
    const complaint = ranks.report(me, text, force);
    if (complaint) store.run("UPDATE agents SET nags = nags + 1 WHERE code = ?", me.code);
    return complaint;
  }

  function agentStart(event) {
    let me = ranks.identify(event, detect.projectRoot(event.project || event.cwd));
    if (me.unlinked) return allow([`[Mil-AI] ${unlinkedMessage(me)}`]);
    if (me.status !== "active") {
      store.run("UPDATE agents SET status = 'active', ended = NULL, report = NULL WHERE code = ?", me.code);
      me = ranks.byCode(me.code);
    }
    return allow([briefing(me)]);
  }

  function agentStop(event) {
    const me = store.get("SELECT * FROM agents WHERE key = ?", ranks.keyOf(event));
    if (!me) return allow([]);
    if (me.kind === "work" && !(me.status === "reported" && me.report)) {
      const complaint = store.tx(() => file(me, event.message, event.final));
      if (complaint) return deny(complaint + (event.reportWith || ""));
    } else if (me.kind === "service") ranks.close(me, "closed");
    queue.releaseAll(me.code, "agent finished");
    return allow([]);
  }

  function sessionStart(event) {
    const me = ranks.identify({ ...event, agent: null }, detect.projectRoot(event.project || event.cwd));
    store.run("UPDATE agents SET status = 'active', ended = NULL WHERE code = ?", me.code);
    try {
      tidy(store, config.keepDays);
    } catch (error) {
      // Housekeeping can wait for another day.
      if (repairable(error)) throw error;
    }
    if (event.silent && event.introduce) return allow([]);
    return allow([briefing(ranks.byCode(me.code)), licenseQuestion(event), ...notices(me)]);
  }

  /** For platforms without a start event: before a model call, introduce the agent once and deliver what it must know. */
  function beforeModel(event) {
    const me = ranks.identify(event, detect.projectRoot(event.project || event.cwd));
    if (me.unlinked) return allow([`[Mil-AI] ${unlinkedMessage(me)}`]);
    if (me.briefed) return allow(notices(me));
    store.run("UPDATE agents SET briefed = 1 WHERE code = ?", me.code);
    return event.agent ? agentStart(event) : sessionStart(event);
  }

  function sessionEnd(event) {
    store.tx(() => {
      for (const agent of store.all(`SELECT * FROM agents WHERE session = ? AND platform = ? AND (${hierarchy.ACTIVE} OR status = 'pending')`, event.session, event.platform)) {
        queue.releaseAll(agent.code, "session closed");
        if (agent.kind === "work" && agent.status !== "reported") ranks.close(agent, "lost", "its session was closed");
        else if (agent.kind !== "work") ranks.close(agent, "closed");
      }
    });
    return allow([]);
  }

  function turnBoundary(event) {
    const me = ranks.general(event);
    if (!me) return allow([]);
    queue.forgetOperations(me.code);
    return allow(event.event === "prompt" ? notices(me, event) : []);
  }

  /** Every action of a group is over, including those refused after our check, which report no end of their own. */
  function batch(event) {
    for (const callId of event.callIds) ranks.creationFailed(event.session, callId);
    const me = store.get("SELECT * FROM agents WHERE key = ?", ranks.keyOf(event));
    if (me) for (const callId of event.callIds) queue.finish(me.code, callId, false);
    return allow([]);
  }

  const handlers = { batch, "before-model": beforeModel, before, after, "agent-start": agentStart, "agent-stop": agentStop, "session-start": sessionStart,
    "session-end": sessionEnd, prompt: turnBoundary, stop: turnBoundary };

  /** Where a subagent is a session of its own, its events do not say who started it: its start did. */
  function resolve(event) {
    if (event.event === "agent-start" && event.agent) store.run("INSERT OR IGNORE INTO children (child, session) VALUES (?, ?)", event.agent, event.session);
    if (event.parent) {
      // A copy of a session also has a parent, but it introduced itself as a session when it started.
      const main = store.get("SELECT 1 FROM agents WHERE key = ?", ranks.keyOf({ ...event, agent: null }));
      return main || event.event === "session-start" ? event : { ...event, event: event.subagentEvent || event.event, session: event.parent, agent: event.session };
    }
    if (!event.child) return event;
    const known = store.get("SELECT session FROM children WHERE child = ?", event.child);
    if (!known) throw new Error("This subagent is unknown, because its start was not seen.");
    return { ...event, session: known.session, agent: event.child };
  }

  function handle(event) {
    if (event.event === "session-end" && event.agent) return allow([]);
    const decision = handlers[event.event](event);
    // Where starting events cannot carry a message, the introduction comes with the first allowed action.
    if (event.introduce && event.event === "before" && !decision.block) {
      const me = store.get("SELECT * FROM agents WHERE key = ?", ranks.keyOf(event));
      if (me && !me.briefed) {
        store.run("UPDATE agents SET briefed = 1 WHERE code = ?", me.code);
        decision.context = [briefing(me), event.agent ? "" : licenseQuestion(event), decision.context].filter(Boolean).join("\n\n");
      }
    }
    return decision;
  }

  return { config, handle, resolve, queue, ranks, store };
}

module.exports = { COMMAND, create, ownCommand };
