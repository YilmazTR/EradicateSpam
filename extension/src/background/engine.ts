import { findConflicts } from "../core/conflicts";
import { decide, isProtected, matchesRule } from "../core/matcher";
import { ACTION_TEXT, describeRule, MAX_RULES, validateDraft } from "../core/rules";
import { parseProtected, type Store } from "../core/store";
import { domainOf } from "../core/text";
import {
  AppError, type Account, type ActivityEntry, type MessageSummary, type MoveAction, type ProviderId,
  type Rule, type RuleAction, type RuleDraft, type Settings,
} from "../core/types";
import type { MailProvider } from "../providers/types";

/** Most inbox messages read by one test, sender scan or automatic check. */
export const SCAN_LIMIT = 200;
export const MAX_UNDO = 50;
/** Mail can arrive slightly out of order, so each check looks back a little. */
const OVERLAP = 10 * 60_000;

export interface EngineDeps {
  store: Store;
  providers: Record<ProviderId, MailProvider>;
  /** Whether the user has allowed contact with the provider's web addresses. */
  hasAccess(provider: ProviderId): Promise<boolean>;
  notify(title: string, text: string): void;
  now?: () => number;
  id?: () => string;
}

export interface PreviewMatch {
  messageId: string;
  from: string;
  fromName: string;
  subject: string;
  receivedAt: number;
  /** What would happen, or null when the message would be skipped. */
  action: RuleAction | null;
  reason?: string;
}
export interface Preview {
  scanned: number;
  truncated: boolean;
  matches: PreviewMatch[];
}
export interface Counts {
  moved: number;
  review: number;
  skipped: number;
  failed: number;
}
export interface SenderGroup {
  address: string;
  name: string;
  domain: string;
  count: number;
  subjects: string[];
}

const keyOf = (accountId: string, messageId: string) => `${accountId}|${messageId}`;

/** Runs tasks one at a time. */
function queue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const result = tail.then(task, task);
    tail = result.catch(() => undefined);
    return result;
  };
}

/** All rules about consent, limits and recovery are enforced here, not in the interface. */
export class Engine {
  /** Mailbox work and the activity log. */
  private readonly mail = queue();
  /** Rules and settings. Separate, so pausing takes effect even while a check is running. */
  private readonly config = queue();
  private readonly now: () => number;
  private readonly id: () => string;

  constructor(private readonly deps: EngineDeps) {
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? (() => crypto.randomUUID());
  }

  private get store() {
    return this.deps.store;
  }

  /** If the browser stopped in the middle of a move, we cannot know whether it finished. Say so, and allow undo. */
  recover = () =>
    this.mail(async () => {
      const all = await this.store.activity();
      if (!all.some((e) => e.status === "moving")) return;
      await this.store.saveActivity(
        all.map((e) =>
          e.status === "moving"
            ? { ...e, status: "unconfirmed", note: "The browser closed during this move, so it may or may not have finished." }
            : e,
        ),
      );
    });

  // Accounts

  private async open(account: Account): Promise<MailProvider> {
    const provider = this.deps.providers[account.provider];
    if (!(await this.deps.hasAccess(account.provider))) {
      throw new AppError("permission", `Chrome no longer allows EradicateSpam to contact ${provider.info.label}. Reconnect the account to allow it.`);
    }
    return provider;
  }

  private async account(id: string): Promise<Account> {
    const account = (await this.store.accounts()).find((a) => a.id === id);
    if (!account) throw new AppError("invalid", "That account is not connected.");
    return account;
  }

