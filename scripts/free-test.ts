// Talk to the free-flow prompt (free_flow.prompt_file in config.yaml) in the terminal, with automatic rule checks on every reply.
//   npm run free-test                          → type your own messages (empty line or Ctrl+C ends)
//   npm run free-test -- --script              → replays a ready-made conversation
//   npm run free-test -- --user t_demo_notob_02 → another sample user from samples/users.yaml
// Needs GEMINI_API_KEY in .env.local; without it the replies are canned and test nothing.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parse } from "yaml";
import { load, buildContext, newSession } from "../src/engine/engine.ts";
import type { ChatMessage, UserInput } from "../src/engine/engine.ts";
import { detailsMessage, loadFreePrompt, runFreeTurn } from "../src/engine/freeflow.ts";
import { callModel, isMock } from "../src/lib/llm.ts";

const SCRIPT = [
  "meri girlfriend baat nahi kar rahi", "10 din pehle jhagda hua tha", "kya wo wapas aayegi?", "kab tak?",
  "wo kya soch rahi hai?", "recharge nahi karna", "bye",
];

async function main() {
  const args = process.argv.slice(2);
  const token = args.includes("--user") ? args[args.indexOf("--user") + 1] : "t_demo_shaadi_01";
  const users = parse(readFileSync("samples/users.yaml", "utf8")) as UserInput[] | { users: UserInput[] };
  const user = (Array.isArray(users) ? users : users.users).find((u) => u.token === token);
  if (!user) throw new Error(`no sample user "${token}"`);
  const L = load();
  const ctx = buildContext(L.cfg, user);
  const st = newSession(ctx);
  const prompt = loadFreePrompt(L);
  const history: ChatMessage[] = [];
  console.log(`${prompt.version} · ${L.cfg.model.name} · user ${token}`);
  if (isMock()) console.log("⚠ No GEMINI_API_KEY: replies are canned. Add the key to .env.local to test the prompt.");

  const turn = async (text: string | null, secondsLeft = L.cfg.timing.free_seconds) => {
    const { bubbles, log } = await runFreeTurn(L, ctx, st, text, secondsLeft, callModel, history, prompt);
    history.push(...(text === null ? [] : [{ role: "user" as const, text }]), ...bubbles.map((b) => ({ role: "ai" as const, text: b })));
    for (const b of bubbles) console.log(`Astro:  ${b}`);
    console.log(`        [${log.flags.join(", ")}${log.used_fallback ? ", FALLBACK" : ""} · ${((log.latency_ms ?? 0) / 1000).toFixed(1)}s]\n`);
  };

  console.log(`First message sent to the AI:\n${detailsMessage(L, ctx)}\n`);
  await turn(null);

  if (args.includes("--script")) {
    for (const [i, text] of SCRIPT.entries()) {
      if (st.closed) break;
      console.log(`You:    ${text}`);
      // Played as one message every 15 s, so the astro data arrives and the last minute starts partway through.
      await turn(text, Math.max(5, L.cfg.timing.free_seconds - (i + 1) * 15));
    }
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.setPrompt("You:    ");
  rl.prompt();
  for await (const line of rl) {
    if (!line.trim() || st.closed) break;
    await turn(line.trim());
    rl.prompt();
  }
  rl.close();
}

main().catch((err) => { console.error((err as Error).message); process.exit(1); });
