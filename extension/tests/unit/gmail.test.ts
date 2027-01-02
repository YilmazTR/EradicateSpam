import { beforeEach, describe, expect, it, vi } from "vitest";
import { GmailProvider } from "../../src/providers/gmail/adapter";
import { ChromeGmailAuth, GMAIL_SCOPE } from "../../src/providers/gmail/auth";
import type { Fetch } from "../../src/providers/http";
import { account, json } from "./helpers";

/** A stand-in for Gmail that follows its documented label behaviour. */
class FakeGmail {
  address = "me@home.example";
  goodToken = "t1";
  labels = new Map<string, Set<string>>();
  calls: { method: string; path: string; query: URLSearchParams }[] = [];
  failures: Response[] = [];
  constructor(ids: string[] = []) {
    for (const id of ids) this.labels.set(id, new Set(["INBOX", "UNREAD", "Label_7"]));
  }
  fetch: Fetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/gmail/v1/users/me/", "");
    expect(url.origin).toBe("https://gmail.googleapis.com");
    if ((init?.headers as Record<string, string>)["Authorization"] !== `Bearer ${this.goodToken}`) return json({}, 401);
    this.calls.push({ method, path, query: url.searchParams });
    if (path === "profile") return json({ emailAddress: this.address });
    const failure = this.failures.shift();
    if (failure) return failure;
    if (path === "messages") {
      const ids = [...this.labels].filter(([, l]) => l.has("INBOX")).map(([id]) => id);
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const size = Number(url.searchParams.get("maxResults"));
      return json({ messages: ids.slice(start, start + size).map((id) => ({ id })), ...(ids.length > start + size ? { nextPageToken: String(start + size) } : {}) });
    }
    const [, id, verb] = path.split("/");
    const labels = this.labels.get(id!);
    if (!labels) return json({}, 404);
    if (method === "POST" && verb === "trash") { labels.add("TRASH"); labels.delete("INBOX"); }
    if (method === "POST" && verb === "untrash") labels.delete("TRASH");
    if (method === "POST" && verb === "modify") {
      const body = JSON.parse(String(init!.body)) as { addLabelIds: string[]; removeLabelIds: string[] };
      if (body.addLabelIds.includes("Label_gone")) return json({}, 400);
      body.addLabelIds.forEach((l) => labels.add(l));
      body.removeLabelIds.forEach((l) => labels.delete(l));
    }
    return json({
      id, labelIds: [...labels], internalDate: "1000",
      payload: { headers: [
        { name: "From", value: '"Shop" <Offers@Shop.example>' }, { name: "to", value: "me+shop@home.example" },
        { name: "Delivered-To", value: "me@home.example" }, { name: "Subject", value: "Sale" },
      ] },
    });
  };
}

const auth = { getToken: vi.fn(async (_: { rejected?: string }) => "t1"), signOut: vi.fn(async () => ({ revoked: true })) };
const make = (server: FakeGmail) => new GmailProvider(auth, server.fetch, true, async () => undefined);
beforeEach(() => { auth.getToken.mockReset().mockResolvedValue("t1"); });

