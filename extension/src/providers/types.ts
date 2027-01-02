import type { Account, MessageSummary, MoveAction, OriginalLocation, ProviderId } from "../core/types";

export interface PermissionNote {
  name: string;
  why: string;
}

/** Shown to users, so it must only describe what the adapter really does. */
export interface ProviderInfo {
  id: ProviderId;
  label: string;
  covers: string;
  /** Web addresses the user must allow before the provider can be contacted. */
  origins: string[];
  permissions: PermissionNote[];
  limits: string[];
  /** What the provider calls the two folders. */
  folders: Record<MoveAction, string>;
  /** Where the user can remove access on the provider's own site. */
  accessPage?: string;
}

export interface ListOptions {
  /** Only messages received at or after this time. */
  since?: number;
  /** "oldest" lets automation work through a backlog in order. */
  order: "newest" | "oldest";
  limit: number;
  skip?: (messageId: string) => boolean;
}

export interface ListResult {
  messages: MessageSummary[];
  /** True if more messages were available than were returned. */
  truncated: boolean;
}

/** "already-moved": someone moved it since, so it was left alone. "gone": no longer in the mailbox. */
export type RestoreResult = "restored" | "already-moved" | "gone";

/**
 * Everything the app needs from an email service. To add a provider, implement this interface,
 * describe it in `info`, and register it in registry.ts. There is deliberately no delete method.
 */
export interface MailProvider {
  readonly info: ProviderInfo;
  /** False when this build has no OAuth client ID for the provider. */
  readonly configured: boolean;
  /** Shows the provider's own sign-in and consent screens. Returns the mailbox address. */
  connect(): Promise<string>;
  /** Forgets credentials. `revoked` is true only if the provider confirmed that access ended. */
  disconnect(account: Account): Promise<{ revoked: boolean }>;
  listInbox(account: Account, options: ListOptions): Promise<ListResult>;
  getMessage(account: Account, id: string): Promise<MessageSummary | null>;
  move(account: Account, id: string, action: MoveAction): Promise<void>;
  restore(account: Account, id: string, action: MoveAction, original: OriginalLocation): Promise<RestoreResult>;
}
