// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

// What one agent writes is read by others. It must never look like a notice of Mil-AI, nor give orders to a terminal.

/** Text without the invisible characters that move the cursor, change colours or reverse the reading order. */
function clean(text) {
  return String(text ?? "").replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, "\n").replace(/[\0-\x08\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

/** The mark of Mil-AI's own notices belongs only to them. */
const unsigned = (text) => clean(text).replace(/\[\s*mil-ai\s*\]/gi, "(mil-ai)");

const oneLine = (text) => unsigned(text).replace(/\s+/g, " ").trim();

/** Several lines of an agent's text, each marked as its own. */
const quote = (text) => unsigned(text).split("\n").map((line) => `> ${line}`).join("\n");

/** Why a name given to a resource or a tool is not acceptable, or null. It is shown to other agents, inside commands too. */
function badName(name) {
  if (name !== oneLine(name) || name.length > 300) return "A name must be one short line of plain text.";
  return !name.startsWith("file:") && /["$`]/.test(name) ? "A name cannot contain quotes, dollar signs or backticks." : null;
}

module.exports = { badName, clean, oneLine, quote, unsigned };
