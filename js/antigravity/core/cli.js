// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const detect = require("./detect");
const { NOTHING, parseFields, REPORT_FIELDS } = require("./hierarchy");
const { COMMAND, create } = require("./engine");
const { clock, home, readJson, repairing, sleep, writeJson } = require("./store");
const { ending } = require("./tickets");
const { badName, clean, oneLine, quote, unsigned } = require("./text");

const HELP = `Mil-AI: chain of command and tickets for coding agents. <me> is your own code.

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
  enlist --order <ORDER ID>                         a new agent identifies itself`;

const NOTICE = "Free for noncommercial use. Commercial use requires a license: see COMMERCIAL.md";

function fail(message) {
  const error = new Error(message);
  error.expected = true;
  throw error;
}

function parse(argv) {
  const words = [];
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const match = /^--([\w-]+)(?:=([\s\S]*))?$/.exec(argv[i]);
    if (!match) { words.push(argv[i]); continue; }
    let value = match[2];
    if (value === undefined) value = i + 1 < argv.length && !/^--[a-z]/.test(argv[i + 1]) ? argv[++i] : true;
    if (["decision", "problem", "next"].includes(match[1])) (options[match[1]] = options[match[1]] || []).push(value);
    // Keeping only one of the values would lose the others without a word.
    else if (Object.hasOwn(options, match[1])) fail(`Write --${match[1]} only once, with everything in it.`);
    else options[match[1]] = value;
  }
  return { words, options };
}

