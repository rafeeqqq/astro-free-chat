// The "free prompt" test flow: one whole prompt (free_flow.prompt_file) drives the conversation, instead of the
// staged flow in engine.ts. No scripted opening, kundli card, stage instructions or silence nudges.
//
// Rule breaks in a reply are only FLAGGED (visible in /admin and scripts/free-test.ts), never dropped or rewritten,
// so what you test is exactly what the prompt produces. The one thing kept from the main flow is the crisis check:
// distress words get the fixed helpline reply and close the chat, without calling the model.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { say, MAX_USER_CHARS, QUIET_MARKER } from "./engine.ts";
import type { ChatMessage, Context, LLMFn, Loaded, SessionState, TurnLog, UserInput } from "./engine.ts";

const ATTEMPTS = 2;

/** On when CHAT_FLOW=free, or free_flow.enabled in config.yaml. CHAT_FLOW=staged forces the main flow. */
export function isFreeFlow(L: Loaded): boolean {
  const env = process.env.CHAT_FLOW?.trim().toLowerCase();
  if (env === "free") return true;
  if (env === "staged") return false;
  return L.cfg.free_flow?.enabled === true;
}

export function loadFreePrompt(L: Loaded, configDir = join(process.cwd(), "config")): { template: string; version: string } {
  const template = readFileSync(join(configDir, L.cfg.free_flow?.prompt_file ?? "prompt_jyothi.md"), "utf8").trim();
  // Every edit to the prompt gets its own version, so test chats stay traceable.
  return { template, version: `free_test_${createHash("sha256").update(template).digest("hex").slice(0, 8)}` };
}

/** Seconds left from which the prompt's {time_running_out} is True. */
export const closeAt = (L: Loaded) => L.cfg.free_flow?.close_at_seconds_left ?? 60;
/** Seconds left at which a user who has gone quiet is sent the close anyway (never earlier than closeAt). */
export const quietCloseAt = (L: Loaded) => Math.min(L.cfg.free_flow?.quiet_close_at_seconds_left ?? 25, closeAt(L));

export const NO_ASTRO_DATA = "DATA_UNAVAILABLE";

/** The prompt's {parsed}: this app's own chart facts. Anything uncertain (no birth time) is left out. */
export function astroData(user: UserInput): string {
  const lines = [
    user.moon_certain !== false && user.moon_sign && `Chandra rashi: ${user.moon_sign}`,
    user.tob?.trim() && user.lagna && `Lagna: ${user.lagna}`,
    user.dasha_certain !== false && user.mahadasha && `Mahadasha / antardasha: ${user.mahadasha} / ${user.antardasha}`,
    user.planets && `Planets: ${typeof user.planets === "string" ? user.planets : Object.entries(user.planets).map(([k, v]) => `${k} ${v}`).join(", ")}`,
  ];
  return lines.filter(Boolean).join("\n") || NO_ASTRO_DATA;
}

/** Whole years old on `now` (IST), or "not known" when the date of birth can't be read. */
export function ageFrom(dob: string | null | undefined, now: Date): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(dob ?? "");
  if (!m) return "not known";
  const today = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
  let age = today.getFullYear() - +m[1];
  if (today.getMonth() + 1 < +m[2] || (today.getMonth() + 1 === +m[2] && today.getDate() < +m[3])) age--;
  return age >= 0 && age < 120 ? String(age) : "not known";
}

export function renderFreePrompt(template: string, user: UserInput, now = new Date(), timeRunningOut = false, parsed = NO_ASTRO_DATA): string {
  const values: Record<string, string> = {
    time_running_out: timeRunningOut ? "True" : "False",
    parsed,
    age: ageFrom(user.dob, now),
    date_of_birth: user.dob?.trim() || "not known",
    time_of_birth: user.tob?.trim() || "not known",
    place_of_birth: user.pob?.trim() || "not known",
    gender: user.gender?.trim() || "not known",
    current_date: now.toLocaleDateString("en-GB", { timeZone: "Asia/Kolkata", day: "numeric", month: "long", year: "numeric" }),
  };
  // Only the known placeholders are replaced; the JSON example in the prompt is left alone.
  return template.replace(/\{([a-z_]+)\}/g, (all, key) => values[key] ?? all);
}

