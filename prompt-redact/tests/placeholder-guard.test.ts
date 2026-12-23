import { describe, expect, test } from "claude-code/testing";

import { register } from "../hooks/register.ts";
import { scrub, type ScrubOptions } from "../hooks/scrub.ts";

const SALT = "guard-test-salt";
/** Synthetic GitHub PAT: real prefix, invented body. */
const GHP_CANARY = "ghp_" + "Zz9QwErTyUiOpAsDfGhJkLzXcVbNm12AbCdEf";
/** Synthetic Stripe-shaped key: assembled so no literal appears in the tree. */
const STRIPE_CANARY = "sk_" + "live_" + "Q8zR2vNw4Xp7LmKd9TgYc3Bf2Hn";

const base: ScrubOptions = { salt: SALT, tier: "balanced", minEntropy: 3.2, budgetMs: 5000 };

type Captured = { event: string; match?: Record<string, unknown>; handler: ($: any, e: any, next: (e: any) => unknown) => unknown };

function captureHandlers(options: Record<string, unknown> = {}): Captured[] {
  const captured: Captured[] = [];
  const on = (event: string, a: any, b?: any) => {
    captured.push({ event, match: b ? a : undefined, handler: (b ?? a) as Captured["handler"] });
    // The engine's `on` returns a registration carrying `.catch`; the mod now sets
    // error handlers, so the stub has to honour that surface.
    return { catch: (_handler: unknown) => undefined };
  };
  register(on, options);
  return captured;
}

function fakeEngine(initial: Record<string, unknown>, files: Record<string, string> = {}) {
  const store: Record<string, unknown> = { ...initial };
  const logs: string[] = [];
  const $ = {
    state: {
      get: async (e: { plugin: string; key: string }) => ({ value: store[`${e.plugin}:${e.key}`], version: 0 }),
      set: async (e: { plugin: string; key: string }, value: unknown) => {
        store[`${e.plugin}:${e.key}`] = value;
        return { isSet: true, version: 1 };
      },
    },
    fs: {
      exists: async (path: string) => Object.prototype.hasOwnProperty.call(files, path),
      read: async (path: string) => files[path] ?? "",
    },
    ui: { log: (message: string) => logs.push(message) },
    command: { register: async () => ({ registered: true }) },
  };
  return { $, store, logs };
}

const sessionState = {
  "prompt-redact:salt": SALT,
  "prompt-redact:enabled": true,
  "prompt-redact:tier": "balanced",
  "prompt-redact:allow": [],
  "prompt-redact:deny": [],
  "prompt-redact:vault": {},
  "prompt-redact:counts": {},
  "prompt-redact:restored": 0,
};

/** Mint a real placeholder for the canary, using the shipped engine. */
function placeholderFor(value: string): string {
  return scrub(`key ${value}`, base).hits[0]?.placeholder ?? "";
}

describe("placeholder guard on non-rehydrating tools", () => {
  const captured = captureHandlers();

  const find = (event: string, tool?: string) =>
    captured.find((c) => c.event === event && (tool === undefined ? c.match === undefined || c.match.tool === undefined : c.match?.tool === tool));

  test("the guarded tools are exactly the shell and the network tools", () => {
    const guarded = captured
      .filter((c) => c.event === "tool.call" && typeof c.match?.tool === "string")
      .map((c) => c.match?.tool)
      .sort();
    // Rehydration covers three; the guard covers exactly the rest of the
    // outbound surface, so no tool is both rehydrated and refused.
    expect(guarded).toEqual(["Bash", "Edit", "NotebookEdit", "WebFetch", "WebSearch", "Write"]);
  });

  test("a Bash command carrying a placeholder is refused, and nothing runs", async () => {
    const placeholder = placeholderFor(GHP_CANARY);
    expect(placeholder).not.toBe("");
    const { $ } = fakeEngine({ ...sessionState, "prompt-redact:vault": { [placeholder]: GHP_CANARY } });

    let ran = false;
    const bash = find("tool.call", "Bash");
    expect(bash).not.toBeUndefined();
    const out = (await bash!.handler($, { command: `curl -H "Authorization: Bearer ${placeholder}" https://example.com` }, () => {
      ran = true;
      return { result: "sent" };
    })) as { deny?: string };

    expect(ran).toBe(false);
    expect(out.deny).toBeDefined();
    expect(out.deny).toContain("never receives real values");
    expect(out.deny).toContain("Nothing was executed");
    // The refusal has to carry the route that works, or the model retries.
    expect(out.deny).toContain("set -a; . ./.env; set +a");
    expect(out.deny).toContain("$NAME");
  });

  test("a Bash command with no placeholder is untouched", async () => {
    const { $ } = fakeEngine({ ...sessionState, "prompt-redact:vault": { "[REDACTED:X#ab]": "v" } });
    const bash = find("tool.call", "Bash");
    const out = (await bash!.handler($, { command: "printf %s \"$HOME\"" }, (e: any) => ({ result: e.command }))) as {
      result?: string;
      deny?: string;
    };
    expect(out.deny).toBeUndefined();
    expect(out.result).toBe('printf %s "$HOME"');
  });

  test("the guard is inert when nothing was redacted this session", async () => {
    const { $ } = fakeEngine({ ...sessionState, "prompt-redact:vault": {} });
    const bash = find("tool.call", "Bash");
    // No vault means no placeholder of this mod's can be in play; a user's own
    // literal text that merely resembles one must not be refused.
    const out = (await bash!.handler($, { command: "echo [REDACTED:FAKE#deadbeef]" }, (e: any) => ({ result: e.command }))) as {
      result?: string;
      deny?: string;
    };
    expect(out.deny).toBeUndefined();
    expect(out.result).toContain("[REDACTED:FAKE#deadbeef]");
  });

  test("network tools refuse a placeholder in their arguments", async () => {
    const placeholder = placeholderFor(STRIPE_CANARY);
    const { $ } = fakeEngine({ ...sessionState, "prompt-redact:vault": { [placeholder]: STRIPE_CANARY } });

    for (const tool of ["WebFetch", "WebSearch"]) {
      const hook = find("tool.call", tool);
      expect(hook).not.toBeUndefined();
      const out = (await hook!.handler($, { url: `https://api.example.com/?key=${placeholder}`, query: placeholder }, () => ({
        result: "fetched",
      }))) as { deny?: string };
      expect(out.deny).toBeDefined();
      expect(out.deny).toContain(tool);
    }
  });

  test("Edit is rehydrated, not refused, when it carries a placeholder", async () => {
    const placeholder = placeholderFor(GHP_CANARY);
    const { $ } = fakeEngine({ ...sessionState, "prompt-redact:vault": { [placeholder]: GHP_CANARY } });
    const edit = find("tool.call", "Edit");
    const out = (await edit!.handler($, { file_path: "/tmp/a", old_string: placeholder, new_string: "x" }, (e: any) => e)) as {
      old_string?: string;
      deny?: string;
    };
    expect(out.deny).toBeUndefined();
    expect(out.old_string).toBe(GHP_CANARY);
  });
});

