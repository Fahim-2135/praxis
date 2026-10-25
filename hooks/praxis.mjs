// Praxis 2 — the Claude Code mod.
//
// Praxis 1 ran as settings hooks: a separate Node process per tool call, registered per project,
// so it only ever saw sessions opened inside its own repository and needed days of logging before
// it could say anything. As a mod it runs inside Claude Code in every project, and it starts from
// the transcripts Claude Code already keeps, so the first profile appears seconds after install.
//
// What this module does:
//   - session.start   registers /praxis and starts a background scan of the history
//   - turn.complete   refreshes the profile in the background after each answer
//   - ui.render       draws the profile pane, and one line above the prompt
//   - tool.call       sets irreversible shell commands aside until the person's "ok" (src/held.mjs), and
//                     after a step that triggers one of the person's rules, tells Claude the next
//                     step ("Make it a rule" in the pane; src/rules.mjs)
//   - prompt.submit   the person's own "ok" lets the held commands through
//
// In a background agent's run (CREW_WORKER or BRAIN_WORKER set) the mod stands aside: nobody is
// there to answer the safety hold, so it would block every irreversible command, and those runs
// have their own approvals.
//
// Everything that decides anything lives in the pure modules under src/, which have their own
// tests. This file is the I/O shell: it moves data between Claude Code and those modules.

import { decodeHistory, buildHistory } from "../src/history/history.mjs";
import { parseTranscript } from "../src/history/transcript.mjs";
import { buildProfile } from "../src/profile/profile.mjs";
import { shareCard, bandText, wittyRequest, cleanWitty } from "../src/profile/card.mjs";
import { inspectCommand } from "../src/safety.mjs";
import { normalize } from "../src/normalize.mjs";
import { ruleBehaviour, ruleFrom, ruleNote, rulesAfter } from "../src/rules.mjs";
import { approveAll, approvedNote, heldBand, heldDeny, hold, isGoAhead, take, waiting } from "../src/held.mjs";

const PANE = "praxis";

/** Minimum time between background refreshes, so a burst of short turns triggers one scan. */
const REFRESH_INTERVAL_MS = 30_000;

/** Largest transcript the in-process fallback can read: the mods API's per-file limit. */
const FS_READ_LIMIT = 4 * 1024 * 1024;

/** @type {"idle" | "scanning" | "ready" | "failed"} */
let scanState = "idle";
let scanNote = "";
/** @type {import("../src/profile/profile.mjs").Profile | null} */
let profile = null;
let lastScanAt = 0;
let witty = null;
let wittyPending = false;
// hold: "later" sets irreversible commands aside until the person's "ok" (default); "now" asks mid-task, as Praxis 2.0
// did. Fahim, 2026-10-25: the mid-task question froze bypass-mode work for hours while nobody was at the screen.
let settings = { quiet: false, hold: "later" };
/** Irreversible commands set aside this session and earlier (src/held.mjs). */
let held = [];
/** Habits the person turned into rules (src/rules.mjs). */
let rules = [];
/** A background agent's run: the mod does nothing. */
let worker = false;

