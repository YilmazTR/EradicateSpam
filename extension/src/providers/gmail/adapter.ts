import { decodeWords, normaliseAddress, parseMailboxes } from "../../core/text";
import { AppError, type Account, type MessageSummary, type MoveAction, type OriginalLocation } from "../../core/types";
import { callApi, mapLimit, type ApiOptions, type Fetch } from "../http";
import type { ListOptions, ListResult, MailProvider, ProviderInfo, RestoreResult } from "../types";
import type { GmailAuth } from "./auth";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const HEADERS = ["From", "To", "Cc", "Delivered-To", "X-Original-To", "Subject"];
const METADATA = `format=metadata&${HEADERS.map((h) => `metadataHeaders=${h}`).join("&")}`;
const PAGE = 500;
const MAX_PAGES = 5;

interface GmailMessage {
  id: string;
  labelIds?: string[];
  internalDate?: string;
  payload?: { headers?: { name: string; value: string }[] };
}

export const GMAIL_INFO: ProviderInfo = {
  id: "gmail",
  label: "Gmail",
  covers: "Gmail and Google Workspace accounts, through the official Gmail API",
  origins: ["https://gmail.googleapis.com/*", "https://oauth2.googleapis.com/*"],
  permissions: [
    {
      name: "Read, compose and send email (Google’s wording)",
      why: "Google has no narrower permission that allows moving messages. EradicateSpam only reads headers and moves messages. It contains no code to send, write or permanently delete email.",
    },
    { name: "Connect to gmail.googleapis.com", why: "To ask Gmail for message headers and to move messages." },
    { name: "Connect to oauth2.googleapis.com", why: "To cancel access when you disconnect." },
  ],
  limits: [
    "One Gmail account at a time: the one you choose in Chrome’s Google sign-in.",
    "Works in Google Chrome only. Other Chromium browsers may not support Google sign-in for extensions.",
    "Aliases are matched when they appear in the To, Cc or delivery headers. Bcc may not be visible.",
    "Gmail permanently removes messages from Spam and Trash after about 30 days. Undo cannot work after that.",
  ],
  folders: { spam: "Spam", trash: "Trash" },
  accessPage: "https://myaccount.google.com/connections",
};

export class GmailProvider implements MailProvider {
  readonly info = GMAIL_INFO;
  /** Remembers which mailbox a token belongs to, in memory only. */
  private verified: { token: string; address: string } | null = null;

  constructor(
    private readonly auth: GmailAuth,
    private readonly fetch: Fetch,
    readonly configured: boolean,
    private readonly sleep?: (ms: number) => Promise<void>,
  ) {}

  private api(getToken: ApiOptions["getToken"]): ApiOptions {
    return { fetch: this.fetch, getToken, service: "Gmail", ...(this.sleep ? { sleep: this.sleep } : {}) };
  }

  private async address(token: string): Promise<string> {
    const profile = await callApi<{ emailAddress: string }>(this.api(async (rejected) => {
      if (rejected) throw new AppError("auth", "Gmail needs you to sign in again.");
      return token;
    }), `${BASE}/profile`);
    const address = normaliseAddress(profile.emailAddress ?? "");
    if (!address) throw new AppError("provider", "Gmail did not say which account this is.");
    return address;
  }

  /** Chrome's active Google account can change. Never act on a different mailbox from the one that was connected. */
  private for(account: Account): ApiOptions {
    return this.api(async (rejected) => {
      let token = await this.auth.getToken({ interactive: false, ...(rejected ? { rejected } : {}) });
      if (this.verified?.token !== token) {
        let address: string;
        try {
          address = await this.address(token);
        } catch (error) {
          // A cached token may have been withdrawn. Ask Chrome for a new one, once.
          if (!(error instanceof AppError && error.code === "auth") || rejected) throw error;
          token = await this.auth.getToken({ interactive: false, rejected: token });
          address = await this.address(token);
        }
        this.verified = { token, address };
      }
      if (this.verified.address !== account.address) {
        throw new AppError("auth", `Chrome is now signed in to a different Google account. Reconnect ${account.address} to continue.`);
      }
      return token;
    });
  }

  async connect(): Promise<string> {
    let token = await this.auth.getToken({ interactive: true });
    try {
      return await this.address(token);
    } catch (error) {
      if (!(error instanceof AppError && error.code === "auth")) throw error;
      token = await this.auth.getToken({ interactive: true, rejected: token });
      return this.address(token);
    }
  }

  async disconnect(): Promise<{ revoked: boolean }> {
    this.verified = null;
    return this.auth.signOut();
  }

