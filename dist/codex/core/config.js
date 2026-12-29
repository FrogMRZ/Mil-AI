// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const { readJson } = require("./store");

const DEFAULTS = {
  ranks: [
    { name: "General", max: 5 },
    { name: "Colonel", max: 4 },
    { name: "Captain", max: 3 },
    { name: "Soldier", max: 0 },
  ],
  linkedSessions: 5,
  ticketMinutes: 5,
  graceSeconds: 60,
  overrunMinutes: 10,
  waitSeconds: 90,
  keepDays: 30,
  resources: {},
};

function positive(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Defaults merged with the optional config.json. A bad value falls back to its default. */
function load() {
  let user = {};
  let problem = null;
  try {
    user = readJson("config.json", {});
  } catch (error) {
    // Names, limits and times are not worth stopping the work: the defaults do.
    if (!error.file) throw error;
    problem = `${error.message} Until then, the default settings apply.`;
  }
  const ranks = DEFAULTS.ranks.map((rank, level) => {
    const own = (Array.isArray(user.ranks) && user.ranks[level]) || {};
    return {
      name: typeof own.name === "string" && own.name.trim() ? own.name.trim() : rank.name,
      // The lowest rank never creates agents: this is a rule, not a preference.
      max: level === 3 ? 0 : Number.isInteger(own.max) && own.max > 0 ? own.max : rank.max,
    };
  });
  const config = { ranks, resources: user.resources || {}, problem, keepDays: user.keepDays === 0 ? 0 : positive(user.keepDays, DEFAULTS.keepDays) };
  for (const name of ["linkedSessions", "ticketMinutes", "graceSeconds", "overrunMinutes", "waitSeconds"]) {
    config[name] = positive(user[name], DEFAULTS[name]);
  }
  /** Subagent layers: what the platform reports, unless the user knows better. */
  config.levels = (platform, detected) => {
    const own = ((user.platforms || {})[platform] || {}).levels;
    return Number.isInteger(own) && own >= 0 ? own : detected;
  };
  config.duration = (resource) =>
    positive((config.resources[resource] || {}).minutes, config.ticketMinutes) * 60000;
  return config;
}

/** Rank levels usable when the platform allows this many layers of subagents. */
function ranksInUse(levels) {
  if (levels >= 3) return [0, 1, 2, 3];
  if (levels === 2) return [0, 2, 3];
  if (levels === 1) return [0, 3];
  return [0];
}

module.exports = { DEFAULTS, load, ranksInUse };
