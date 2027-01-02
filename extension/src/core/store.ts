import { parseRule } from "./rules";
import { normaliseAddress, normaliseDomain } from "./text";
import type { Account, ActivityEntry, ActivityStatus, Rule, Settings } from "./types";

/** The small part of chrome.storage.StorageArea that the app uses. */
export interface KeyValue {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  clear(): Promise<void>;
}

export const DEFAULT_SETTINGS: Settings = {
  automationEnabled: false,
  checkEveryMinutes: 5,
  maxPerRun: 25,
  maxPerDay: 100,
  retentionDays: 30,
  notifications: false,
  protectedSenders: [],
  onboarded: false,
};

export const SETTING_RANGES = {
  checkEveryMinutes: [1, 60],
  maxPerRun: [1, 100],
  maxPerDay: [1, 500],
  retentionDays: [7, 90],
} as const;

export const MAX_ACTIVITY = 2000;
const MAX_KEYS = 5000;
const DAY = 86_400_000;

const STATUSES: ActivityStatus[] = [
  "needs-review", "kept", "moving", "moved", "unconfirmed", "failed", "restored", "unrecoverable",
];

export function parseProtected(input: string): string | null {
  return input.includes("@") && !input.trim().startsWith("@") ? normaliseAddress(input) : normaliseDomain(input);
}

/** Fills gaps and clamps out-of-range values, so damaged settings can never loosen a limit. */
export function parseSettings(data: unknown): Settings {
  const input = (typeof data === "object" && data !== null ? data : {}) as Partial<Settings>;
  const number = (key: keyof typeof SETTING_RANGES): number => {
    const [min, max] = SETTING_RANGES[key];
    const value = input[key];
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, Math.round(value)))
      : DEFAULT_SETTINGS[key];
  };
  const settings: Settings = {
    automationEnabled: input.automationEnabled === true,
    checkEveryMinutes: number("checkEveryMinutes"),
    maxPerRun: number("maxPerRun"),
    maxPerDay: number("maxPerDay"),
    retentionDays: number("retentionDays"),
    notifications: input.notifications === true,
    protectedSenders: Array.isArray(input.protectedSenders)
      ? [...new Set(input.protectedSenders.flatMap((p) => (typeof p === "string" ? (parseProtected(p) ?? []) : [])))]
      : [],
    onboarded: input.onboarded === true,
  };
  if (typeof input.pausedReason === "string") settings.pausedReason = input.pausedReason;
  return settings;
}

export function parseActivity(data: unknown): ActivityEntry | null {
  if (typeof data !== "object" || data === null) return null;
  const e = data as ActivityEntry;
  const strings = [e.id, e.accountId, e.messageId, e.from, e.subject];
  if (strings.some((s) => typeof s !== "string") || !e.id || !e.messageId) return null;
  if (!STATUSES.includes(e.status) || !["review", "spam", "trash"].includes(e.action)) return null;
  if (!Array.isArray(e.recipients) || ![e.at, e.updatedAt, e.receivedAt].every(Number.isFinite)) return null;
  if (typeof e.rule?.value !== "string" || typeof e.original !== "object" || e.original === null) return null;
  return e;
}

/** Typed access to saved data. The background worker is the only writer. */
export class Store {
  constructor(private readonly area: KeyValue) {}

  private async list<T>(key: string, parse: (item: unknown) => T | null): Promise<T[]> {
    const value = (await this.area.get(key))[key];
    return Array.isArray(value) ? value.flatMap((item) => parse(item) ?? []) : [];
  }

  rules = (): Promise<Rule[]> => this.list("rules", parseRule);
  saveRules = (rules: Rule[]) => this.area.set({ rules });

  accounts = (): Promise<Account[]> =>
    this.list("accounts", (item) => {
      const a = item as Account;
      return a && typeof a.id === "string" && typeof a.address === "string" && Number.isFinite(a.watermark) ? a : null;
    });
  saveAccounts = (accounts: Account[]) => this.area.set({ accounts });

  async updateAccount(id: string, change: Partial<Account>): Promise<void> {
    await this.saveAccounts((await this.accounts()).map((a) => (a.id === id ? { ...a, ...change } : a)));
  }

  async settings(): Promise<Settings> {
    return parseSettings((await this.area.get("settings"))["settings"]);
  }
  async updateSettings(change: Partial<Settings>): Promise<Settings> {
    const settings = parseSettings({ ...(await this.settings()), ...change });
    await this.area.set({ settings });
    return settings;
  }

  /** Newest first. */
  activity = (): Promise<ActivityEntry[]> => this.list("activity", parseActivity);
  saveActivity = (activity: ActivityEntry[]) => this.area.set({ activity: activity.slice(0, MAX_ACTIVITY) });

  async putActivity(entry: ActivityEntry): Promise<void> {
    const all = await this.activity();
    const index = all.findIndex((e) => e.id === entry.id);
    if (index >= 0) all[index] = entry;
    else all.unshift(entry);
    await this.saveActivity(all);
  }

  async pruneActivity(now: number): Promise<void> {
    const { retentionDays } = await this.settings();
    const all = await this.activity();
    const kept = all.filter((e) => e.updatedAt > now - retentionDays * DAY);
    if (kept.length !== all.length) await this.saveActivity(kept);
  }

  /** `handled`: already checked by automation. `exempt`: the user kept or restored it, so never act on it again. */
  async keys(name: "handled" | "exempt"): Promise<Set<string>> {
    return new Set(await this.list(name, (k) => (typeof k === "string" ? k : null)));
  }
  async addKeys(name: "handled" | "exempt", keys: string[]): Promise<void> {
    if (!keys.length) return;
    const all = await this.keys(name);
    for (const k of keys) {
      all.delete(k);
      all.add(k);
    }
    await this.area.set({ [name]: [...all].slice(-MAX_KEYS) });
  }

  async forgetAccountKeys(accountId: string): Promise<void> {
    for (const name of ["handled", "exempt"] as const) {
      const kept = [...(await this.keys(name))].filter((k) => !k.startsWith(`${accountId}|`));
      await this.area.set({ [name]: kept });
    }
  }

  /** Times of automatic moves in the last 24 hours. Kept apart from the log so clearing it cannot reset the limit. */
  async recentMoves(now: number): Promise<number[]> {
    return (await this.list("moveTimes", (t) => (typeof t === "number" ? t : null))).filter((t) => t > now - DAY);
  }
  async addMove(now: number): Promise<void> {
    await this.area.set({ moveTimes: [...(await this.recentMoves(now)), now] });
  }

  eraseAll = () => this.area.clear();
}
