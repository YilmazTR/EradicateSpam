import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Fetch } from "../../src/providers/http";
import { OutlookProvider } from "../../src/providers/outlook/adapter";
import { MicrosoftAuth } from "../../src/providers/outlook/auth";
import { account, json, MemoryStorage } from "./helpers";

const ME = account({ id: "outlook:me@hotmail.com", provider: "outlook", address: "me@hotmail.com" });
const WELL_KNOWN: Record<string, string> = { inbox: "F-in", junkemail: "F-junk", deleteditems: "F-del" };

/** A stand-in for Microsoft Graph. Like the real service, IDs change on a move unless immutable IDs are requested. */
class FakeGraph {
  messages = new Map<string, string>();
  folders = new Set(Object.values(WELL_KNOWN));
  urls: string[] = [];
  nextLink: string | undefined;
  constructor(ids: string[] = []) {
    for (const id of ids) this.messages.set(id, "F-in");
  }
  private view = (id: string) => ({
    id, parentFolderId: this.messages.get(id), subject: "Sale", receivedDateTime: "2026-12-01T00:00:00Z",
    from: { emailAddress: { name: "Shop", address: "Offers@Shop.example" } },
    toRecipients: [{ emailAddress: { address: "alias@outlook.com" } }], ccRecipients: [],
    webLink: "https://outlook.live.com/owa/?ItemID=1",
  });
  fetch: Fetch = async (input, init) => {
    this.urls.push(input);
    const url = new URL(input);
    expect(url.origin).toBe("https://graph.microsoft.com");
    const immutable = (init?.headers as Record<string, string>)["Prefer"] === 'IdType="ImmutableId"';
    const path = url.pathname.replace("/v1.0/me/", "");
    const folder = /^mailFolders\/(\w+)$/.exec(path)?.[1];
    if (folder) return json({ id: WELL_KNOWN[folder] });
    if (path === "mailFolders/inbox/messages") {
      const value = [...this.messages].filter(([, f]) => f === "F-in").map(([id]) => this.view(id));
      return json({ value, ...(this.nextLink ? { "@odata.nextLink": this.nextLink } : {}) });
    }
    const [, id, verb] = path.split("/").map(decodeURIComponent);
    if (!this.messages.has(id!)) return json({}, 404);
    if (init?.method === "POST" && verb === "move") {
      const { destinationId } = JSON.parse(String(init.body)) as { destinationId: string };
      const target = WELL_KNOWN[destinationId] ?? destinationId;
      if (!this.folders.has(target)) return json({}, 404);
      const newId = immutable ? id! : `${id}-changed`;
      this.messages.delete(id!);
      this.messages.set(newId, target);
      return json({ id: newId }, 201);
    }
    return json(this.view(id!));
  };
}
const auth = { signIn: vi.fn(), getToken: vi.fn(async () => "t"), signOut: vi.fn(async () => undefined) };
const make = (s: FakeGraph) => new OutlookProvider(auth, s.fetch, true, async () => undefined);

describe("Outlook adapter", () => {
  it("reads headers without asking for the body", async () => {
    const server = new FakeGraph(["A/b+c="]);
    const { messages } = await make(server).listInbox(ME, { since: 0, order: "oldest", limit: 10 });
    expect(messages[0]).toMatchObject({ id: "A/b+c=", from: "offers@shop.example", recipients: ["alias@outlook.com"], inInbox: true });
    const url = decodeURIComponent(server.urls.at(-1)!);
    expect(url).not.toMatch(/body/i);
    expect(url).toContain("$filter=receivedDateTime ge 1970-01-01T00:00:00.000Z");
    expect(url).toContain("$orderby=receivedDateTime asc");
  });

  it.each([["spam", "F-junk"], ["trash", "F-del"]] as const)("moves to %s, keeps track of the message and restores it", async (action, folder) => {
    const server = new FakeGraph(["A/b+c="]);
    const outlook = make(server);
    const before = (await outlook.getMessage(ME, "A/b+c="))!;
    await outlook.move(ME, "A/b+c=", action);
    expect(server.messages.get("A/b+c=")).toBe(folder);
    expect(await outlook.restore(ME, "A/b+c=", action, before.original)).toBe("restored");
    expect(server.messages.get("A/b+c=")).toBe("F-in");
  });

  it("falls back to the inbox if the original folder was deleted", async () => {
    const server = new FakeGraph(["a"]);
    await make(server).move(ME, "a", "trash");
    expect(await make(server).restore(ME, "a", "trash", { folderId: "F-old" })).toBe("restored");
    expect(server.messages.get("a")).toBe("F-in");
  });

  it("leaves alone a message someone else has moved, and reports one that is gone", async () => {
    const server = new FakeGraph(["a"]);
    expect(await make(server).restore(ME, "a", "trash", {})).toBe("already-moved");
    expect(await make(server).restore(ME, "x", "trash", {})).toBe("gone");
  });

  it("never follows a next-page link to another site", async () => {
    const server = new FakeGraph(["a"]);
    server.nextLink = "https://graph.microsoft.com.evil.test/steal";
    await expect(make(server).listInbox(ME, { order: "newest", limit: 50 })).rejects.toMatchObject({ code: "provider" });
    expect(server.urls.some((u) => u.includes("evil"))).toBe(false);
  });
});