export function register(on) {
  on("session.start", async ($, e, next) => {
    worker = Boolean((await $.env.get("CREW_WORKER")) || (await $.env.get("BRAIN_WORKER")));
    if (worker) return next(e);
    const saved = await $.store.get("settings");
    if (saved && typeof saved === "object") settings = { ...settings, ...saved };
    const savedRules = await $.store.get("rules");
    if (Array.isArray(savedRules)) rules = savedRules;
    const savedHeld = await $.store.get("held");
    if (Array.isArray(savedHeld)) held = savedHeld;
    const cached = await $.store.get("witty");
    if (cached && typeof cached.text === "string") witty = cached;

    // The scan runs on a timer so the session starts at once instead of waiting for it.
    $.clock.after(0, () => refresh($));

    try {
      await $.command.register({
        name: "praxis",
        description: "See what your Claude Code history says about how you work",
        argumentHint: "[share | rescan | quiet | loud | held | ask now | ask later]",
        immediate: true,
      });
    } catch (err) {
      $.ui.log(`could not add /praxis: ${err?.message ?? err}`, { to: "debug" });
    }
    return next(e);
  });

  on("turn.complete", async ($, e, next) => {
    if (worker) return next(e);
    const now = await $.clock.now();
    if (scanState !== "scanning" && now - lastScanAt > REFRESH_INTERVAL_MS) {
      $.clock.after(0, () => refresh($));
    }
    return next(e);
  });

  on("command.run", { command: "praxis" }, async ($, e) => {
    const arg = String(e.args ?? "")
      .trim()
      .toLowerCase();

    if (arg === "share") {
      if (!profile) return { text: "Praxis is still reading your history. Try again in a moment." };
      const card = shareCard(profile, { witty: witty?.text });
      const copied = await $.ui.copy({ text: card });
      return copied.isCopied
        ? { text: "Copied your Praxis card. Paste it wherever you post." }
        : { text: card };
    }
    if (arg === "rescan") {
      witty = null;
      await $.store.delete("witty");
      $.clock.after(0, () => refresh($));
      return { text: "Rescanning your history." };
    }
    if (arg === "quiet" || arg === "loud") {
      settings = { ...settings, quiet: arg === "quiet" };
      await $.store.set("settings", settings);
      $.ui.invalidate("ui.render");
      return {
        text:
          arg === "quiet"
            ? "Praxis line hidden. /praxis loud brings it back."
            : "Praxis line shown.",
      };
    }

    if (arg === "held") {
      const list = waiting(held, await $.clock.now());
      return {
        text: list.length
          ? `Set aside, waiting for your "ok":\n${list.map((h) => `- ${h.command} (${h.reason})`).join("\n")}`
          : "Nothing is set aside.",
      };
    }
    if (arg === "ask now" || arg === "ask later") {
      settings = { ...settings, hold: arg === "ask now" ? "now" : "later" };
      await $.store.set("settings", settings);
      return {
        text:
          settings.hold === "now"
            ? "Praxis asks about a risky command the moment it comes up."
            : 'Praxis sets risky commands aside and asks once at the end: reply "ok" to run them.',
      };
    }

    await $.ui.open({ id: PANE, title: "Praxis", focus: true, closeOnEscape: true });
    if (profile && !witty && !wittyPending) $.clock.after(0, () => fetchWitty($));
    return {};
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== PANE) return next(e);
    const ui = $.ui.resolve(e);
    const copyCard = async (press) => {
      if (!profile) return;
      const card = shareCard(profile, { witty: witty?.text });
      const result = await $.ui.copy({ text: card, surface: press?.surface });
      $.ui.toast(
        result.isCopied ? "Copied. Paste it wherever you post." : `Copy failed: ${result.reason}`,
      );
    };
    const rescan = () => {
      witty = null;
      $.clock.after(0, () => refresh($));
    };
    const makeRule = async (habit) => {
      if (
        rules.some((r) => r.preceding_event === habit.preceding_event && r.action === habit.action)
      )
        return;
      const rule = ruleFrom(habit, await $.clock.now());
      rules = [...rules, rule];
      await $.store.set("rules", rules);
      $.ui.toast(`Rule on: ${rule.sentence}. ${ruleBehaviour(rule)}.`, { timeoutMs: 8000 });
      $.ui.invalidate("ui.render");
    };
    const dropRule = async (id) => {
      rules = rules.filter((r) => r.id !== id);
      await $.store.set("rules", rules);
      $.ui.toast("Rule off.");
      $.ui.invalidate("ui.render");
    };
    return drawPane(ui, e.props.bodyColumns, { copyCard, rescan, makeRule, dropRule });
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    const pending = worker ? 0 : waiting(held, await $.clock.now()).length;
    if (pending) {
      const { Text } = $.ui.resolve(e);
      return Text({ color: "yellow", wrap: "truncate-end", children: [heldBand(pending)] });
    }
    if (
      worker ||
      settings.quiet ||
      !profile ||
      profile.totals.toolCalls === 0 ||
      e.props.isWorking
    ) {
      return next(e);
    }
    const { Text } = $.ui.resolve(e);
    return Text({ dimColor: true, wrap: "truncate-end", children: [bandText(profile)] });
  });

  // A rule's trigger step just ran in the main conversation: tell Claude the next step.
  on("tool.call", async ($, e, next) => {
    if (worker || !rules.length || e.agentId) return next(e);
    const answer = await next(e);
    if (answer.deny !== undefined || answer.isError) return answer;
    const { action } = normalize({ tool_name: e.tool, tool_input: e });
    const notes = rulesAfter(rules, action).map(ruleNote);
    if (!notes.length) return answer;
    return { ...answer, context: [...(answer.context ?? []), ...notes] };
  });

  on("tool.call", { tool: ["Bash", "PowerShell"] }, async ($, e, next) => {
    if (worker) return next(e);
    const command = String(e.command ?? "");
    const hit = inspectCommand(command);
    if (!hit) return next(e);

    if (settings.hold !== "now") {
      const now = await $.clock.now();
      const taken = take(held, command, now);
      held = taken.list;
      if (taken.ok) {
        await $.store.set("held", held);
        $.ui.invalidate("ui.render");
        return next(e);                                  // the person said "ok" to this exact command
      }
      held = hold(held, command, hit, now);
      await $.store.set("held", held);
      $.ui.invalidate("ui.render");
      return { deny: heldDeny(hit, waiting(held, now).length) };
    }

    let answer = "Don't run it";
    try {
      answer = await $.ui.ask(`Praxis: ${hit.reason}. Run \`${shorten(e.command, 120)}\`?`, [
        "Run it",
        "Don't run it",
      ]);
    } catch {
      // Dismissed, or a non-interactive run with nobody to ask: the safe answer stands.
    }
    if (answer !== "Run it") {
      return {
        deny: `Praxis held this ${hit.category} command and the user did not approve it (${hit.reason}). Ask the user before trying another way.`,
      };
    }
    return next(e);
  });

  // The person's own "ok" (typed at the prompt or sent from their phone, never a plugin's or Claude's words) lets the
  // held commands through, each once and exactly as written.
  on("prompt.submit", async ($, e, next) => {
    if (worker) return next(e);
    const now = await $.clock.now();
    const list = waiting(held, now);
    if (!list.length || !isGoAhead(e.text, e.origin)) return next(e);
    held = approveAll(held, now);
    await $.store.set("held", held);
    $.ui.invalidate("ui.render");
    return next({ ...e, context: [...(e.context ?? []), approvedNote(list)] });
  });
}

