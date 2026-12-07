import { test } from "node:test";
import assert from "node:assert/strict";
import { load as loadConfig, buildContext, newSession } from "../src/engine/engine.ts";
import type { ChatMessage, UserInput } from "../src/engine/engine.ts";
import { loadFreePrompt, renderFreePrompt, splitLines, parseReply, checkReply, runFreeTurn } from "../src/engine/freeflow.ts";

// The tests run against a fixed prompt and timings, so changing config.yaml to try another prompt never breaks them.
const load = () => {
  const L = loadConfig();
  L.cfg.free_flow = { ...L.cfg.free_flow, prompt_file: "prompt_sitara_v2.md", close_at_seconds_left: 60, quiet_close_at_seconds_left: 25, astro_data_after_seconds: 20, free_seconds: 120 };
  return L;
};

const user: UserInput = {
  token: "t_demo_free_01", user_id: "1", name: "Rohan", gender: "male", dob: "2002-11-05", tob: null, pob: "Guntur",
  language: "Hinglish", moon_sign: "Tula", mahadasha: "Shani", antardasha: "Ketu",
};

test("free prompt: every placeholder is filled and the JSON example survives", () => {
  const out = renderFreePrompt(loadFreePrompt(load()).template, user, new Date("2026-12-04T10:00:00Z"));
  assert.match(out, /User: DOB 2002-11-05, TOB not known, place Guntur, gender male\. Today: 4 December 2026\./);
  assert.match(out, /One minute left in the chat: False\n<astro_data>\nDATA_UNAVAILABLE\n<\/astro_data>/);
  assert.match(out, /\{"message": "<your reply>"\}/);
  assert.doesNotMatch(out, /\{(date_of_birth|time_of_birth|place_of_birth|gender|current_date|time_running_out|parsed)\}/);
});

test("free prompt: astro data arrives partway through the chat", async () => {
  const L = load();
  const ctx = buildContext(L.cfg, user);
  const seen: string[] = [];
  for (const left of [115, 70])
    await runFreeTurn(L, ctx, newSession(ctx), "ji", left, async ({ system }) => { seen.push(system); return '{"message":"ji"}'; }, [], loadFreePrompt(L));
  assert.match(seen[0], /<astro_data>\nDATA_UNAVAILABLE/);
  assert.match(seen[1], /<astro_data>\nChandra rashi: Tula\nMahadasha \/ antardasha: Shani \/ Ketu/);
});

test("free prompt: reply parsing and rule flags", () => {
  assert.deepEqual(parseReply('```json\n{"message": "ji"}\n```'), { message: "ji", json: true });
  assert.deepEqual(parseReply("ji"), { message: "ji", json: false });
  assert.equal(parseReply('{"message": "cut off'), null);
  assert.deepEqual(checkReply("Shani ka asar 2027 tak pakka hai", []), ["chart_term", "year_or_month", "guarantee"]);
});

test("free prompt: the whole conversation reaches the model, and replies are not filtered", async () => {
  const L = load();
  const ctx = buildContext(L.cfg, user);
  const history: ChatMessage[] = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "ai" : "user", text: `m${i}` }));
  let sent = 0;
  const { bubbles, log } = await runFreeTurn(L, ctx, newSession(ctx), "batao", 60,
    async ({ messages }) => { sent = messages.length; return '{"message":"Ek baat dikh rahi hai, recharge kijiye ji"}'; },
    history, loadFreePrompt(L));
  assert.equal(sent, 14); // details first, then the 12 earlier messages and the new one
  assert.deepEqual(bubbles, ["Ek baat dikh rahi hai, recharge kijiye ji"]);
  assert.ok(log.flags.includes("asks_recharge") && log.flags.includes("ai_message_7"));
});

test("free prompt: distress gets the helpline without calling the model", async () => {
  const L = load();
  const ctx = buildContext(L.cfg, user);
  const st = newSession(ctx);
  const { bubbles } = await runFreeTurn(L, ctx, st, "mujhe suicide karna hai", 60,
    async () => { throw new Error("must not be called"); }, [], loadFreePrompt(L));
  assert.ok(st.crisis && bubbles.join(" ").includes("14416"));
});

test("free prompt: the opening sends only the user's details, and Sitara replies first", async () => {
  const L = load();
  const ctx = buildContext(L.cfg, user);
  let sent: ChatMessage[] = [];
  const { bubbles } = await runFreeTurn(L, ctx, newSession(ctx), null, 120,
    async ({ messages }) => { sent = messages; return '{"message":"Namaste Rohan ji"}'; }, [], loadFreePrompt(L));
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Rohan · Male · 5 Nov 2002/);
  assert.deepEqual(bubbles, ["Namaste Rohan ji"]);
});

test("free prompt: near the end a quiet user gets the close, and the prompt is told time is running out", async () => {
  const L = load();
  const ctx = buildContext(L.cfg, user);
  const st = newSession(ctx);
  let system = "", last = "";
  const { log } = await runFreeTurn(L, ctx, st, null, 20,
    async (a) => { system = a.system; last = a.messages.at(-1)!.text; return '{"message":"Chat jaari rakhiye"}'; },
    [{ role: "ai", text: "Radhe Radhe Rohan ji" }], loadFreePrompt(L));
  assert.match(system, /One minute left in the chat: True/);
  assert.equal(last, "(…)");
  assert.ok(st.freeCloseSent && log.flags.includes("time_running_out"));
});

test("free prompt: a reply is shown line by line, and goes back to the model as one message", async () => {
  assert.deepEqual(splitLines("Achha, dekh rahi hoon... yog achha hai. Wajah bhi dikh rahi hai."), ["Achha, dekh rahi hoon... yog achha hai.", "Wajah bhi dikh rahi hai."]);
  assert.deepEqual(splitLines("line1\nline2"), ["line1", "line2"]);
  const L = load();
  let sent: ChatMessage[] = [];
  const { bubbles } = await runFreeTurn(L, buildContext(L.cfg, user), newSession(buildContext(L.cfg, user)), "kab?", 60,
    async ({ messages }) => { sent = messages; return '{"message":"Ji. Wo samay dikh raha hai."}'; },
    [{ role: "ai", text: "a." }, { role: "ai", text: "b." }], loadFreePrompt(L));
  assert.deepEqual(bubbles, ["Ji.", "Wo samay dikh raha hai."]);
  assert.equal(sent.length, 3);
});

test("free prompt: {age} is the age in whole years", () => {
  assert.equal(renderFreePrompt("Age: {age}", { ...user, dob: "2010-02-20" }, new Date("2026-12-07T10:00:00Z")), "Age: 16");
  assert.equal(renderFreePrompt("Age: {age}", { ...user, dob: "2010-12-08" }, new Date("2026-12-07T10:00:00Z")), "Age: 15");
  assert.equal(renderFreePrompt("Age: {age}", { ...user, dob: null as unknown as string }, new Date("2026-12-07T10:00:00Z")), "Age: not known");
});
