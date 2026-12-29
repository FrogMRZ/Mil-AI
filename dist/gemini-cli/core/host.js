// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

/**
 * The part every hook shares: read the platform's JSON, let the core decide, write the platform's JSON.
 * An adapter provides:
 *   platform             its name in the register
 *   levels()             layers of subagents available below the main conversation
 *   translate(input)     the platform's message as a common event, or null when it is of no interest
 *   answer(decision, event, input)   the core's decision as the platform expects it, or null
 *   warn(message)        a warning for the user, in the platform's format
 *   gate(input)          true when the message asks permission for an action that may need a shared resource
 */
function run(adapter, input) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error(`Mil-AI needs Node.js 22.13 or later; this is ${process.versions.node}.`);
  const event = adapter.translate(input);
  if (!event || !event.event) return null;
  // Enough to recognize a collision; searching a huge output would keep the agent waiting.
  if (event.error) event.error = event.error.slice(0, 20000);
  return require("./store").repairing(() => {
    const engine = require("./engine").create(require("./config").load().levels(adapter.platform, adapter.levels()));
    try {
      const resolved = engine.resolve({ platform: adapter.platform, ...event });
      return adapter.answer(engine.handle(resolved), resolved, input);
    } finally {
      engine.store.close();
    }
  });
}

/** True when the action only corrects the file that causes the error. Without this, nobody but the user could. */
function corrects(adapter, input, error) {
  try {
    if (!error.file) return false;
    const { canonical } = require("./detect");
    const event = adapter.translate(input);
    return event.event === "before" && event.type === "write" && event.paths.length > 0
      && event.paths.every((item) => item && canonical(require("node:path").resolve(event.cwd || ".", item)) === canonical(error.file));
  } catch {
    return false;
  }
}

/** An error of ours must never let an exclusive action through, nor stop one that touches nothing shared. */
function onError(adapter, input, error) {
  const help = error.file ? `Mil-AI lets you edit ${error.file} with your file tool, if the user agrees.` : "If this continues, the user can disable the mil-ai plugin.";
  const message = `[Mil-AI] The check failed: ${error.message}\n${help}`;
  if (!input || (adapter.gate(input) && !corrects(adapter, input, error))) {
    return adapter.answer({ block: true, reason: `${message}\nThe action was not run, because it may need a shared resource.` }, { event: "before" }, input || {});
  }
  return adapter.warn(message);
}

function serve(adapter) {
  let input = null;
  let output;
  try {
    input = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    output = run(adapter, input);
  } catch (error) {
    output = onError(adapter, input, error);
  }
  if (output) process.stdout.write(JSON.stringify(output));
}

module.exports = { serve };