  async listInbox(account: Account, options: ListOptions): Promise<ListResult> {
    const api = this.for(account);
    const ids: string[] = [];
    let pageToken: string | undefined;
    let pages = 0;
    do {
      const query = new URLSearchParams({ labelIds: "INBOX", maxResults: String(PAGE) });
      if (options.since !== undefined) query.set("q", `after:${Math.floor(options.since / 1000)}`);
      if (pageToken) query.set("pageToken", pageToken);
      const page = await callApi<{ messages?: { id: string }[]; nextPageToken?: string }>(api, `${BASE}/messages?${query}`);
      for (const { id } of page.messages ?? []) if (!options.skip?.(id)) ids.push(id);
      pageToken = page.nextPageToken;
      pages++;
    } while (pageToken && pages < MAX_PAGES && (options.order === "oldest" || ids.length < options.limit));

    // Gmail lists newest first.
    const chosen = options.order === "oldest" ? ids.slice(-options.limit).reverse() : ids.slice(0, options.limit);
    const found = await mapLimit(chosen, 5, (id) => this.getMessage(account, id));
    return {
      messages: found.filter((m): m is MessageSummary => m !== null),
      truncated: pageToken !== undefined || ids.length > chosen.length,
    };
  }

  async getMessage(account: Account, id: string): Promise<MessageSummary | null> {
    try {
      const raw = await callApi<GmailMessage>(this.for(account), `${BASE}/messages/${encodeURIComponent(id)}?${METADATA}`);
      return toSummary(raw, account.address);
    } catch (error) {
      if (error instanceof AppError && error.code === "not-found") return null;
      throw error;
    }
  }

  async move(account: Account, id: string, action: MoveAction): Promise<void> {
    const url = `${BASE}/messages/${encodeURIComponent(id)}`;
    if (action === "trash") await callApi(this.for(account), `${url}/trash`, { method: "POST" });
    else await this.modify(account, id, ["SPAM"], ["INBOX"]);
  }

  async restore(account: Account, id: string, action: MoveAction, original: OriginalLocation): Promise<RestoreResult> {
    const current = await this.getMessage(account, id);
    if (!current) return "gone";
    const labels = current.original.labels ?? [];
    const folder = action === "trash" ? "TRASH" : "SPAM";
    if (!labels.includes(folder)) return "already-moved";
    // Untrash does not put a message back in the inbox, so labels are restored explicitly.
    if (action === "trash") {
      await callApi(this.for(account), `${BASE}/messages/${encodeURIComponent(id)}/untrash`, { method: "POST" });
    }
    const wanted = (original.labels ?? ["INBOX"]).filter((l) => l !== "SPAM" && l !== "TRASH" && l !== "UNREAD");
    const missing = wanted.filter((l) => !labels.includes(l));
    await this.restoreLabels(account, id, missing, action === "spam" ? ["SPAM"] : []);
    return "restored";
  }

  private async restoreLabels(account: Account, id: string, add: string[], remove: string[]): Promise<void> {
    if (!add.length && !remove.length) return;
    try {
      await this.modify(account, id, add, remove);
    } catch (error) {
      // A custom label may have been deleted since. Getting back to the inbox matters most.
      if (!(error instanceof AppError && error.code === "provider")) throw error;
      await this.modify(account, id, add.filter((l) => l === "INBOX"), remove);
    }
  }

  private modify(account: Account, id: string, addLabelIds: string[], removeLabelIds: string[]): Promise<unknown> {
    return callApi(this.for(account), `${BASE}/messages/${encodeURIComponent(id)}/modify`, {
      method: "POST",
      body: { addLabelIds, removeLabelIds },
    });
  }
}

function toSummary(raw: GmailMessage, account: string): MessageSummary {
  const all = (name: string) =>
    (raw.payload?.headers ?? []).filter((h) => h.name.toLowerCase() === name.toLowerCase()).map((h) => h.value);
  const from = parseMailboxes(all("From")[0] ?? "")[0];
  const labels = raw.labelIds ?? [];
  const recipients = ["To", "Cc", "Delivered-To", "X-Original-To"].flatMap(all).flatMap(parseMailboxes);
  return {
    id: raw.id,
    from: from?.address ?? "",
    fromName: from?.name ?? "",
    recipients: [...new Set(recipients.map((r) => r.address))],
    subject: decodeWords(all("Subject")[0] ?? ""),
    receivedAt: Number(raw.internalDate) || 0,
    inInbox: labels.includes("INBOX") && !labels.includes("SPAM") && !labels.includes("TRASH"),
    original: { labels },
    link: `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(raw.id)}`,
  };
}