describe("Gmail adapter", () => {
  it("asks for headers only and reads aliases", async () => {
    const server = new FakeGmail(["a"]);
    const m = await make(server).getMessage(account(), "a");
    expect(m).toMatchObject({ from: "offers@shop.example", recipients: ["me+shop@home.example", "me@home.example"], subject: "Sale", inInbox: true });
    expect(server.calls.at(-1)!.query.get("format")).toBe("metadata");
  });

  it("limits a search to the inbox and the start time", async () => {
    const server = new FakeGmail(["a"]);
    await make(server).listInbox(account(), { since: 5_999, order: "oldest", limit: 10 });
    const list = server.calls.find((c) => c.path === "messages")!;
    expect(list.query.get("labelIds")).toBe("INBOX");
    expect(list.query.get("q")).toBe("after:5");
  });

  it("returns the oldest first when working through a backlog, and says there is more", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `m${i}`); // newest first
    const result = await make(new FakeGmail(ids)).listInbox(account(), { order: "oldest", limit: 2, skip: (id) => id === "m1199" });
    expect(result.messages.map((m) => m.id)).toEqual(["m1198", "m1197"]);
    expect(result.truncated).toBe(true);
  });

  it.each(["spam", "trash"] as const)("moves to %s and restores every original label", async (action) => {
    const server = new FakeGmail(["a"]);
    const gmail = make(server);
    const before = (await gmail.getMessage(account(), "a"))!;
    await gmail.move(account(), "a", action);
    expect(server.labels.get("a")!.has("INBOX")).toBe(false);
    expect(server.labels.get("a")!.has(action.toUpperCase())).toBe(true);
    expect(await gmail.restore(account(), "a", action, before.original)).toBe("restored");
    expect([...server.labels.get("a")!].sort()).toEqual(["INBOX", "Label_7", "UNREAD"]);
  });

  it("still returns a message to the inbox if one of its labels was deleted", async () => {
    const server = new FakeGmail(["a"]);
    const gmail = make(server);
    await gmail.move(account(), "a", "trash");
    expect(await gmail.restore(account(), "a", "trash", { labels: ["INBOX", "Label_gone"] })).toBe("restored");
    expect(server.labels.get("a")!.has("INBOX")).toBe(true);
  });

  it("leaves alone a message someone else has moved, and reports one that is gone", async () => {
    const server = new FakeGmail(["a"]);
    const gmail = make(server);
    expect(await gmail.restore(account(), "a", "trash", {})).toBe("already-moved");
    expect(await gmail.restore(account(), "missing", "trash", {})).toBe("gone");
    expect(server.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("refuses to act when Chrome is signed in to another mailbox", async () => {
    const server = new FakeGmail(["a"]);
    server.address = "someone@else.example";
    await expect(make(server).move(account(), "a", "trash")).rejects.toMatchObject({ code: "auth" });
    expect(server.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("replaces an expired token once", async () => {
    const server = new FakeGmail(["a"]);
    server.goodToken = "t2";
    auth.getToken.mockImplementation(async ({ rejected }) => (rejected ? "t2" : "t1"));
    expect(await make(server).getMessage(account(), "a")).not.toBeNull();
    auth.getToken.mockResolvedValue("bad");
    await expect(make(server).getMessage(account(), "a")).rejects.toMatchObject({ code: "auth" });
  });

  it("tells missing permission apart from a rate limit", async () => {
    const server = new FakeGmail(["a"]);
    const gmail = make(server);
    server.failures = [json({ error: { status: "PERMISSION_DENIED" } }, 403)];
    await expect(gmail.getMessage(account(), "a")).rejects.toMatchObject({ code: "permission" });
    server.failures = [json({ error: { errors: [{ reason: "userRateLimitExceeded" }] } }, 403), json({}, 429)];
    expect(await gmail.getMessage(account(), "a")).not.toBeNull();
    server.failures = Array.from({ length: 4 }, () => json({}, 429));
    await expect(gmail.getMessage(account(), "a")).rejects.toMatchObject({ code: "rate-limited" });
  });
});

describe("Gmail sign-in", () => {
  const identity = (getAuthToken: unknown) => ({ getAuthToken, removeCachedAuthToken: vi.fn(async () => undefined) }) as never;
  it("requests one scope and rejects partial consent", async () => {
    const get = vi.fn(async () => ({ token: "t", grantedScopes: [] as string[] }));
    const a = new ChromeGmailAuth(identity(get), vi.fn());
    await expect(a.getToken({ interactive: true })).rejects.toMatchObject({ code: "permission" });
    expect(get).toHaveBeenCalledWith({ interactive: true, scopes: [GMAIL_SCOPE] });
  });
  it("reports a declined sign-in as cancelled", async () => {
    const a = new ChromeGmailAuth(identity(async () => { throw new Error("The user did not approve access."); }), vi.fn());
    await expect(a.getToken({ interactive: true })).rejects.toMatchObject({ code: "cancelled" });
  });
  it("only says access was revoked when Google confirms it", async () => {
    const get = async () => ({ token: "t", grantedScopes: [GMAIL_SCOPE] });
    expect(await new ChromeGmailAuth(identity(get), async () => json({})).signOut()).toEqual({ revoked: true });
    expect(await new ChromeGmailAuth(identity(get), async () => { throw new Error("offline"); }).signOut()).toEqual({ revoked: false });
  });
});
