import { domainOf, fold } from "./text";
import type { MessageSummary, Rule, RuleAction, RuleDraft } from "./types";

type Matchable = Pick<MessageSummary, "from" | "recipients" | "subject">;

export function domainMatches(domain: string, rule: string, subdomains: boolean): boolean {
  return domain === rule || (subdomains && domain.endsWith(`.${rule}`));
}

export function matchesRule(rule: RuleDraft, message: Matchable): boolean {
  switch (rule.field) {
    case "sender":
      if (!message.from) return false;
      return rule.match === "exact" ? message.from === rule.value : fold(message.from).includes(rule.value);
    case "domain":
      if (!message.from) return false;
      return domainMatches(domainOf(message.from), rule.value, rule.match === "subdomains");
    case "recipient":
      return message.recipients.some((r) => (rule.match === "exact" ? r === rule.value : fold(r).includes(rule.value)));
    case "subject": {
      const subject = fold(message.subject);
      return rule.match === "exact" ? subject === rule.value : subject.includes(rule.value);
    }
  }
}

/** Lower is gentler. When several rules match, the gentlest action is used. */
const SEVERITY: Record<RuleAction, number> = { review: 0, spam: 1, trash: 2 };
const SPECIFICITY = { sender: 0, recipient: 1, domain: 2, subject: 3 } as const;

export interface Decision {
  rule: Rule;
  action: RuleAction;
  /** Number of other rules that also matched. */
  others: number;
}

export function isProtected(from: string, protectedSenders: string[]): boolean {
  return protectedSenders.some((p) => (p.includes("@") ? p === from : domainMatches(domainOf(from), p, true)));
}

/** Chooses one outcome for a message, or null if nothing should happen. */
export function decide(rules: Rule[], message: Matchable, protectedSenders: string[]): Decision | null {
  if (!message.from && !message.recipients.length && !message.subject) return null;
  if (isProtected(message.from, protectedSenders)) return null;
  const hits = rules.filter((r) => matchesRule(r, message));
  hits.sort(
    (a, b) =>
      SEVERITY[a.action] - SEVERITY[b.action] ||
      SPECIFICITY[a.field] - SPECIFICITY[b.field] ||
      a.createdAt - b.createdAt,
  );
  const rule = hits[0];
  return rule ? { rule, action: rule.action, others: hits.length - 1 } : null;
}