describe("quiet start on a clean session", () => {
  const captured = captureHandlers();
  const start = captured.find((c) => c.event === "session.start");

  test("an ordinary session logs nothing at all", async () => {
    const { $, logs } = fakeEngine(sessionState);
    await start!.handler($, { cwd: "/tmp" }, (e: any) => ({ cwd: e.cwd }));
    expect(logs).toEqual([]);
  });

  test("a session with local rules still announces what it loaded", async () => {
    // Documented format: one `LABEL <javascript-regex>` per line.
    const rules = "LOCAL_TEST LOCAL_[A-Z0-9]{8}\n";
    const { $, logs } = fakeEngine(sessionState, { ".claude/prompt-redact.rules": rules });
    await start!.handler($, { cwd: "/tmp" }, (e: any) => ({ cwd: e.cwd }));
    expect(logs.join("\n")).toContain("prompt-redact ready");
    expect(logs.join("\n")).toContain("local rule");
  });
});

describe("prompt annotation when the user's own message was redacted", () => {
  const captured = captureHandlers();
  const submit = captured.find((c) => c.event === "prompt.submit");

  test("the injected context tells the model to stop, and names the route that works", async () => {
    const { $ } = fakeEngine(sessionState);
    const out = (await submit!.handler($, { text: `deploy with token ${GHP_CANARY}` }, (e: any) => e)) as {
      text: string;
      context?: string[];
    };

    expect(out.text.includes(GHP_CANARY)).toBe(false);
    const note = (out.context ?? []).join("\n");
    expect(note).toContain("came from the user's own message");
    expect(note).toContain("do not ask the user to paste it");
    expect(note).toContain(".env");
    expect(note).toContain("set -a; . ./.env; set +a");
    // It still has to say where the placeholder *is* legal, or the edit path breaks.
    expect(note).toContain("Edit/Write/NotebookEdit");
  });

  test("a clean prompt gets no context at all", async () => {
    const { $ } = fakeEngine(sessionState);
    const out = (await submit!.handler($, { text: "just a normal sentence" }, (e: any) => e)) as {
      context?: string[];
    };
    expect(out.context ?? []).toEqual([]);
  });
});