/**
 * Rescan the history and rebuild the profile. Prefers the Node scanner, which reads files of any
 * size incrementally; falls back to reading transcripts through the mods API when Node is not
 * available, skipping files over the per-file read limit.
 */
async function refresh($) {
  if (scanState === "scanning") return;
  scanState = "scanning";
  $.ui.invalidate("ui.render");
  try {
    let history = await scanWithNode($);
    if (!history) history = await scanInProcess($);
    profile = buildProfile(history, {
      now: await $.clock.now(),
      utcOffsetMinutes: -new Date().getTimezoneOffset(),
    });
    scanState = "ready";
    lastScanAt = await $.clock.now();
    await announceFirstReveal($);
  } catch (err) {
    scanState = "failed";
    scanNote = String(err?.message ?? err);
    $.ui.log(`scan failed: ${scanNote}`, { to: "debug" });
  }
  $.ui.invalidate("ui.render");
}

/** Run bin/praxis-history.mjs and read the history it writes; null when Node is unavailable. */
async function scanWithNode($) {
  let run;
  try {
    run = await $.process.run(["node", `${$.plugin.root}/bin/praxis-history.mjs`], {
      timeoutMs: 120_000,
    });
  } catch {
    return null;
  }
  const lastLine = String(run.stdout ?? "")
    .trim()
    .split("\n")
    .pop();
  let result;
  try {
    result = JSON.parse(lastLine);
  } catch {
    return null;
  }
  if (!result?.ok) return null;
  return decodeHistory(JSON.parse(await $.fs.read(result.out)));
}