/** Runs one command. Hooks call it directly, with a context, where agents cannot write to the register. */
function main(argv, output, context = {}) {
  const print = (line) => output(clean(line));
  const { words, options } = parse(argv);
  const [name, sub] = words;
  if (!name || name === "help") return print(HELP);
  if (name === "result") {
    if (!/^[0-9a-f]{16}$/.test(sub || "")) fail("Unknown result.");
    const result = JSON.parse(fs.readFileSync(path.join(home(), "results", `${sub}.json`), "utf8"));
    if (result.code) fail(result.text.replace(/^\[Mil-AI\] /, ""));
    return print(result.text);
  }
  // Outside a hook the levels are unknown, but they only matter when creating agents.
  const { config, queue, ranks, store } = create(context.levels ?? 3);
  const project = detect.projectRoot(context.cwd || process.cwd());

  const me = () => {
    const agent = typeof options.me === "string" && ranks.byCode(options.me);
    return agent || fail(options.me ? `Unknown code "${options.me}".` : "Add --me <your code>.");
  };
  const text = (option) => (typeof options[option] === "string" && options[option].trim() ? options[option].trim() : fail(`Add --${option} "...".`));
  const nameOf = (option) => {
    const name = text(option);
    const problem = badName(name);
    return problem ? fail(problem) : name;
  };
  const label = (code) => {
    const agent = ranks.byCode(code);
    return agent ? `${ranks.rankName(agent.level)} ${code}${agent.order_id ? ` (${agent.order_id})` : ""}` : code;
  };

  function resource(owner) {
    if (options.resource === undefined) {
      const mine = store.all("SELECT resource FROM tickets WHERE owner = ?", owner);
      return mine.length === 1 ? mine[0].resource : fail("Add --resource \"...\".");
    }
    const given = text("resource");
    return store.get("SELECT 1 FROM tickets WHERE resource = ?", given) ? given : detect.resourceId(nameOf("resource"), project, options.scope);
  }

  function wait(limit, check) {
    const until = clock.now() + Math.min(limit, context.maxWait || Infinity) * 1000;
    for (;;) {
      const answer = check();
      if (answer !== undefined) return answer;
      if (clock.now() >= until) return undefined;
      sleep(Math.min(1000, Math.max(1, until - clock.now())));
    }
  }

  const ticketCommands = {
    status() {
      const all = queue.status();
      if (!all.length) return print("No tickets: every resource is free.");
      let last = null;
      let place = 0;
      for (const ticket of all) {
        if (ticket.resource !== last) { print(ticket.resource); last = ticket.resource; place = 0; }
        const left = Math.round((ticket.expires - clock.now()) / 1000);
        const running = store.get("SELECT COUNT(*) AS n FROM operations WHERE ticket = ?", ticket.id).n;
        const state = { waiting: `waiting, position ${++place}`, offered: `next, must start within ${left} s`,
          asking: `asked whether it still needs it, ${left} s to answer`,
          held: left >= 0 ? `has the turn, ${left} s left` : "time over, waiting for the running operation to end" }[ticket.state];
        if (ticket.state !== "waiting") place = 0;
        print(`  ${label(ticket.owner)}: ${state}${running ? ", operation running" : ""}`);
      }
    },
    take() {
      const owner = me().code;
      const target = resource(owner);
      const answer = queue.take(owner, target);
      if (answer.granted) {
        print(`The turn on "${target}" is yours for ${config.duration(target) / 60000} minutes. Release it as soon as you finish: ${COMMAND} ticket release --me ${owner} --resource "${target}"`);
        return answer.notes.forEach((note) => print(note));
      }
      if (answer.why === "one-ticket") fail(`You already have a ticket for "${answer.other.resource}". Release it first: one ticket at a time.`);
      if (answer.why === "queued") return print(`Busy. You are in the queue for "${target}" at position ${answer.position}. Do other work, or wait: ${COMMAND} ticket wait --me ${owner} --resource "${target}"`);
      return print(`Your time on "${target}" is over. Use "ticket renew" to go to the back of the queue, or "ticket release".`);
    },
    wait() {
      const owner = me().code;
      const target = resource(owner);
      const limit = options.max === undefined ? config.waitSeconds : Number(options.max);
      if (!(limit > 0 && limit <= 7200)) fail("--max must be between 1 and 7200 seconds.");
      const answer = wait(limit, () => {
        const ticket = queue.look(owner, target);
        return !ticket ? null : ticket.state === "waiting" ? undefined : ticket;
      });
      if (answer === null) fail(`You are not in the queue for "${target}". Use "ticket take" to join it.`);
      if (answer) return print(`It is your turn on "${target}". Use it within ${Math.round(config.graceSeconds)} seconds.${ending(answer.kind)}`);
      const still = queue.look(owner, target);
      return print(`Not yet: position ${still ? still.position : "?"} for "${target}". You keep your place. Do other work or wait again.`);
    },
    renew() {
      const owner = me().code;
      const target = resource(owner);
      const answer = queue.renew(owner, target);
      if (!answer.found) fail(`You no longer have a ticket for "${target}". Use "ticket take" to join the queue.`);
      print({ held: `Nobody else is waiting: "${target}" is yours again for ${config.duration(target) / 60000} minutes.`,
        waiting: `You are at the back of the queue for "${target}", position ${answer.position}.`,
        offered: `It is already your turn on "${target}".`,
        running: `One of your operations on "${target}" is still running. Answer when it ends.` }[answer.state]);
    },
    release() {
      const owner = me().code;
      const target = resource(owner);
      print(queue.release(owner, target) ? `Released "${target}".` : `You had no ticket for "${target}".`);
    },
  };

  const commands = {
    chart() {
      const { rows, render } = ranks.chart();
      const roots = rows.filter((row) => !row.superior && (options.all || row.status === "active"));
      print(roots.length ? roots.map(render).join("\n\n") : "No open session.");
      print(`\n${NOTICE}`);
    },
    judge() {
      const verdict = text("verdict");
      const answer = ranks.judge(me(), text("order"), verdict, { evidence: options.evidence !== undefined && text("evidence"), problems: options.problems, note: options.note !== undefined && text("note") });
      if (!answer.ok) fail(answer.reason);
      if (!answer.send) queue.releaseAll(answer.agent.code, "order closed");
      print(answer.send ? `Correction ${answer.agent.corrections} of 2 recorded. Now send the note to the same agent${answer.agent.key ? ` (id ${answer.agent.key.split(":").pop()})` : ""}, so that it continues with its context.`
        : `Order "${options.order}" is ${verdict}. Its slot is free.`);
    },
    order() {
      const agent = me();
      if (sub === "give") {
        if (context.levels === undefined) fail("Not needed on this platform: write the order directly in the new agent's prompt.");
        const answer = store.tx(() => ranks.commission(agent, { prompt: text("text"), agentKind: null, callId: null }));
        if (!answer.ok) fail(answer.reason);
        return print(`Order "${answer.order.order_id}" is filed. Now create the agent within 2 minutes, with task name "${answer.order.order_id.toLowerCase().replace(/[^a-z0-9]+/g, "_")}" and the same text as its message.`);
      }
      const wanted = options.order === undefined ? agent : store.all("SELECT * FROM agents WHERE order_id = ? ORDER BY created DESC", text("order")).find((item) => (ranks.commander(item) || {}).code === agent.code);
      if (!wanted) fail(`No subordinate of yours has the order "${options.order}".`);
      print(wanted.order_text ? unsigned(wanted.order_text) : "You have no order: you are the one who gives them.");
      if (wanted.report) print(`\n--- REPORT WRITTEN BY ${wanted.code} ---\n${quote(wanted.report)}`);
    },
    handover() {
      const slug = `${path.basename(project)}-${require("node:crypto").createHash("sha256").update(project).digest("hex").slice(0, 6)}`;
      const folder = path.join(home(), "handovers");
      if (options.latest) {
        const files = fs.existsSync(folder) ? fs.readdirSync(folder).filter((item) => item.startsWith(slug)).sort() : [];
        return print(files.length ? fs.readFileSync(path.join(folder, files[files.length - 1]), "utf8") : "No handover for this project yet.");
      }
      const agent = me();
      const family = [];
      const collect = (code) => store.all("SELECT * FROM agents WHERE superior = ? AND kind = 'work' ORDER BY created", code).forEach((item) => { family.push(item); collect(item.code); });
      collect(agent.code);
      const list = (items) => (items.length ? items.map((item) => `- ${oneLine(item)}`).join("\n") : "- none recorded");
      const done = (item) => item.status === "accepted" || item.status === "taken-over";
      const line = (item) => `${item.order_id} (${ranks.rankName(item.level)}, ${item.status}): ${item.task.replace(/\s+/g, " ")}`;
      const decisions = family.flatMap((item) => {
        const made = parseFields(item.report, REPORT_FIELDS)["DECISIONS MADE"];
        return made && !NOTHING.test(made) ? [`${item.order_id}: ${made.replace(/\s+/g, " ")}`] : [];
      });
      const problems = family.filter((item) => item.problems_open || (!done(item) && item.problems && !NOTHING.test(item.problems))).map((item) => `${item.order_id}: ${item.problems.replace(/\s+/g, " ")}`);
      const goals = [...new Set(family.map((item) => item.goal))];
      const now = new Date(clock.now());
      const document = `# Handover: ${path.basename(project)}, ${now.toISOString().slice(0, 16).replace("T", " ")} UTC

## Goal
${options.goal ? oneLine(text("goal")) : goals.length ? goals.map(oneLine).join("\n") : "none recorded"}

## Decisions made
${list([...(options.decision || []), ...decisions])}

## Work finished
${list(family.filter(done).map(line))}

## Work open
${list(family.filter((item) => !done(item)).map(line))}

## Problems
${list([...(options.problem || []), ...problems])}

## Next step
${list(options.next || [])}
`;
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, `${slug}-${now.toISOString().replace(/[:.]/g, "-")}.md`);
      fs.writeFileSync(file, document);
      print(`${document}\nSaved to ${file}`);
    },
    ticket: () => (Object.hasOwn(ticketCommands, sub || "") ? ticketCommands[sub]() : fail("Use: ticket take, wait, renew, release or status.")),
    log() {
      const last = Math.min(Math.max(1, Number(options.last) || 40), 1000);
      const rows = store.all("SELECT * FROM log ORDER BY id DESC LIMIT ?", last).reverse();
      for (const row of rows) print([new Date(row.at).toISOString().slice(0, 19).replace("T", " "), row.event, row.agent, row.subject, row.detail].filter(Boolean).map(oneLine).join(" | "));
      if (!rows.length) print("The log is empty.");
    },
    assess() {
      const agent = me();
      const access = text("access");
      if (!["free", "exclusive"].includes(access)) fail("--access must be free or exclusive.");
      const key = detect.toolKey(nameOf("tool"), options.action === undefined ? null : nameOf("action"));
      const target = access === "exclusive" ? detect.resourceId(nameOf("resource"), project, options.scope) : null;
      const reason = oneLine(text("reason")).slice(0, 300);
      store.tx(() => {
        const existing = detect.own(readJson("decisions.json", {})[project] || {}, key);
        if (existing && (existing.access !== access || (target && existing.resource !== target))) {
          // Two agents may assess the same tool at the same moment: the first answer holds, or the queue would split.
          const current = `Already decided for this project: ${existing.access}${existing.resource ? ` ("${existing.resource}")` : ""}, because ${existing.reason}.`;
          if (agent.level !== 0) fail(`${current} Try the action again. Only the ${ranks.rankName(0)} may change it.`);
          if (!options.change) fail(`${current} Try the action again. If the decision is wrong, repeat this command with --change.`);
        }
        detect.decide(project, key, { access, ...(target && { resource: target }), reason, source: "assessed by an agent", by: agent.code });
        store.log("resource-assessed", agent.code, target || key, `${access}: ${reason}`);
      });
      print(`Recorded for every agent in this project: "${key}" is ${access}${target ? `, resource "${target}"` : ""}. Now try the action again.`);
    },
    decisions() {
      const known = Object.entries(readJson("decisions.json", {})[project] || {});
      for (const [key, item] of known) print(`${key}: ${item.access}${item.resource ? ` (${item.resource})` : ""} - ${item.reason} [${item.source}]`);
      if (!known.length) print("Nothing learned in this project yet.");
      print(`\nLearned decisions: ${path.join(home(), "decisions.json")}\nYour own rules, which always win: ${path.join(home(), "rules.json")}`);
    },
    command() {
      const agent = me();
      if (agent.kind !== "general") fail(`Only a session's ${ranks.rankName(0)} may do this.`);
      if (sub === "open") {
        store.tx(() => {
          if (agent.superior) fail("This session is itself under another command.");
          const code = `C-${require("node:crypto").randomBytes(3).toString("hex")}`;
          store.run("DELETE FROM commands WHERE general = ?", agent.code);
          store.run("INSERT INTO commands (code, general) VALUES (?, ?)", code, agent.code);
          print(`This session is now the command. In each other session, ask its agent to join Mil-AI command ${code}.`);
        });
      } else if (sub === "join") {
        store.tx(() => {
          const command = store.get("SELECT * FROM commands WHERE code = ?", text("code")) || fail("Unknown command code.");
          if (command.general === agent.code) fail("A session cannot join itself.");
          if (store.get("SELECT 1 FROM agents WHERE superior = ? AND kind = 'general'", agent.code)) fail("Other sessions are under this one, so it cannot join another.");
          const linked = store.get("SELECT COUNT(*) AS n FROM agents WHERE superior = ? AND kind = 'general' AND status = 'active' AND code <> ?", command.general, agent.code).n;
          if (linked >= config.linkedSessions) fail(`The command already has ${linked} linked sessions, its maximum.`);
          store.run("UPDATE agents SET superior = ?, level = 1, max_sub = ?, top_level = 2 WHERE code = ?", command.general, config.ranks[1].max, agent.code);
          store.log("session-joined", agent.code, command.general);
          print(`This session is now ${ranks.rankName(1)} ${agent.code} under ${ranks.rankName(0)} ${command.general}. Send reports with: ${COMMAND} send --me ${agent.code} --to ${command.general} --text "..."`);
        });
      } else fail("Use: command open, or command join.");
    },
    send() {
      const agent = me();
      const to = ranks.byCode(text("to")) || fail(`Unknown code "${options.to}".`);
      const upward = (ranks.commander(agent) || {}).code === to.code;
      if (!upward && (ranks.commander(to) || {}).code !== agent.code) fail("Messages go only to your direct superior or your direct subordinates.");
      store.run("INSERT INTO messages (sender, recipient, body, at) VALUES (?, ?, ?, ?)", agent.code, to.code, text("text"), clock.now());
      print(`Queued for ${label(to.code)}. It is delivered at that agent's next action, not immediately.`);
    },
    inbox() {
      const agent = me();
      const read = () => store.tx(() => {
        const rows = store.all("SELECT * FROM messages WHERE recipient = ? AND read = 0 ORDER BY id", agent.code);
        rows.forEach((row) => store.run("UPDATE messages SET read = 1 WHERE id = ?", row.id));
        return rows.length ? rows : undefined;
      });
      const rows = wait(Math.min(7200, Number(options.wait) || 0), read);
      if (!rows) return print("No new messages.");
      rows.forEach((row) => print(row.sender === "Mil-AI" ? `From Mil-AI:\n${row.body}\n` : `Written by ${label(row.sender)}, not by Mil-AI:\n${quote(row.body)}\n`));
    },
    license() {
      const use = text("use");
      if (!["noncommercial", "commercial"].includes(use)) fail("--use must be noncommercial or commercial.");
      store.tx(() => writeJson("user.json", { use, answeredAt: clock.now() }));
      print(use === "noncommercial" ? "Mil-AI is free for noncommercial use."
        : `Commercial use of Mil-AI requires a commercial license: see ${path.join(__dirname, "..", "COMMERCIAL.md")}. Everything keeps working meanwhile.`);
      print(`Saved only on this computer, in ${path.join(home(), "user.json")}. Run this command again to change it.`);
    },
    enlist() {
      const agent = store.get("SELECT * FROM agents WHERE order_id = ? AND key IS NOT NULL ORDER BY started DESC LIMIT 1", text("order")) || fail("The hook did not register you: Mil-AI's hooks may be off.");
      print(`You are ${ranks.rankName(agent.level)} ${agent.code}. Continue with your order.`);
    },
  };
  if (!Object.hasOwn(commands, name)) fail(`Unknown command "${name}". Run: ${COMMAND} help`);
  try {
    return commands[name]();
  } finally {
    store.close();
  }
}

if (require.main === module) {
  try {
    repairing(() => main(process.argv.slice(2), (line) => console.log(line)));
  } catch (error) {
    console.error(clean(`[Mil-AI] ${error.expected ? error.message : `Internal error: ${error.stack}`}`));
    process.exitCode = 1;
  }
}

module.exports = { main };