describe("Microsoft sign-in", () => {
  const REDIRECT = "https://abc.chromiumapp.org/outlook";
  let session: MemoryStorage;
  let now = 0;
  let sent: URLSearchParams[] = [];
  let authorise: URL | null = null;
  let who = "me@hotmail.com";
  let respond: (q: URLSearchParams) => Record<string, string> = () => ({});
  let tokenStatus = 200;
  const launch = vi.fn(async ({ url }: { url: string; interactive?: boolean }) => {
    authorise = new URL(url);
    const q = authorise.searchParams;
    return `${REDIRECT}?${new URLSearchParams({ code: "c", state: q.get("state")!, ...respond(q) })}`;
  });
  const fetch: Fetch = async (_url, init) => {
    const body = new URLSearchParams(String(init!.body));
    sent.push(body);
    if (tokenStatus !== 200) return json({}, tokenStatus);
    const claims = btoa(JSON.stringify({ nonce: authorise?.searchParams.get("nonce"), aud: "client", preferred_username: who }));
    return json({ access_token: `access${sent.length}`, refresh_token: "refresh", expires_in: 3600, scope: "https://graph.microsoft.com/Mail.ReadWrite", id_token: `h.${claims}.s` });
  };
  const make = () => new MicrosoftAuth({ launchWebAuthFlow: launch, getRedirectURL: () => REDIRECT } as never, fetch, session, "client", "consumers", () => now);
  beforeEach(() => {
    session = new MemoryStorage(); now = 0; sent = []; authorise = null; who = "me@hotmail.com"; respond = () => ({}); tokenStatus = 200; launch.mockClear();
  });

  it("uses PKCE, no client secret, and only the needed scopes", async () => {
    expect(await make().signIn()).toBe("me@hotmail.com");
    const q = authorise!.searchParams;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("scope")).toBe("openid profile offline_access https://graph.microsoft.com/Mail.ReadWrite");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sent[0]!.get("code_verifier")!));
    expect(Buffer.from(digest).toString("base64url")).toBe(q.get("code_challenge"));
    expect(sent[0]!.has("client_secret")).toBe(false);
  });

  it("ignores a response with the wrong state", async () => {
    respond = () => ({ state: "forged" });
    await expect(make().signIn()).rejects.toMatchObject({ code: "auth" });
    expect(sent).toEqual([]);
  });

  it("reports declined consent as cancelled", async () => {
    respond = () => ({ error: "access_denied" });
    await expect(make().signIn()).rejects.toMatchObject({ code: "cancelled" });
  });

  it("reuses, refreshes, then quietly renews access", async () => {
    const a = make();
    await a.signIn();
    expect(await a.getToken("me@hotmail.com")).toBe("access1");
    now = 3_600_000;
    expect(await a.getToken("me@hotmail.com")).toBe("access2");
    expect(sent[1]!.get("grant_type")).toBe("refresh_token");
    await session.clear(); // browser restarted
    expect(await a.getToken("me@hotmail.com")).toBe("access3");
    expect(launch.mock.lastCall![0]).toMatchObject({ interactive: false });
    expect(authorise!.searchParams.get("prompt")).toBe("none");
  });

  it("never swaps in a different account during a quiet renewal", async () => {
    who = "other@hotmail.com";
    await expect(make().getToken("me@hotmail.com")).rejects.toMatchObject({ code: "auth" });
    expect(session.data).toEqual({});
  });

  it("does not open sign-in just because the network dropped", async () => {
    const a = make();
    await a.signIn();
    now = 3_600_000;
    tokenStatus = 503;
    await expect(a.getToken("me@hotmail.com")).rejects.toMatchObject({ code: "network" });
    expect(launch).toHaveBeenCalledTimes(1);
  });
});
