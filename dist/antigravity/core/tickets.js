// Mil-AI. Copyright Lorenzo Massaia. Licensed under PolyForm Noncommercial 1.0.0; commercial use requires a license.
"use strict";

const { clock } = require("./store");

/** Agents wondered whether they still held a resource, and reported it as a problem. */
const ending = (kind) => (kind === "auto" ? " The ticket is for one action only and is released automatically when that action ends." : "");

/**
 * One queue per resource. Ticket states:
 *   waiting  in the queue
 *   offered  first in line, must use the turn within the grace period
 *   held     has the turn
 *   asking   the time is over, "Do you still need it?" is pending
 * Kinds: "auto" lasts for one action and is released when it ends; "kept" lasts until released or expired.
 */
function create(store, config) {
  const grace = config.graceSeconds * 1000;
  const overrun = config.overrunMinutes * 60000;

  function end(ticket, event, detail) {
    store.run("DELETE FROM operations WHERE ticket = ?", ticket.id);
    store.run("DELETE FROM tickets WHERE id = ?", ticket.id);
    store.log(event, ticket.owner, ticket.resource, detail);
  }

  /** Ends a ticket against its owner's will. The owner must learn it, or would go on as if it still had the turn. */
  function revoke(ticket, event, detail) {
    end(ticket, event, detail);
    store.run("INSERT INTO messages (sender, recipient, body, at) VALUES ('Mil-AI', ?, ?, ?)", ticket.owner,
      `You no longer have the ticket for "${ticket.resource}": ${detail}. Do not use it without a new ticket.`, clock.now());
  }

  /** Brings a queue up to date and returns the ticket that has the turn, if any. */
  function sweep(resource) {
    const now = clock.now();
    for (;;) {
      const turn = store.get("SELECT * FROM tickets WHERE resource = ? AND state <> 'waiting'", resource);
      if (!turn) {
        const next = store.get("SELECT * FROM tickets WHERE resource = ? AND state = 'waiting' ORDER BY id LIMIT 1", resource);
        if (!next) return null;
        store.run("UPDATE tickets SET state = 'offered', since = ?, expires = ? WHERE id = ?", now, now + grace, next.id);
        store.log("ticket-offered", next.owner, resource);
        continue;
      }
      if (now <= turn.expires) return turn;
      if (turn.state === "offered") {
        revoke(turn, "ticket-lapsed", "the turn was not used in time");
      } else if (turn.state === "asking") {
        revoke(turn, "ticket-expired", "its time was over and there was no answer");
      } else if (store.get("SELECT 1 FROM operations WHERE ticket = ? LIMIT 1", turn.id)) {
        // Something is still running: passing the turn now would cause the collision tickets exist to avoid.
        if (now <= turn.expires + overrun) return turn;
        store.run("INSERT OR REPLACE INTO uncertain (resource, note) VALUES (?, ?)", resource,
          `an operation of ${turn.owner} never reported its end`);
        revoke(turn, "ticket-overrun", "operation still running at the maximum limit");
      } else {
        store.run("UPDATE tickets SET state = 'asking', since = ?, expires = ? WHERE id = ?", now, now + grace, turn.id);
        store.log("ticket-asked", turn.owner, resource);
      }
    }
  }

  function position(ticket) {
    return store.get("SELECT COUNT(*) AS n FROM tickets WHERE resource = ? AND state = 'waiting' AND id <= ?",
      ticket.resource, ticket.id).n;
  }

  function grant(owner, resource, kind, callId) {
    const now = clock.now();
    let ticket = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
    if (!ticket) {
      store.run("INSERT INTO tickets (resource, owner, kind, state, since, expires) VALUES (?, ?, ?, 'held', ?, ?)",
        resource, owner, kind, now, now + config.duration(resource));
      ticket = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      store.log("ticket-taken", owner, resource, kind);
    } else if (ticket.state === "offered") {
      store.run("UPDATE tickets SET state = 'held', since = ?, expires = ? WHERE id = ?", now, now + config.duration(resource), ticket.id);
      store.log("ticket-taken", owner, resource, ticket.kind);
    }
    if (kind === "kept") store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", ticket.id);
    if (callId) store.run("INSERT OR IGNORE INTO operations (call_id, ticket, started) VALUES (?, ?, ?)", callId, ticket.id, now);
  }

  /**
   * Asks for the turn on every resource at once: all of them or none.
   * Result: { granted, notes } or { granted: false, resource, why: "asking" | "queued" | "not-queued", ... }.
   */
  function request(owner, resources, { kind = "auto", callId = null } = {}) {
    return store.tx(() => {
      const wanted = [...new Set(resources)].sort();
      let blocked = null;
      for (const resource of wanted) {
        const turn = sweep(resource);
        if (!turn) continue;
        if (turn.owner === owner && turn.state === "asking") return { granted: false, resource, why: "asking" };
        // The same agent cannot start new work once its time is over.
        if (turn.owner === owner && clock.now() > turn.expires) return { granted: false, resource, why: "over" };
        if (turn.owner !== owner && !blocked) blocked = { resource, turn };
      }
      if (!blocked) {
        const notes = [];
        for (const resource of wanted) {
          grant(owner, resource, kind, callId);
          const doubt = store.get("SELECT note FROM uncertain WHERE resource = ?", resource);
          if (doubt) {
            notes.push(`Check the state of ${resource} before relying on it: ${doubt.note}.`);
            store.run("DELETE FROM uncertain WHERE resource = ?", resource);
          }
        }
        return { granted: true, notes };
      }
      const { resource, turn } = blocked;
      let mine = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      if (!mine) {
        // Waiting for one resource while occupying another is how deadlocks start.
        const other = store.get("SELECT * FROM tickets WHERE owner = ? LIMIT 1", owner);
        if (other) return { granted: false, resource, why: "not-queued", turn, other };
        store.run("INSERT INTO tickets (resource, owner, kind, state, since) VALUES (?, ?, ?, 'waiting', ?)",
          resource, owner, kind, clock.now());
        mine = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
        store.log("ticket-queued", owner, resource);
      } else if (kind === "kept") {
        store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", mine.id);
      }
      return { granted: false, resource, why: "queued", turn, position: position(mine), kind: mine.kind };
    });
  }

  function take(owner, resource) {
    return store.tx(() => {
      const other = store.get("SELECT * FROM tickets WHERE owner = ? AND resource <> ? LIMIT 1", owner, resource);
      if (other) return { granted: false, resource, why: "one-ticket", other };
      return request(owner, [resource], { kind: "kept" });
    });
  }

  /** An action ended. In the background it is only launched, so the ticket stays until it is released. */
  function finish(owner, callId, background) {
    return store.tx(() => {
      const kept = [];
      const tickets = store.all("SELECT t.* FROM tickets t JOIN operations o ON o.ticket = t.id WHERE o.call_id = ? AND t.owner = ?", callId, owner);
      for (const ticket of tickets) {
        store.run("DELETE FROM operations WHERE call_id = ? AND ticket = ?", callId, ticket.id);
        if (ticket.kind !== "auto") continue;
        if (background) {
          store.run("UPDATE tickets SET kind = 'kept' WHERE id = ?", ticket.id);
          kept.push(ticket.resource);
        } else if (!store.get("SELECT 1 FROM operations WHERE ticket = ? LIMIT 1", ticket.id)) {
          end(ticket, "ticket-released", "action finished");
          sweep(ticket.resource);
        }
      }
      return kept;
    });
  }

  /** Forgets operations whose end was never reported, for example after an interruption. */
  function forgetOperations(owner) {
    store.tx(() => {
      for (const ticket of store.all("SELECT DISTINCT t.* FROM tickets t JOIN operations o ON o.ticket = t.id WHERE t.owner = ?", owner)) {
        store.run("DELETE FROM operations WHERE ticket = ?", ticket.id);
        if (ticket.kind === "auto") {
          end(ticket, "ticket-released", "action interrupted");
          sweep(ticket.resource);
        }
      }
    });
  }

  function release(owner, resource) {
    return store.tx(() => {
      const ticket = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      if (!ticket) return false;
      end(ticket, ticket.state === "waiting" ? "ticket-left" : "ticket-released");
      sweep(resource);
      return true;
    });
  }

  function releaseAll(owner, why) {
    store.tx(() => {
      for (const ticket of store.all("SELECT * FROM tickets WHERE owner = ?", owner)) {
        end(ticket, "ticket-released", why);
        sweep(ticket.resource);
      }
    });
  }

  /** "Yes, I still need it": back of the queue. Alone in the queue, the turn comes straight back. */
  function renew(owner, resource) {
    return store.tx(() => {
      sweep(resource);
      const ticket = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      if (!ticket) return { found: false };
      if (ticket.state === "waiting" || ticket.state === "offered") return { found: true, state: ticket.state, position: position(ticket) };
      if (store.get("SELECT 1 FROM operations WHERE ticket = ? LIMIT 1", ticket.id)) return { found: true, state: "running" };
      end(ticket, "ticket-renewed");
      store.run("INSERT INTO tickets (resource, owner, kind, state, since) VALUES (?, ?, 'kept', 'waiting', ?)", resource, owner, clock.now());
      const turn = sweep(resource);
      if (turn.owner === owner) {
        grant(owner, resource, "kept");
        return { found: true, state: "held" };
      }
      const mine = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      return { found: true, state: "waiting", position: position(mine) };
    });
  }

  function look(owner, resource) {
    return store.tx(() => {
      sweep(resource);
      const ticket = store.get("SELECT * FROM tickets WHERE resource = ? AND owner = ?", resource, owner);
      return ticket ? { ...ticket, position: position(ticket) } : null;
    });
  }

  /** Tickets of this agent that need its attention: a pending question or a turn that has come. */
  function pending(owner) {
    const mine = store.all("SELECT resource FROM tickets WHERE owner = ?", owner);
    if (!mine.length) return [];
    return store.tx(() => {
      for (const { resource } of mine) sweep(resource);
      return store.all("SELECT * FROM tickets WHERE owner = ? AND state IN ('asking', 'offered')", owner);
    });
  }

  function status() {
    return store.tx(() => {
      for (const { resource } of store.all("SELECT DISTINCT resource FROM tickets")) sweep(resource);
      return store.all("SELECT * FROM tickets ORDER BY resource, state = 'waiting', id");
    });
  }

  return { finish, forgetOperations, look, pending, release, releaseAll, renew, request, status, take };
}

module.exports = { create, ending };
