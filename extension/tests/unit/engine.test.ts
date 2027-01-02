import { beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "../../src/background/engine";
import { Store } from "../../src/core/store";
import { AppError, type MessageSummary, type MoveAction, type ProviderId, type RuleDraft } from "../../src/core/types";
import { GMAIL_INFO } from "../../src/providers/gmail/adapter";
import type { ListOptions, MailProvider } from "../../src/providers/types";
import { MemoryStorage, message } from "./helpers";

const ME = "me@home.example";
const ID = `gmail:${ME}`;
const START = 1_000_000_000;

class FakeMail implements MailProvider {
  info = GMAIL_INFO;
  configured = true;
  box = new Map<string, MessageSummary & { folder: string }>();
  moves: string[] = [];
  beforeMove: (id: string) => Promise<void> | void = () => undefined;
  listError: Error | null = null;
  add(...messages: Partial<MessageSummary>[]) {
    return messages.map((m) => {
      const full = message(m);
      this.box.set(full.id, { ...full, folder: "inbox" });
      return full.id;
    });
  }
  private view = ({ folder, ...m }: MessageSummary & { folder: string }) => ({ ...m, inInbox: folder === "inbox" });
  connect = async () => ME;
  disconnect = async () => ({ revoked: true });
  async listInbox(_: unknown, o: ListOptions) {
    if (this.listError) throw this.listError;
    const all = [...this.box.values()]
      .filter((m) => m.folder === "inbox" && m.receivedAt >= (o.since ?? 0) && !o.skip?.(m.id))
      .sort((a, b) => (o.order === "oldest" ? a.receivedAt - b.receivedAt : b.receivedAt - a.receivedAt));
    return { messages: all.slice(0, o.limit).map(this.view), truncated: all.length > o.limit };
  }
  async getMessage(_: unknown, id: string) {
    const m = this.box.get(id);
    return m ? this.view(m) : null;
  }
  async move(_: unknown, id: string, action: MoveAction) {
    await this.beforeMove(id);
    this.box.get(id)!.folder = action;
    this.moves.push(id);
  }
  async restore(_: unknown, id: string, action: MoveAction) {
    const m = this.box.get(id);
    if (!m) return "gone" as const;
    if (m.folder !== action) return "already-moved" as const;
    m.folder = "inbox";
    return "restored" as const;
  }
}

let area: MemoryStorage, store: Store, mail: FakeMail, engine: Engine, now: number, allowed: boolean;
const notify = vi.fn();
const build = () => {
  const providers = { gmail: mail, outlook: mail, sample: mail } as Record<ProviderId, MailProvider>;
  return new Engine({ store, providers, hasAccess: async () => allowed, notify, now: () => now });
};
const add = (draft: Partial<RuleDraft>, enable = true) =>
  engine.saveRule({ draft: { field: "domain", match: "exact", value: "spam.example", action: "trash", ...draft }, enable, confirmed: true });
const automate = () => engine.enableAutomation({ accountIds: [ID], confirmed: true });
const spam = (n: number, at = now) => mail.add(...Array.from({ length: n }, (_, i) => ({ from: `x${i}@spam.example`, receivedAt: at })));
const log = () => store.activity();
const folder = (id: string) => mail.box.get(id)?.folder;

beforeEach(async () => {
  area = new MemoryStorage(); store = new Store(area); mail = new FakeMail(); now = START; allowed = true; notify.mockClear();
  engine = build();
  await engine.connect({ provider: "gmail" });
});

describe("consent", () => {
  it("connects nothing without Chrome's permission", async () => {
    await engine.disconnect({ accountId: ID, eraseActivity: true });
    allowed = false;
    await expect(engine.connect({ provider: "gmail" })).rejects.toMatchObject({ code: "permission" });
    expect(await store.accounts()).toEqual([]);
  });
  it("does nothing automatically until the user agrees", async () => {
    await add({});
    spam(1);
    await engine.runOnce();
    expect(mail.moves).toEqual([]);
    await expect(engine.enableAutomation({ accountIds: [ID], confirmed: false })).rejects.toMatchObject({ code: "confirmation" });
    await expect(engine.updateSettings({ automationEnabled: true })).rejects.toMatchObject({ code: "confirmation" });
  });
  it("needs confirmation to turn on a rule that moves mail or is very broad", async () => {
    const save = (draft: RuleDraft) => engine.saveRule({ draft, enable: true, confirmed: false });
    await expect(save({ field: "domain", match: "exact", value: "spam.example", action: "trash" })).rejects.toMatchObject({ code: "confirmation" });
    await expect(save({ field: "domain", match: "exact", value: "gmail.com", action: "review" })).rejects.toMatchObject({ code: "confirmation" });
    await expect(save({ field: "domain", match: "exact", value: "spam.example", action: "review" })).resolves.toMatchObject({ enabled: true });
  });
  it("does not include an account connected later", async () => {
    await add({});
    await automate();
    await store.saveAccounts((await store.accounts()).map((a) => ({ ...a, automationAllowed: false })));
    now += 60_000;
    spam(1);
    await engine.runOnce();
    expect(mail.moves).toEqual([]);
  });
});

describe("automation", () => {
  it("only touches matching mail that arrived after it was switched on", async () => {
    await add({});
    const [old] = spam(1, now - 1000);
    await automate();
    now += 60_000;
    const [fresh] = spam(1);
    const [friend] = mail.add({ from: "friend@ok.example", receivedAt: now });
    await engine.runOnce();
    expect([folder(old!), folder(fresh!), folder(friend!)]).toEqual(["inbox", "trash", "inbox"]);
    expect((await log())[0]).toMatchObject({ messageId: fresh, action: "trash", status: "moved", mode: "automatic", rule: { value: "spam.example" } });
  });
  it("marks for review without moving, once only", async () => {
    await add({ action: "review" });
    await automate();
    const [id] = spam(1);
    await engine.runOnce();
    await engine.runOnce();
    expect(folder(id!)).toBe("inbox");
    expect((await log()).map((e) => e.status)).toEqual(["needs-review"]);
  });
  it("skips paused rules, protected senders and the user's own address", async () => {
    const r = await add({});
    await add({ field: "subject", match: "contains", value: "sale now" });
    await engine.updateSettings({ protectedSenders: ["spam.example"] });
    await automate();
    spam(1);
    mail.add({ from: ME, subject: "sale now", receivedAt: now });
    await engine.runOnce();
    await engine.updateSettings({ protectedSenders: [] });
    await engine.setRuleEnabled({ id: r.id, enabled: false, confirmed: false });
    spam(1);
    await engine.runOnce();
    expect(mail.moves).toEqual([]);
  });
  it("works through a large backlog without missing anything", async () => {
    await add({ action: "review" });
    await automate();
    for (let i = 0; i < 450; i++) mail.add({ from: `x${i}@spam.example`, receivedAt: now + i * 10_000 });
    now += 5_000_000;
    for (let i = 0; i < 3; i++) await engine.runOnce();
    expect(await log()).toHaveLength(450);
  });
  it("stops at once when the user turns it off during a check", async () => {
    await add({});
    await automate();
    spam(5);
    mail.beforeMove = async () => { await engine.disableAutomation(); };
    await engine.runOnce();
    expect(mail.moves).toHaveLength(1);
  });
  it("stops using a rule that is paused during a check", async () => {
    const r = await add({});
    await automate();
    spam(5);
    mail.beforeMove = async () => { await engine.setRuleEnabled({ id: r.id, enabled: false, confirmed: false }); };
    await engine.runOnce();
    expect(mail.moves).toHaveLength(1);
  });
});

describe("safety limits", () => {
  it("moves nothing and switches off when too many match at once", async () => {
    await engine.updateSettings({ maxPerRun: 3 });
    await add({});
    await automate();
    spam(4);
    await engine.runOnce();
    expect(mail.moves).toEqual([]);
    expect((await store.settings()).automationEnabled).toBe(false);
    expect((await store.settings()).pausedReason).toContain("4 messages");
    expect((await log()).every((e) => e.status === "needs-review")).toBe(true);
    expect(await log()).toHaveLength(4);
    await automate();
    expect((await store.settings()).pausedReason).toBeUndefined();
  });
  it("enforces the 24-hour limit even if the log is cleared", async () => {
    await engine.updateSettings({ maxPerRun: 5, maxPerDay: 5 });
    await add({});
    await automate();
    spam(4);
    await engine.runOnce();
    await engine.clearActivity();
    spam(2);
    await engine.runOnce();
    expect(mail.moves).toHaveLength(4);
    expect((await store.settings()).automationEnabled).toBe(false);
  });
  it("limits how many existing messages can be handled by hand, and requires confirmation", async () => {
    await engine.updateSettings({ maxPerRun: 2 });
    const r = await add({});
    const ids = spam(3);
    const apply = (messageIds: string[], confirmed: boolean) => engine.applyRule({ accountId: ID, ruleId: r.id, messageIds, confirmed });
    await expect(apply(ids, true)).rejects.toMatchObject({ code: "limit" });
    await expect(apply(ids.slice(0, 2), false)).rejects.toMatchObject({ code: "confirmation" });
    expect(await apply(ids.slice(0, 2), true)).toMatchObject({ moved: 2 });
  });
  it("re-checks each message before acting by hand", async () => {
    const r = await add({});
    const [friend] = mail.add({ from: "friend@ok.example" });
    const [gone] = spam(1);
    mail.box.get(gone!)!.folder = "archive";
    expect(await engine.applyRule({ accountId: ID, ruleId: r.id, messageIds: [friend!, gone!, "missing"], confirmed: true })).toEqual({ moved: 0, review: 0, skipped: 3, failed: 0 });
  });
  it("has no way to delete permanently", () => {
    expect(Object.keys(engine).concat(Object.getOwnPropertyNames(FakeMail.prototype)).filter((k) => /delete(?!Rule)|purge|expunge/i.test(k))).toEqual([]);
  });
});

describe("testing a rule", () => {
  it("shows matches without moving or logging anything", async () => {
    await add({ field: "sender", value: "x0@spam.example", action: "review" });
    spam(2);
    const result = await engine.preview({ accountId: ID, draft: { field: "domain", match: "exact", value: "spam.example", action: "trash" } });
    expect(result.scanned).toBe(2);
    expect(result.matches.map((m) => [m.from, m.action]).sort()).toEqual([["x0@spam.example", "review"], ["x1@spam.example", "trash"]]);
    expect(mail.moves).toEqual([]);
    expect(await log()).toEqual([]);
  });
});

describe("rules", () => {
  it("rejects duplicates but allows editing in place", async () => {
    const r = await add({});
    await expect(add({ action: "spam" })).rejects.toMatchObject({ code: "invalid" });
    const edited = await engine.saveRule({ id: r.id, draft: { ...r, action: "spam" }, enable: false, confirmed: false });
    expect(edited).toMatchObject({ id: r.id, action: "spam", enabled: false });
    await engine.deleteRule({ id: r.id });
    expect(await store.rules()).toEqual([]);
  });
});

describe("undo", () => {
  const moveOne = async () => {
    await add({});
    await automate();
    const [id] = spam(1);
    await engine.runOnce();
    return { id: id!, entry: (await log())[0]! };
  };
  it("restores a message and never takes it again", async () => {
    const { id, entry } = await moveOne();
    expect(await engine.undo({ entryIds: [entry.id] })).toMatchObject({ restored: 1 });
    expect(folder(id)).toBe("inbox");
    now += 60_000;
    await engine.runOnce();
    await engine.clearActivity();
    await engine.runOnce();
    expect(folder(id)).toBe("inbox");
  });
  it("is honest when a message has gone or was moved by someone else", async () => {
    const { id, entry } = await moveOne();
    mail.box.get(id)!.folder = "archive";
    expect(await engine.undo({ entryIds: [entry.id] })).toMatchObject({ restored: 0, alreadyMoved: 1 });
    expect(folder(id)).toBe("archive");
    await store.putActivity(entry);
    mail.box.delete(id);
    expect(await engine.undo({ entryIds: [entry.id] })).toMatchObject({ gone: 1 });
    expect((await log())[0]!.status).toBe("unrecoverable");
  });
  it("can be tried again after a failure", async () => {
    const { id, entry } = await moveOne();
    allowed = false;
    await expect(engine.undo({ entryIds: [entry.id] })).rejects.toMatchObject({ code: "permission" });
    expect((await log())[0]!.status).toBe("moved");
    allowed = true;
    await engine.undo({ entryIds: [entry.id] });
    expect(folder(id)).toBe("inbox");
  });
  it("survives the browser closing in the middle of a move", async () => {
    await add({});
    await automate();
    const [id] = spam(1);
    let reached!: () => void;
    const started = new Promise<void>((r) => (reached = r));
    mail.beforeMove = () => { mail.box.get(id!)!.folder = "trash"; reached(); return new Promise(() => undefined); };
    void engine.runOnce();
    await started;
    engine = build();
    await engine.recover();
    const entry = (await log())[0]!;
    expect(entry.status).toBe("unconfirmed");
    await engine.undo({ entryIds: [entry.id] });
    expect(folder(id!)).toBe("inbox");
  });
});

describe("reviewing", () => {
  it("keeps or moves a waiting message", async () => {
    await add({ action: "review" });
    await automate();
    const [a, b] = spam(2);
    await engine.runOnce();
    const entries = await log();
    const of = (id: string) => entries.find((e) => e.messageId === id)!.id;
    await engine.resolveReview({ entryId: of(a!), decision: "keep" });
    await engine.resolveReview({ entryId: of(b!), decision: "spam" });
    expect([folder(a!), folder(b!)]).toEqual(["inbox", "spam"]);
    expect((await log()).map((e) => e.status).sort()).toEqual(["kept", "moved"]);
    await expect(engine.resolveReview({ entryId: of(b!), decision: "trash" })).rejects.toMatchObject({ code: "invalid" });
  });
});

describe("failures", () => {
  it("records a lost permission once and recovers afterwards", async () => {
    await add({});
    await automate();
    const [id] = spam(1);
    allowed = false;
    await engine.runOnce();
    await engine.runOnce();
    expect((await store.accounts())[0]!.problem?.code).toBe("permission");
    expect(notify).toHaveBeenCalledTimes(1);
    allowed = true;
    now += 3_600_000;
    await engine.runOnce();
    expect(folder(id!)).toBe("trash");
    expect((await store.accounts())[0]!.problem).toBeUndefined();
  });
  it("stops at the first account-wide failure and retries later without duplicating the log", async () => {
    await add({});
    await automate();
    spam(3);
    mail.beforeMove = () => { throw new AppError("auth", "Sign in again."); };
    await engine.runOnce();
    expect((await log()).map((e) => e.status)).toEqual(["failed"]);
    mail.beforeMove = () => undefined;
    await engine.runOnce();
    expect((await log()).map((e) => e.status)).toEqual(["moved", "moved", "moved"]);
  });
  it("skips one broken message and carries on", async () => {
    await add({});
    await automate();
    const [bad] = spam(3);
    mail.beforeMove = (id) => { if (id === bad) throw new AppError("provider", "Error 400."); };
    await engine.runOnce();
    expect(mail.moves).toHaveLength(2);
    expect((await log()).filter((e) => e.status === "failed")).toHaveLength(1);
  });
  it("never saves or reports an unexpected error's text", async () => {
    await add({});
    await automate();
    mail.listError = new Error("token=SECRET subject=Private");
    await engine.runOnce();
    expect(JSON.stringify(area.data)).not.toContain("SECRET");
  });
});

describe("leaving", () => {
  it("removes an account's data, and erases everything on request", async () => {
    await add({});
    await automate();
    spam(1);
    await engine.runOnce();
    await engine.disconnect({ accountId: ID, eraseActivity: true });
    expect(await log()).toEqual([]);
    expect(JSON.stringify(area.data["handled"])).not.toContain(ME);
    expect(await store.rules()).toHaveLength(1);
    await engine.eraseAll();
    expect(area.data).toEqual({});
  });
});