/** The "message" from the model's JSON. Plain text is accepted (and flagged); broken JSON is null. */
export function parseReply(raw: string): { message: string; json: boolean } | null {
  const text = String(raw ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  if (!text) return null;
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const message = (JSON.parse(text.slice(start, end + 1)) as { message?: unknown }).message;
      return typeof message === "string" && message.trim() ? { message: message.trim(), json: true } : null;
    } catch {
      return null;
    }
  }
  return text.startsWith("{") ? null : { message: text, json: false };
}

/** One reply → the lines shown as separate bubbles: split on line breaks and sentence ends ("..." doesn't end one). */
export function splitLines(message: string): string[] {
  return message.split(/\n+|\s*\|\|\s*|(?<=[?!।])\s+|(?<=(?<!\.)\.)\s+/).map((l) => l.trim()).filter(Boolean);
}

/** The bubbles of one reply go back to the model as the single message it wrote. */
function asReplies(history: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const m of history) {
    const last = out[out.length - 1];
    if (m.role === "ai" && last?.role === "ai") last.text += `\n${m.text}`;
    else out.push({ ...m });
  }
  return out;
}

/** Automatic checks of the prompt's own rules. A flag means "read this reply", not that it was blocked. */
export function checkReply(message: string, previous: string[], closing = false): string[] {
  const flags: string[] = [];
  const lower = message.toLowerCase();
  const flat = (t: string) => t.toLowerCase().replace(/\s+/g, " ").trim();
  const asks = /recharge/.test(lower);
  const askedBefore = previous.some((p) => /recharge/i.test(p));
  if (message.split(/\s+/).filter(Boolean).length >= 25) flags.push("over_25_words");
  if (message.split(/(?:[.?!।]+|\n)+/).filter((x) => x.trim()).length > 2) flags.push("over_2_lines");
  if ((message.match(/\?/g)?.length ?? 0) > 1) flags.push("two_questions");
  if (/\bya\b[^.?!]*\?/.test(lower)) flags.push("ya_in_question");
  if (/\p{Script=Devanagari}/u.test(message)) flags.push("devanagari");
  if (/\b(shani|saturn|guru|jupiter|shukra|venus|mangal|mars|budh|mercury|surya|chandra|rahu|ketu|graha|dasha|mahadasha|nakshatra|house|ghar ka swami|lagna|rashi)\b/.test(lower)) flags.push("chart_term");
  if (/\b(19|20)\d{2}\b|\b(january|february|march|april|june|july|august|september|october|november|december)\b/.test(lower)) flags.push("year_or_month");
  // Only a span pointing forward: echoing the user's own past ("10 din pehle") is what the prompt asks for.
  if (/\b(agl[ei]|aane wale|kuch|ek[ -]do|do[ -]teen) (din|dino|hafte|hafton|mahine|mahino|saal)\b|\b(din|dino|hafte|hafton|mahine|mahino|saal) (mein|me|ke andar|tak)\b|\b(jaldi|soon|is saal)\b/.test(lower)) flags.push("time_span");
  if (/\b(vivah|sthiti|jeevansathi|sambhavna|dhairya|vistaar|vyakti|paksh|swabhavik|prarthana|kathin|sampark)\b/.test(lower)) flags.push("formal_word");
  if (/\b(mantra|daan|vrat|gemstone|ratna|havan|upay)\b|\b(pooja|puja) (kar|karw|path)\w*/.test(lower)) flags.push("remedy");
  if (/\bpakka\b|100\s?%/.test(lower)) flags.push("guarantee");
  if (/nahi (bata|keh|kah) sakti|confirm nahi/.test(lower)) flags.push("refusal");
  if (/\b(beta|beti|behen)\b/.test(lower)) flags.push("banned_address");
  if (previous.some((p) => flat(p) === flat(message))) flags.push("repeated_line");
  if (asks) flags.push(closing || askedBefore ? "asks_recharge" : "recharge_before_close");
  if (closing && !asks && !askedBefore) flags.push("close_without_recharge_ask");
  return flags;
}

