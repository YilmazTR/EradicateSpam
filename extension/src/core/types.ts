/** Shared data models. Everything here is plain JSON so it can live in chrome.storage. */

export type RuleField = "sender" | "domain" | "recipient" | "subject";
/** "subdomains" applies to domains only: the domain itself plus anything below it. */
export type MatchKind = "exact" | "contains" | "subdomains";
export type MoveAction = "spam" | "trash";
export type RuleAction = "review" | MoveAction;

export interface RuleDraft {
  field: RuleField;
  match: MatchKind;
  value: string;
  action: RuleAction;
}

export interface Rule extends RuleDraft {
  id: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export type ProviderId = "gmail" | "outlook" | "sample";

export interface Account {
  id: string;
  provider: ProviderId;
  address: string;
  connectedAt: number;
  /** The user agreed to automatic actions for this particular account. */
  automationAllowed: boolean;
  /** When automatic actions were switched on. Older mail is never touched automatically. */
  automationSince?: number;
  /** Mail received before this has already been checked. */
  watermark: number;
  lastCheckedAt?: number;
  problem?: { code: ErrorCode; message: string };
}

/** What a provider needs in order to put a message back where it was. */
export interface OriginalLocation {
  labels?: string[];
  folderId?: string;
}

/** Headers only. Message bodies are never requested. */
export interface MessageSummary {
  id: string;
  from: string;
  fromName: string;
  recipients: string[];
  subject: string;
  receivedAt: number;
  inInbox: boolean;
  original: OriginalLocation;
  link?: string;
}

export type ActivityStatus =
  | "needs-review"
  | "kept"
  | "moving"
  | "moved"
  | "unconfirmed"
  | "failed"
  | "restored"
  | "unrecoverable";

export interface ActivityEntry {
  id: string;
  accountId: string;
  messageId: string;
  from: string;
  recipients: string[];
  subject: string;
  receivedAt: number;
  link?: string;
  /** A copy of the rule, so the log still makes sense after the rule changes. */
  rule: RuleDraft & { id: string };
  action: RuleAction;
  status: ActivityStatus;
  mode: "automatic" | "manual";
  at: number;
  updatedAt: number;
  original: OriginalLocation;
  note?: string;
}

export interface Settings {
  automationEnabled: boolean;
  pausedReason?: string;
  checkEveryMinutes: number;
  maxPerRun: number;
  maxPerDay: number;
  retentionDays: number;
  notifications: boolean;
  /** Addresses or domains that no rule may act on. */
  protectedSenders: string[];
  onboarded: boolean;
}

export type ErrorCode =
  | "auth"
  | "permission"
  | "not-configured"
  | "cancelled"
  | "rate-limited"
  | "not-found"
  | "network"
  | "provider"
  | "invalid"
  | "confirmation"
  | "limit";

/** Messages are shown to users, so they must never contain tokens or message content. */
export class AppError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message);
    this.name = "AppError";
  }
}