/** Read transcripts through the mods API; used when the Node scanner cannot run. */
async function scanInProcess($) {
  const configDir = (await $.env.get("CLAUDE_CONFIG_DIR")) || `${await homeDir($)}/.claude`;
  const projectsDir = `${configDir}/projects`;
  const events = [];
  let skipped = 0;
  for (const project of await $.fs.list(projectsDir)) {
    if (project.kind !== "directory") continue;
    for (const file of await $.fs.list(`${projectsDir}/${project.name}`)) {
      if (file.kind !== "file" || !file.name.endsWith(".jsonl")) continue;
      if (file.size > FS_READ_LIMIT) {
        skipped += 1;
        continue;
      }
      const text = await $.fs.read(`${projectsDir}/${project.name}/${file.name}`);
      for (const event of parseTranscript(text)) events.push(event);
    }
  }
  scanNote = skipped
    ? `${skipped} very long sessions were skipped (install Node.js to include them).`
    : "";
  return buildHistory(events);
}

/** The user's home directory, from the variables each platform sets. */
async function homeDir($) {
  return (await $.env.get("HOME")) || (await $.env.get("USERPROFILE")) || ".";
}

/** The first time a profile exists, say so: this toast is the "it already knows me" moment. */
async function announceFirstReveal($) {
  if (!profile || profile.totals.sessions === 0) return;
  if (await $.store.get("revealed")) return;
  await $.store.set("revealed", true);
  $.ui.toast(
    `Praxis read ${profile.totals.sessions} of your sessions. Type /praxis to see what they say about you.`,
    { timeoutMs: 12_000 },
  );
}

/** Ask a small model for a one-line caption, once per archetype; the card works without it. */
async function fetchWitty($) {
  if (!profile || wittyPending) return;
  wittyPending = true;
  try {
    const request = wittyRequest(profile);
    const reply = await $.model.complete({
      model: "haiku",
      system: request.system,
      prompt: request.prompt,
      maxTokens: 80,
      timeoutMs: 20_000,
    });
    const text = reply.isAnswered ? cleanWitty(reply.text) : null;
    if (text) {
      witty = { archetype: profile.archetype.name, text };
      await $.store.set("witty", witty);
      $.ui.invalidate("ui.render");
    }
  } catch (err) {
    $.ui.log(`caption skipped: ${err?.message ?? err}`, { to: "debug" });
  } finally {
    wittyPending = false;
  }
}

