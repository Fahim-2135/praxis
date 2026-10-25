// Held commands: the safety hold that doesn't stop the work.
//
// Asking mid-task ("Run it / Don't run it") stalls the whole session until the person comes back, and often they are
// away, letting Claude work in bypass mode. So by default an irreversible command is set aside instead: Claude is told
// to finish everything else, list the held commands at the end, and run them once the person replies "ok". The reply
// has to be the person's own (their Enter at the prompt or their phone), so Claude can never approve for them.
//
// Pure: no I/O. hooks/praxis.mjs stores the list and wires the events.

/** A held command waits this long for the go-ahead, then is dropped (the task it belonged to is long over). */
export const HOLD_TTL_MS = 12 * 60 * 60 * 1000;

/** The whole reply is a go-ahead: "ok", "okay run them", "yes", "go ahead", "approve", "do it". */
const OK = /^\s*(ok(ay)?|yes|yep|yeah|sure|go( ahead)?|approve[ds]?|do it|run (it|them|them all|all))\b[\s\w,.!]{0,24}$/i;

/** Where a prompt must come from to count: the person at the terminal or on their phone, never a plugin or a peer. */
const PERSON = new Set(["composer", "bridge"]);

/**
 * @typedef {{ command: string, reason: string, category: string, at: number, approved: boolean }} Held
 */

/** Drops entries older than the TTL. */
export function fresh(list, now) {
  return (list ?? []).filter((h) => now - h.at < HOLD_TTL_MS);
}

/** Adds a command to the list (once; a repeat keeps its place and its approval). */
export function hold(list, command, hit, now) {
  const kept = fresh(list, now);
  if (kept.some((h) => h.command === command)) return kept;
  return [...kept, { command, reason: hit.reason, category: hit.category, at: now, approved: false }];
}

/**
 * Takes an approved command off the list so it can run once.
 * @returns {{ list: Held[], ok: boolean }}
 */
export function take(list, command, now) {
  const kept = fresh(list, now);
  const i = kept.findIndex((h) => h.command === command && h.approved);
  if (i === -1) return { list: kept, ok: false };
  return { list: kept.filter((_, k) => k !== i), ok: true };
}

/** Commands still waiting for the go-ahead. */
export function waiting(list, now) {
  return fresh(list, now).filter((h) => !h.approved);
}

/** Whether this prompt is the person's own go-ahead. */
export function isGoAhead(text, origin) {
  return PERSON.has(origin?.kind) && OK.test(String(text ?? ""));
}

/** Marks every waiting command approved. */
export function approveAll(list, now) {
  return fresh(list, now).map((h) => ({ ...h, approved: true }));
}

/** What Claude is told when a command is set aside. */
export function heldDeny(hit, count) {
  return (
    `Praxis set this ${hit.category} command aside instead of stopping to ask (${hit.reason}); the user may be away. ` +
    `Don't run it another way (no other tool, script or wording). Carry on with every other part of the task. ` +
    `When everything else is done, end your final message with the held commands (${count} so far), one per line ` +
    `with its reason, and ask the user to reply "ok". When they do, run each one again exactly as written: Praxis ` +
    `lets those exact commands through.`
  );
}

/** What Claude is told beside the person's "ok". */
export function approvedNote(list) {
  const lines = list.map((h, i) => `${i + 1}. ${h.command}`).join("\n");
  return `Praxis: the user approved the ${list.length} held command(s). Run each now, exactly as written:\n${lines}`;
}

/** The line above the prompt while commands wait. */
export function heldBand(count) {
  return `Praxis: ${count} risky command${count === 1 ? "" : "s"} set aside · reply "ok" to run ${count === 1 ? "it" : "them"}`;
}
