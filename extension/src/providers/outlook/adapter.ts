import { normaliseAddress } from "../../core/text";
import { AppError, type Account, type MessageSummary, type MoveAction, type OriginalLocation } from "../../core/types";
import { callApi, type ApiOptions, type Fetch } from "../http";
import type { ListOptions, ListResult, MailProvider, ProviderInfo, RestoreResult } from "../types";
import type { OutlookAuth } from "./auth";

const ORIGIN = "https://graph.microsoft.com/";
const BASE = `${ORIGIN}v1.0/me`;
const SELECT = "$select=id,from,toRecipients,ccRecipients,subject,receivedDateTime,parentFolderId,webLink";
const MAX_PAGES = 10;
const FOLDER: Record<MoveAction, string> = { spam: "junkemail", trash: "deleteditems" };

interface GraphAddress {
  emailAddress?: { name?: string; address?: string };
}
interface GraphMessage {
  id: string;
  from?: GraphAddress;
  toRecipients?: GraphAddress[];
  ccRecipients?: GraphAddress[];
  subject?: string | null;
  receivedDateTime?: string;
  parentFolderId?: string;
  webLink?: string;
}

export const OUTLOOK_INFO: ProviderInfo = {
  id: "outlook",
  label: "Outlook.com and Hotmail",
  covers: "Personal Microsoft accounts (Outlook.com, Hotmail, Live, MSN), through the official Microsoft Graph API",
  origins: ["https://graph.microsoft.com/*", "https://login.microsoftonline.com/*"],
  permissions: [
    {
      name: "Read and write your mail (Mail.ReadWrite)",
      why: "This is the smallest permission Microsoft offers for moving messages. It does not allow sending email.",
    },
    { name: "View your basic profile", why: "To show which account is connected." },
    { name: "Maintain access", why: "So checks can continue while the browser is open without asking you to sign in every hour." },
    { name: "Connect to graph.microsoft.com and login.microsoftonline.com", why: "To sign in, read message headers and move messages." },
  ],
  limits: [
    "Work and school accounts are not supported in this version.",
    "Aliases are matched when they appear in To or Cc. Bcc is not visible.",
    "Moving to Junk Email does not add the sender to Outlook’s own blocked list.",
    "You may be asked to sign in again after restarting the browser.",
    "Outlook.com permanently removes Junk Email after 10 to 30 days and Deleted Items after about 30. Undo cannot work after that.",
  ],
  folders: { spam: "Junk Email", trash: "Deleted Items" },
  accessPage: "https://account.live.com/consent/Manage",
};

export class OutlookProvider implements MailProvider {
  readonly info = OUTLOOK_INFO;
  private readonly folderIds = new Map<string, string>();

  constructor(
    private readonly auth: OutlookAuth,
    private readonly fetch: Fetch,
    readonly configured: boolean,
    private readonly sleep?: (ms: number) => Promise<void>,
  ) {}

  private for(account: Account): ApiOptions {
    return {
      fetch: this.fetch,
      getToken: (rejected) => this.auth.getToken(account.address, rejected),
      // Without this header a message's ID changes when it moves, and undo could not find it.
      headers: { Prefer: 'IdType="ImmutableId"' },
      service: "Outlook",
      ...(this.sleep ? { sleep: this.sleep } : {}),
    };
  }

  connect = () => this.auth.signIn();

  async disconnect(account: Account): Promise<{ revoked: boolean }> {
    await this.auth.signOut(account.address);
    // Microsoft has no revocation endpoint for personal accounts, so this is never claimed.
    return { revoked: false };
  }

  private async folderId(account: Account, name: string): Promise<string> {
    const key = `${account.id}/${name}`;
    const known = this.folderIds.get(key);
    if (known) return known;
    const { id } = await callApi<{ id: string }>(this.for(account), `${BASE}/mailFolders/${name}?$select=id`);
    this.folderIds.set(key, id);
    return id;
  }

  async listInbox(account: Account, options: ListOptions): Promise<ListResult> {
    const inbox = await this.folderId(account, "inbox");
    const filter =
      options.since === undefined ? "" : `&$filter=${encodeURIComponent(`receivedDateTime ge ${new Date(options.since).toISOString()}`)}`;
    const direction = options.order === "oldest" ? "asc" : "desc";
    let url: string | undefined = `${BASE}/mailFolders/inbox/messages?${SELECT}&$top=100&$orderby=receivedDateTime%20${direction}${filter}`;
    const messages: MessageSummary[] = [];
    for (let page = 0; url && page < MAX_PAGES; page++) {
      // Next-page links come from the response, so make sure the token only ever goes to Microsoft Graph.
      if (!url.startsWith(ORIGIN)) throw new AppError("provider", "Outlook returned an unexpected address, so checking stopped.");
      const data: { value?: GraphMessage[]; "@odata.nextLink"?: string } = await callApi(this.for(account), url);
      url = data["@odata.nextLink"];
      for (const raw of data.value ?? []) {
        if (options.skip?.(raw.id)) continue;
        if (messages.length >= options.limit) return { messages, truncated: true };
        messages.push(toSummary(raw, inbox));
      }
    }
    return { messages, truncated: url !== undefined };
  }

  async getMessage(account: Account, id: string): Promise<MessageSummary | null> {
    const inbox = await this.folderId(account, "inbox");
    try {
      return toSummary(await callApi<GraphMessage>(this.for(account), `${BASE}/messages/${encodeURIComponent(id)}?${SELECT}`), inbox);
    } catch (error) {
      if (error instanceof AppError && error.code === "not-found") return null;
      throw error;
    }
  }

  async move(account: Account, id: string, action: MoveAction): Promise<void> {
    await this.moveTo(account, id, FOLDER[action]);
  }

  async restore(account: Account, id: string, action: MoveAction, original: OriginalLocation): Promise<RestoreResult> {
    const current = await this.getMessage(account, id);
    if (!current) return "gone";
    if (current.original.folderId !== (await this.folderId(account, FOLDER[action]))) return "already-moved";
    try {
      await this.moveTo(account, id, original.folderId ?? "inbox");
    } catch (error) {
      // The original folder may have been deleted.
      if (!(error instanceof AppError && error.code === "not-found")) throw error;
      await this.moveTo(account, id, "inbox");
    }
    return "restored";
  }

  private moveTo(account: Account, id: string, destinationId: string): Promise<unknown> {
    return callApi(this.for(account), `${BASE}/messages/${encodeURIComponent(id)}/move`, {
      method: "POST",
      body: { destinationId },
    });
  }
}

function toSummary(raw: GraphMessage, inboxId: string): MessageSummary {
  const address = (a?: GraphAddress) => normaliseAddress(a?.emailAddress?.address ?? "") ?? "";
  const recipients = [...(raw.toRecipients ?? []), ...(raw.ccRecipients ?? [])].map(address).filter(Boolean);
  return {
    id: raw.id,
    from: address(raw.from),
    fromName: raw.from?.emailAddress?.name ?? "",
    recipients: [...new Set(recipients)],
    subject: raw.subject ?? "",
    receivedAt: Date.parse(raw.receivedDateTime ?? "") || 0,
    inInbox: raw.parentFolderId === inboxId,
    original: raw.parentFolderId ? { folderId: raw.parentFolderId } : {},
    ...(raw.webLink?.startsWith("https://outlook.") ? { link: raw.webLink } : {}),
  };
}