/** Trim a command for display inside a one-line question. */
function shorten(text, max) {
  const flat = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const pct = (x) => `${Math.round((x ?? 0) * 100)}%`;
const num = (n) => Number(n ?? 0).toLocaleString("en-US");

/**
 * Draw the profile pane: the archetype, the numbers behind it, signature moves, rule-ready and
 * almost habits, fun facts, and the share and rescan buttons.
 * @param {Record<string, Function>} ui   Elements from $.ui.resolve.
 * @param {number} width                 The pane's body width in columns.
 * @param {{ copyCard: Function, rescan: Function, makeRule: Function, dropRule: Function }} actions
 */
function drawPane(ui, width, actions) {
  const { Box, Text, Button } = ui;
  const line = (text, props = {}) => Text({ wrap: "wrap", ...props, children: [text] });
  const gap = () => Text({ children: [" "] });
  const heading = (text) => Text({ bold: true, children: [text] });
  const rule = () =>
    Text({ dimColor: true, children: ["─".repeat(Math.max(10, Math.min(width ?? 60, 72)))] });

  if (!profile) {
    const message =
      scanState === "failed"
        ? `Praxis could not read your history: ${scanNote}`
        : "Reading your Claude Code history…";
    return Box({ flexDirection: "column", children: [line(message)] });
  }

  const { totals, rhythm, projects, topActions, archetype, moves, ruleReady, almost, facts } =
    profile;
  if (totals.toolCalls === 0) {
    return Box({
      flexDirection: "column",
      children: [
        line("No Claude Code history yet. Work with Claude for a while, then run /praxis again."),
      ],
    });
  }

  const children = [
    Text({ dimColor: true, children: ["PRAXIS · what your Claude Code history says about you"] }),
    gap(),
    Text({ bold: true, color: "cyan", children: [archetype.name.toUpperCase()] }),
    line(archetype.tagline),
  ];
  if (witty?.text) children.push(line(`“${witty.text}”`, { italic: true }));
  children.push(
    gap(),
    line(
      `${num(totals.sessions)} sessions · ${num(totals.toolCalls)} actions · ${num(totals.activeDays)} active days · ${totals.longestStreak}-day best streak`,
    ),
    line(`Busiest: ${rhythm.busiestWeekday} around ${rhythm.busiestHour}`),
  );
  if (projects.length) {
    children.push(
      line(`Projects: ${projects.map((p) => `${p.name} ${pct(p.share)}`).join(" · ")}`),
    );
  }
  if (topActions.length) {
    children.push(
      line(`Claude mostly: ${topActions.map((a) => `${a.phrase} ${pct(a.share)}`).join(" · ")}`),
    );
  }

  // Buttons sit near the top: an autofocused button below the fold scrolls the pane to the bottom
  // on open, hiding the archetype.
  children.push(
    gap(),
    Box({
      flexDirection: "row",
      columnGap: 3,
      children: [
        Button({
          key: "copy",
          label: "Copy share card",
          hotkey: "c",
          plain: true,
          autoFocus: true,
          onPress: actions.copyCard,
        }),
        Button({
          key: "rescan",
          label: "Rescan",
          hotkey: "r",
          plain: true,
          onPress: actions.rescan,
        }),
        Text({ dimColor: true, children: ["Esc close"] }),
      ],
    }),
  );

  const section = (title, items) => {
    if (!items.length) return;
    children.push(gap(), rule(), heading(title));
    for (const item of items) {
      children.push(
        Box({
          flexDirection: "row",
          columnGap: 2,
          children: [
            Text({ children: [`  ${item.sentence}`] }),
            Text({ dimColor: true, children: [item.detail] }),
          ],
        }),
      );
    }
  };
  section("SIGNATURE MOVES", moves);

  // Rule-ready habits: each one can become a standing rule with one press.
  const isRule = (h) =>
    rules.some((r) => r.preceding_event === h.preceding_event && r.action === h.action);
  const offer = ruleReady.filter((h) => !isRule(h));
  if (offer.length) {
    children.push(
      gap(),
      rule(),
      heading("RULE-READY HABITS  (strong enough to become a standing rule)"),
    );
    offer.forEach((h, i) => {
      children.push(
        Box({
          flexDirection: "row",
          columnGap: 2,
          children: [
            Text({ children: [`  ${h.sentence}`] }),
            Text({ dimColor: true, children: [h.detail] }),
            Button({
              key: `make-rule-${i}`,
              label: "Make it a rule",
              hotkey: i < 9 ? String(i + 1) : undefined,
              plain: true,
              onPress: () => actions.makeRule(h),
            }),
          ],
        }),
      );
    });
  }
  if (rules.length) {
    children.push(gap(), rule(), heading("YOUR RULES  (Praxis does these for you)"));
    rules.forEach((r, i) => {
      children.push(
        Box({
          flexDirection: "row",
          columnGap: 2,
          children: [
            Text({ color: "green", children: [`  ✓ ${r.sentence}`] }),
            Text({ dimColor: true, children: [ruleBehaviour(r)] }),
            Button({
              key: `drop-rule-${i}`,
              label: "Turn off",
              dimColor: true,
              plain: true,
              onPress: () => actions.dropRule(r.id),
            }),
          ],
        }),
      );
    });
  }
  section("ALMOST HABITS  (what each one still needs)", almost);

  if (facts.length) {
    children.push(gap(), rule(), heading("FUN FACTS"));
    for (const fact of facts) children.push(line(`  · ${fact}`));
  }
  if (scanNote) children.push(gap(), Text({ dimColor: true, children: [scanNote] }));

  return Box({ flexDirection: "column", children });
}