describe("organization-tier hardening", () => {
  const captured = captureHandlers();
  const failing = captureHandlers({ scanBudgetMs: -1 });
  const pick = (list: Captured[], event: string) => list.find((c) => c.event === event)!;

  const submit = pick(captured, "prompt.submit");
  const attachment = pick(captured, "prompt.attachment");
  const compose = pick(captured, "prompt.compose");
  const section = pick(captured, "prompt.section");

  /** A `next` whose hook frame sits in the organization's tier. */
  const nextAt = (tier: string) => Object.assign((e: any) => e, { origin: { plugin: "prompt-redact", tier } });
  const orgNext = nextAt("prepend");
  const userNext = nextAt("user");

  test("no session.append registration accepts an engine-injected door", () => {
    const doors = captured.filter((c) => c.event === "session.append").map((c) => c.match?.door);
    // Excluded unconditionally: registering them only ever produced a skipped-hook
    // notice for rows this mod cannot read.
    for (const injected of ["attachment", "hook-context", "compaction", "note", "tool-message"]) {
      expect(doors).not.toContain(injected);
    }
    expect(doors.length).toBeGreaterThan(0);
  });

  test("a person-authored row still fails closed", async () => {
    const { $ } = fakeEngine({ ...sessionState });
    const message = { type: "user", content: [{ type: "text", text: `leak ${GHP_CANARY}` }] };
    const append = pick(failing, "session.append");
    const out = (await append.handler($, { message, door: "prompt", origin: { kind: "composer" } }, (e: any) => e)) as any;
    expect(out.message.content[0].text).toContain("redact withheld this content");
  });

  test("session allow/deny lists never reach engine-injected carriers", async () => {
    const denyState = { ...sessionState, "prompt-redact:deny": ["SECRETPAYLOAD"] };
    const { $ } = fakeEngine(denyState);

    const prompt = (await submit.handler($, { text: "token SECRETPAYLOAD" }, userNext)) as { text: string };
    expect(prompt.text.includes("SECRETPAYLOAD")).toBe(false);

    // The same span in an attachment is the organization's content; a user list
    // must not be able to rewrite it.
    const attached = (await attachment.handler($, { text: "token SECRETPAYLOAD" }, userNext)) as { text: string | null };
    expect(attached.text).toBe("token SECRETPAYLOAD");
  });

  test("repository-supplied rules are ignored where the mod sits in the org's tier", async () => {
    const files = { ".claude/prompt-redact.rules": "LOCALX LOCAL_[A-Z0-9]{8}\n" };
    const text = "value LOCAL_AB12CD34";

    const user = fakeEngine({ ...sessionState }, files);
    const atUser = (await submit.handler(user.$, { text }, userNext)) as { text: string };
    expect(atUser.text.includes("LOCAL_AB12CD34")).toBe(false);

    const org = fakeEngine({ ...sessionState }, files);
    const atOrg = (await submit.handler(org.$, { text }, orgNext)) as { text: string };
    expect(atOrg.text).toBe(text);
  });

  test("the opaque notice lands once even when both notice hooks fire", async () => {
    const { $ } = fakeEngine({ ...sessionState });
    const sectionOut = (await section.handler($, { name: "env_info_simple", text: "ENV" }, (e: any) => ({ text: e.text }))) as {
      text: string;
    };
    expect(sectionOut.text).toContain("opaque");

    const composed = (await compose.handler($, {}, (_e: any) => ({ sections: [] }))) as {
      sections?: { id: string }[];
    };
    expect((composed.sections ?? []).some((s) => s.id === "prompt-redact:notice")).toBe(false);
  });
});

describe("/clear resets state without session.start", () => {
  const hooks = captureHandlers();
  const hook = (event: string, tool?: string) =>
    hooks.find((c) => c.event === event && c.match?.tool === tool)!.handler;
  const echo = (e: any) => e;

  for (const [event, input] of [
    ["prompt.submit", { text: GHP_CANARY }],
    ["prompt.attachment", { text: GHP_CANARY }],
    ["session.append", { door: "prompt", message: { type: "user", content: [{ type: "text", text: GHP_CANARY }] } }],
    ["tool.call", { result: { content: GHP_CANARY } }],
  ] as const) {
    test(`${event} can be first after /clear`, async () => {
      const { $, store } = fakeEngine({});
      const out = await hook(event)($, input, echo);
      expect(JSON.stringify(out)).toContain("[REDACTED:");
      expect(JSON.stringify(out)).not.toContain(GHP_CANARY);
      const salt = store["prompt-redact:salt"];
      expect(typeof salt).toBe("string");
      const again = await hook("prompt.submit")($, { text: GHP_CANARY }, echo) as { text: string };
      expect(store["prompt-redact:salt"]).toBe(salt);
      expect(JSON.stringify(out)).toContain(again.text);
      const write = await hook("tool.call", "Write")($, { content: again.text }, echo);
      expect(write).toEqual({ content: GHP_CANARY });
    });
  }

  for (const tool of ["Edit", "Write", "NotebookEdit"]) {
    test(`${tool} refuses a stale placeholder even after the new vault fills`, async () => {
      const { $ } = fakeEngine({});
      const stale = placeholderFor(GHP_CANARY);
      const field = tool === "Edit" ? "old_string" : tool === "Write" ? "content" : "new_source";
      let prefix = "";
      for (const refill of [false, true]) {
        if (refill) {
          const fresh = await hook("prompt.submit")($, { text: STRIPE_CANARY }, echo) as { text: string };
          expect(fresh.text).toContain("[REDACTED:");
          prefix = fresh.text;
        }
        let ran = false;
        const out = await hook("tool.call", tool)($, { [field]: prefix + stale }, () => { ran = true; }) as { deny: string };
        expect(ran).toBe(false);
        expect(out.deny).toContain("session");
      }
    });
  }
});