/** The user's details, exactly as the card on screen shows them (name included): the first message of every chat. */
export const detailsMessage = (L: Loaded, ctx: Context) => say(L.cfg.ui.details_message, ctx.vars);

/** userText null = the app is asking, not the user: the opening (reply to the details alone), or, near the end,
 *  the close for someone who has gone quiet. */
export async function runFreeTurn(
  L: Loaded, ctx: Context, st: SessionState, userText: string | null, secondsLeft: number, llm: LLMFn,
  history: ChatMessage[], prompt: { template: string; version: string },
): Promise<{ bubbles: string[]; log: TurnLog }> {
  st.turns++;
  const started = Date.now();
  const text = (userText ?? "").slice(0, MAX_USER_CHARS);
  const replies = asReplies(history);
  const previous = replies.filter((m) => m.role === "ai").map((m) => m.text);
  const log: TurnLog = {
    session_token: ctx.user.token, experiment_id: L.cfg.experiment.id, arm: ctx.arm.id,
    prompt_version: prompt.version, config_hash: L.configHash, model: L.cfg.model.name,
    turn: st.turns, seconds_left: secondsLeft, route: "llm", user_text: text, cohort: ctx.vars.cohort,
    bubbles: [], flags: [`ai_message_${previous.length + 1}`], latency_ms: null, used_fallback: false, retried: false,
    show_handoff: false, clarifying: false, ladder_turn: 0,
  };
  const closing = secondsLeft <= closeAt(L);
  const opening = userText === null && !history.length;
  if (closing) log.flags.push("time_running_out");
  const done = (bubbles: string[]) => {
    log.bubbles = bubbles;
    log.latency_ms = Date.now() - started;
    return { bubbles, log };
  };

  if (L.cfg.guardrails.crisis.some((p) => new RegExp(p, "iu").test(text))) {
    st.crisis = true;
    st.closed = true;
    log.route = "crisis";
    return done(L.cfg.scripted.crisis_reply.map((l) => say(l, ctx.vars)));
  }

  // The WHOLE conversation goes to the model: the prompt counts its own messages to know which step it is on.
  // Earlier replies are shown in the same JSON shape it is asked to answer in.
  const messages: ChatMessage[] = [
    { role: "user", text: detailsMessage(L, ctx) },
    ...replies.map((m) => (m.role === "ai" ? { role: m.role, text: JSON.stringify({ message: m.text }) } : m)),
    // A quiet close needs a user turn to answer; the same marker the main flow uses for silence.
    ...(opening ? [] : [{ role: "user" as const, text: userText === null ? QUIET_MARKER : text }]),
  ];
  const hasData = L.cfg.timing.free_seconds - secondsLeft >= (L.cfg.free_flow?.astro_data_after_seconds ?? 0);
  if (prompt.template.includes("{parsed}") && !hasData) log.flags.push("no_astro_data_yet");
  const system = renderFreePrompt(prompt.template, ctx.user, new Date(), closing, hasData ? astroData(ctx.user) : NO_ASTRO_DATA);
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const callStarted = Date.now();
    try {
      const raw = await llm({ system, messages, model: L.cfg.model, timeoutMs: L.cfg.timing.llm_timeout_ms });
      const reply = parseReply(raw);
      if (reply) {
        log.retried = attempt > 1;
        if (!reply.json) log.flags.push("not_json");
        log.flags.push(...checkReply(reply.message, previous, closing));
        if (closing) st.freeCloseSent = true;
        return done(splitLines(reply.message));
      }
      log.flags.push("bad_json");
    } catch (err) {
      log.flags.push("llm_error");
      console.error(`free flow model call failed: ${(err as Error).message.split("\n")[0]}`);
    } finally {
      st.llmWaitMs = (st.llmWaitMs ?? 0) + (Date.now() - callStarted); // model time isn't charged to the user
    }
  }
  log.used_fallback = true;
  log.retried = true;
  if (closing) st.freeCloseSent = true;
  const backup = opening ? L.cfg.scripted.opening[0] : closing ? L.cfg.scripted.closing[0] : L.cfg.scripted.fallback_reply;
  return done([say(backup, ctx.vars)]);
}