  connect = ({ provider: providerId }: { provider: ProviderId }) =>
    this.mail(async (): Promise<Account> => {
      const provider = this.deps.providers[providerId];
      if (!provider) throw new AppError("invalid", "Unknown email service.");
      if (!provider.configured) {
        throw new AppError("not-configured", `This build is not set up for ${provider.info.label} yet. The README explains how to add a client ID.`);
      }
      if (!(await this.deps.hasAccess(providerId))) {
        throw new AppError("permission", `Chrome was not given permission to contact ${provider.info.label}. Nothing was connected.`);
      }
      const accounts = await this.store.accounts();
      const sole = providerId === "outlook" ? undefined : accounts.find((a) => a.provider === providerId);
      const address = await provider.connect();
      if (sole && sole.address !== address) {
        throw new AppError("invalid", `Only one ${provider.info.label} account can be connected at a time. Disconnect ${sole.address} first.`);
      }
      const id = `${providerId}:${address}`;
      const existing = accounts.find((a) => a.id === id);
      const now = this.now();
      const account: Account = existing
        ? { ...existing }
        : { id, provider: providerId, address, connectedAt: now, automationAllowed: false, watermark: now };
      delete account.problem;
      await this.store.saveAccounts([...accounts.filter((a) => a.id !== id), account]);
      return account;
    });

  disconnect = ({ accountId, eraseActivity }: { accountId: string; eraseActivity: boolean }) =>
    this.mail(async (): Promise<{ revoked: boolean }> => {
      const account = await this.account(accountId);
      let revoked = false;
      try {
        ({ revoked } = await this.deps.providers[account.provider].disconnect(account));
      } finally {
        await this.store.saveAccounts((await this.store.accounts()).filter((a) => a.id !== accountId));
        await this.store.forgetAccountKeys(accountId);
        if (eraseActivity) {
          await this.store.saveActivity((await this.store.activity()).filter((e) => e.accountId !== accountId));
        }
      }
      return { revoked };
    });

  // Rules

  private async ownAddresses() {
    return (await this.store.accounts()).map((a) => a.address);
  }

  saveRule = ({ draft, id, enable, confirmed }: { draft: RuleDraft; id?: string; enable: boolean; confirmed: boolean }) =>
    this.config(async (): Promise<Rule> => {
      const rules = await this.store.rules();
      const checked = validateDraft(draft, await this.ownAddresses());
      if (!checked.draft) throw new AppError("invalid", checked.errors.join(" "));
      const existing = id ? rules.find((r) => r.id === id) : undefined;
      if (id && !existing) throw new AppError("invalid", "That rule no longer exists.");
      if (!existing && rules.length >= MAX_RULES) throw new AppError("limit", `You can have up to ${MAX_RULES} rules.`);
      const duplicate = findConflicts(checked.draft, rules, id).find((f) => f.kind === "duplicate");
      if (duplicate) throw new AppError("invalid", duplicate.message);
      if (enable) this.requireConsent(checked.draft, checked.warnings, confirmed);
      const now = this.now();
      const rule: Rule = {
        ...checked.draft, id: existing?.id ?? this.id(), enabled: enable, createdAt: existing?.createdAt ?? now, updatedAt: now,
      };
      await this.store.saveRules(existing ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
      return rule;
    });

  private requireConsent(draft: RuleDraft, warnings: string[], confirmed: boolean) {
    if (!confirmed && (draft.action !== "review" || warnings.length)) {
      throw new AppError("confirmation", "Confirm this rule before turning it on.");
    }
  }

  setRuleEnabled = ({ id, enabled, confirmed }: { id: string; enabled: boolean; confirmed: boolean }) =>
    this.config(async () => {
      const rules = await this.store.rules();
      const rule = rules.find((r) => r.id === id);
      if (!rule) throw new AppError("invalid", "That rule no longer exists.");
      if (enabled) this.requireConsent(rule, validateDraft(rule, await this.ownAddresses()).warnings, confirmed);
      await this.store.saveRules(rules.map((r) => (r.id === id ? { ...r, enabled, updatedAt: this.now() } : r)));
    });

  deleteRule = ({ id }: { id: string }) =>
    this.config(async () => this.store.saveRules((await this.store.rules()).filter((r) => r.id !== id)));

  // Settings

  updateSettings = (change: Partial<Settings>) =>
    this.config(async () => {
      if ("automationEnabled" in change || "pausedReason" in change) {
        throw new AppError("confirmation", "Automation has its own switch.");
      }
      if (change.protectedSenders?.some((p) => !parseProtected(p))) {
        throw new AppError("invalid", "Enter an email address or a domain such as example.com.");
      }
      return this.store.updateSettings(change);
    });

  disableAutomation = () =>
    this.config(async () => this.store.updateSettings({ automationEnabled: false, pausedReason: undefined }));

  /** `accountIds` are exactly the accounts the user saw and agreed to. */
  enableAutomation = ({ accountIds, confirmed }: { accountIds: string[]; confirmed: boolean }) =>
    this.mail(async () => {
      if (!confirmed) throw new AppError("confirmation", "Confirm before turning on automatic actions.");
      const accounts = await this.store.accounts();
      if (!accounts.some((a) => accountIds.includes(a.id))) {
        throw new AppError("invalid", "Connect an account before turning on automatic actions.");
      }
      const now = this.now();
      const wasOn = (await this.store.settings()).automationEnabled;
      await this.store.saveAccounts(
        accounts.map((a) => {
          if (!accountIds.includes(a.id)) return { ...a, automationAllowed: false };
          return wasOn && a.automationAllowed ? a : { ...a, automationAllowed: true, automationSince: now, watermark: now };
        }),
      );
      await this.config(() => this.store.updateSettings({ automationEnabled: true, pausedReason: undefined }));
    });

  clearActivity = () => this.mail(() => this.store.saveActivity([]));

  /** Signs out everywhere, then removes everything saved on this device. */
  eraseAll = () =>
    this.mail(async () => {
      for (const account of await this.store.accounts()) {
        await this.deps.providers[account.provider].disconnect(account).catch(() => undefined);
      }
      await this.config(() => this.store.eraseAll());
    });

  // Looking without touching

  preview = ({ accountId, draft, ruleId }: { accountId: string; draft?: RuleDraft; ruleId?: string }) =>
    this.mail(async (): Promise<Preview> => {
      const account = await this.account(accountId);
      const saved = await this.store.rules();
      const rule = ruleId ? saved.find((r) => r.id === ruleId) : await this.asRule(draft);
      if (!rule) throw new AppError("invalid", "That rule no longer exists.");
      const provider = await this.open(account);
      const { messages, truncated } = await this.report(account, () =>
        provider.listInbox(account, { order: "newest", limit: SCAN_LIMIT }),
      );
      const context = await this.context(account, rule);
      return {
        scanned: messages.length,
        truncated,
        matches: messages.filter((m) => matchesRule(rule, m)).map((m) => {
          const { action, reason } = context(m);
          return {
            messageId: m.id, from: m.from, fromName: m.fromName, subject: m.subject, receivedAt: m.receivedAt, action,
            ...(reason ? { reason } : {}),
          };
        }),
      };
    });

  private async asRule(draft?: RuleDraft): Promise<Rule | undefined> {
    if (!draft) return undefined;
    const checked = validateDraft(draft, await this.ownAddresses());
    if (!checked.draft) throw new AppError("invalid", checked.errors.join(" "));
    return { ...checked.draft, id: "draft", enabled: true, createdAt: this.now(), updatedAt: this.now() };
  }

  /** Explains what would happen to a message if `candidate` were on, alongside the rules already on. */
  private async context(account: Account, candidate: Rule) {
    const settings = await this.store.settings();
    const exempt = await this.store.keys("exempt");
    const rules = [...(await this.store.rules()).filter((r) => r.enabled && r.id !== candidate.id), candidate];
    const safe = [...settings.protectedSenders, account.address];
    return (m: MessageSummary): { action: RuleAction | null; rule?: Rule; reason?: string } => {
      if (exempt.has(keyOf(account.id, m.id))) return { action: null, reason: "You kept or restored this message" };
      if (isProtected(m.from, safe)) return { action: null, reason: "Protected sender" };
      const decision = decide(rules, m, safe);
      if (!decision) return { action: null };
      const other = decision.rule.id !== candidate.id;
      return { action: decision.action, rule: decision.rule, ...(other ? { reason: `Decided by: ${describeRule(decision.rule)}` } : {}) };
    };
  }

  scanSenders = ({ accountId }: { accountId: string }) =>
    this.mail(async (): Promise<{ scanned: number; truncated: boolean; senders: SenderGroup[] }> => {
      const account = await this.account(accountId);
      const provider = await this.open(account);
      const { messages, truncated } = await this.report(account, () =>
        provider.listInbox(account, { order: "newest", limit: SCAN_LIMIT }),
      );
      const groups = new Map<string, SenderGroup>();
      for (const m of messages) {
        if (!m.from || m.from === account.address) continue;
        const group = groups.get(m.from) ?? { address: m.from, name: m.fromName, domain: domainOf(m.from), count: 0, subjects: [] };
        group.count++;
        if (group.subjects.length < 2) group.subjects.push(m.subject);
        groups.set(m.from, group);
      }
      return { scanned: messages.length, truncated, senders: [...groups.values()].sort((a, b) => b.count - a.count) };
    });

  // Acting

  /** Applies a saved rule to messages the user has just seen in a test. Each message is re-checked first. */
  applyRule = ({ accountId, ruleId, messageIds, confirmed }: { accountId: string; ruleId: string; messageIds: string[]; confirmed: boolean }) =>
    this.mail(async (): Promise<Counts> => {
      if (!confirmed) throw new AppError("confirmation", "Confirm before applying a rule to existing messages.");
      const { maxPerRun } = await this.store.settings();
      if (messageIds.length > maxPerRun) {
        throw new AppError("limit", `Up to ${maxPerRun} messages can be handled at once. Select fewer, or change the limit in Settings.`);
      }
      const account = await this.account(accountId);
      const rule = (await this.store.rules()).find((r) => r.id === ruleId);
      if (!rule) throw new AppError("invalid", "That rule no longer exists.");
      const provider = await this.open(account);
      const context = await this.context(account, rule);
      const counts: Counts = { moved: 0, review: 0, skipped: 0, failed: 0 };
      for (const id of new Set(messageIds)) {
        const message = await this.report(account, () => provider.getMessage(account, id));
        if (!message?.inInbox || !matchesRule(rule, message)) {
          counts.skipped++;
          continue;
        }
        const { action, rule: winner } = context(message);
        if (!action || !winner) counts.skipped++;
        else if (action === "review") {
          await this.log(account, message, winner, "review", "manual", "needs-review");
          counts.review++;
        } else counts[await this.perform(provider, account, message, winner, action, "manual")]++;
      }
      return counts;
    });

  /** Settles a message that is waiting for review. */
  resolveReview = ({ entryId, decision }: { entryId: string; decision: MoveAction | "keep" }) =>
    this.mail(async () => {
      const entry = (await this.store.activity()).find((e) => e.id === entryId);
      if (entry?.status !== "needs-review") throw new AppError("invalid", "That message has already been dealt with.");
      if (decision === "keep") {
        await this.store.addKeys("exempt", [keyOf(entry.accountId, entry.messageId)]);
        await this.store.putActivity({ ...entry, status: "kept", updatedAt: this.now() });
        return;
      }
      const account = await this.account(entry.accountId);
      const provider = await this.open(account);
      const message = await this.report(account, () => provider.getMessage(account, entry.messageId));
      if (!message?.inInbox) {
        await this.store.putActivity({
          ...entry, status: "kept", updatedAt: this.now(), note: "It had already left the inbox, so nothing was changed.",
        });
        return;
      }
      const rule = { ...entry.rule, enabled: true, createdAt: 0, updatedAt: 0 };
      await this.perform(provider, account, message, rule, decision, "manual", true);
    });

  undo = ({ entryIds }: { entryIds: string[] }) =>
    this.mail(async (): Promise<{ restored: number; alreadyMoved: number; gone: number; failed: number }> => {
      if (entryIds.length > MAX_UNDO) throw new AppError("limit", `Up to ${MAX_UNDO} messages can be restored at once.`);
      const result = { restored: 0, alreadyMoved: 0, gone: 0, failed: 0 };
      let firstError: unknown;
      for (const id of entryIds) {
        const entry = (await this.store.activity()).find((e) => e.id === id);
        if (!entry || entry.action === "review" || !["moved", "unconfirmed"].includes(entry.status)) continue;
        // Recorded first, so automation can never take the message straight back out of the inbox.
        await this.store.addKeys("exempt", [keyOf(entry.accountId, entry.messageId)]);
        try {
          const account = await this.account(entry.accountId);
          const provider = await this.open(account);
          const outcome = await this.report(account, () =>
            provider.restore(account, entry.messageId, entry.action as MoveAction, entry.original),
          );
          const { note: _, ...rest } = entry;
          const at = this.now();
          if (outcome === "gone") {
            result.gone++;
            await this.store.putActivity({ ...rest, status: "unrecoverable", updatedAt: at, note: "The message is no longer in the mailbox, so it cannot be restored." });
          } else if (outcome === "already-moved") {
            result.alreadyMoved++;
            await this.store.putActivity({ ...rest, status: "restored", updatedAt: at, note: "It was no longer in Spam or Trash, so it was left where it is." });
          } else {
            result.restored++;
            await this.store.putActivity({ ...rest, status: "restored", updatedAt: at });
          }
        } catch (error) {
          result.failed++;
          firstError ??= error;
        }
      }
      if (firstError && entryIds.length === result.failed) throw firstError;
      return result;
    });

  private async log(
    account: Account, message: MessageSummary, rule: Rule, action: RuleAction,
    mode: ActivityEntry["mode"], status: ActivityEntry["status"], note?: string,
  ): Promise<ActivityEntry> {
    const open = ["needs-review", "failed", "unconfirmed", "moving"];
    const previous = (await this.store.activity()).find(
      (e) => e.accountId === account.id && e.messageId === message.id && open.includes(e.status),
    );
    const now = this.now();
    const entry: ActivityEntry = {
      id: previous?.id ?? this.id(), accountId: account.id, messageId: message.id,
      from: message.from, recipients: message.recipients, subject: message.subject, receivedAt: message.receivedAt,
      rule: { id: rule.id, field: rule.field, match: rule.match, value: rule.value, action: rule.action },
      action, status, mode, at: now, updatedAt: now, original: message.original,
      ...(message.link ? { link: message.link } : {}),
      ...(note ? { note } : {}),
    };
    await this.store.putActivity(entry);
    return entry;
  }

  /** Moves one message. The undo information is saved before the provider is asked to do anything. */
  private async perform(
    provider: MailProvider, account: Account, message: MessageSummary, rule: Rule,
    action: MoveAction, mode: ActivityEntry["mode"], rethrow = false,
  ): Promise<"moved" | "failed"> {
    const entry = await this.log(account, message, rule, action, mode, "moving");
    if (mode === "automatic") await this.store.addMove(this.now());
    try {
      await this.report(account, () => provider.move(account, message.id, action));
      await this.store.putActivity({ ...entry, status: "moved", updatedAt: this.now() });
      return "moved";
    } catch (error) {
      const known = error instanceof AppError;
      const unclear = !known || error.code === "network";
      await this.store.putActivity({
        ...entry,
        status: unclear ? "unconfirmed" : "failed",
        updatedAt: this.now(),
        note: unclear ? "The connection dropped, so this may or may not have moved." : error.message,
      });
      if (rethrow || (known && STOPPING.has(error.code))) throw error;
      return "failed";
    }
  }

  /** Records account-level problems so the dashboard can show them, and clears them on success. */
  private async report<T>(account: Account, work: () => Promise<T>): Promise<T> {
    try {
      const result = await work();
      const saved = (await this.store.accounts()).find((a) => a.id === account.id);
      if (saved?.problem) await this.store.updateAccount(account.id, { problem: undefined });
      return result;
    } catch (error) {
      if (error instanceof AppError && STOPPING.has(error.code)) {
        await this.store.updateAccount(account.id, { problem: { code: error.code, message: error.message } });
      }
      throw error;
    }
  }

  // Automation

  /** One automatic check of every account the user has allowed. */
  runOnce = () =>
    this.mail(async () => {
      await this.store.pruneActivity(this.now());
      if (!(await this.store.settings()).automationEnabled) return;
      let moved = 0;
      let review = 0;
      for (const account of await this.store.accounts()) {
        if (!account.automationAllowed || account.automationSince === undefined) continue;
        try {
          const counts = await this.check(account, account.automationSince);
          moved += counts.moved;
          review += counts.review;
        } catch (error) {
          const problem = error instanceof AppError
            ? { code: error.code, message: error.message }
            : { code: "provider" as const, message: "Something unexpected went wrong while checking this account." };
          await this.store.updateAccount(account.id, { problem });
          if (!account.problem && ["auth", "permission"].includes(problem.code)) {
            this.deps.notify("An account needs attention", "Automatic checks have stopped for one account. Open EradicateSpam to reconnect it.");
          }
        }
        if (!(await this.store.settings()).automationEnabled) return;
      }
      if (moved || review) {
        this.deps.notify("EradicateSpam checked your inbox", `${moved} moved, ${review} waiting for review. You can undo moves in the log.`);
      }
    });

  private async check(account: Account, start: number): Promise<{ moved: number; review: number }> {
    const provider = await this.open(account);
    const began = this.now();
    const settings = await this.store.settings();
    const rules = (await this.store.rules()).filter((r) => r.enabled);
    if (!rules.length) {
      await this.store.updateAccount(account.id, { watermark: began, lastCheckedAt: began, problem: undefined });
      return { moved: 0, review: 0 };
    }
    const handled = await this.store.keys("handled");
    const exempt = await this.store.keys("exempt");
    const { messages, truncated } = await provider.listInbox(account, {
      since: Math.max(start, account.watermark - OVERLAP),
      order: "oldest",
      limit: SCAN_LIMIT,
      skip: (id) => handled.has(keyOf(account.id, id)) || exempt.has(keyOf(account.id, id)),
    });

    const safe = [...settings.protectedSenders, account.address];
    const settled: string[] = [];
    const planned: { message: MessageSummary; rule: Rule; action: RuleAction }[] = [];
    for (const message of messages) {
      const decision = message.inInbox && message.receivedAt >= start ? decide(rules, message, safe) : null;
      if (decision) planned.push({ message, rule: decision.rule, action: decision.action });
      else settled.push(keyOf(account.id, message.id));
    }
    await this.store.addKeys("handled", settled);

    const moves = planned.filter((p) => p.action !== "review").length;
    const used = (await this.store.recentMoves(began)).length;
    const overRun = moves > settings.maxPerRun;
    const overDay = used + moves > settings.maxPerDay;
    const hold = moves > 0 && (overRun || overDay);
    if (hold) {
      // An unusual number of matches more often means a bad rule than a burst of spam. Move nothing and ask.
      const reason = overRun
        ? `Automation was switched off because ${moves} messages matched in one check and your limit is ${settings.maxPerRun}. None of them were moved.`
        : `Automation was switched off because these moves would pass your limit of ${settings.maxPerDay} in 24 hours. None of them were moved.`;
      await this.config(() => this.store.updateSettings({ automationEnabled: false, pausedReason: reason }));
      this.deps.notify("Automation was switched off", "More messages matched than your safety limit allows. They are waiting for your review.");
    }

    let moved = 0;
    let review = 0;
    for (const { message, rule, action } of planned) {
      if (action === "review" || hold) {
        const note = hold && action !== "review" ? `Held by your safety limit. The rule would have used: ${ACTION_TEXT[action]}.` : undefined;
        await this.log(account, message, rule, "review", "automatic", "needs-review", note);
        review++;
      } else {
        // Re-read before every move, so pausing stops the rest of this check.
        const live = (await this.store.rules()).find((r) => r.id === rule.id);
        if (!(await this.store.settings()).automationEnabled) return { moved, review };
        if (!live?.enabled || live.updatedAt !== rule.updatedAt) continue;
        if ((await this.perform(provider, account, message, rule, action, "automatic")) === "moved") moved++;
      }
      await this.store.addKeys("handled", [keyOf(account.id, message.id)]);
    }

    const last = messages.at(-1)?.receivedAt ?? began;
    await this.store.updateAccount(account.id, {
      watermark: truncated ? Math.min(last, began) : began,
      lastCheckedAt: this.now(),
      problem: undefined,
    });
    return { moved, review };
  }
}

/** Errors that affect the whole account, so there is no point trying the next message. */
const STOPPING = new Set(["auth", "permission", "network", "rate-limited", "not-configured"]);
