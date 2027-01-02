import { domainOf, fold, normaliseAddress, normaliseDomain } from "./text";
import type { MatchKind, Rule, RuleAction, RuleDraft, RuleField } from "./types";

export const MAX_RULES = 500;
const MAX_VALUE = 200;
const MIN_CONTAINS = 3;

export const FIELD_MATCHES: Record<RuleField, MatchKind[]> = {
  sender: ["exact", "contains"],
  domain: ["exact", "subdomains"],
  recipient: ["exact", "contains"],
  subject: ["contains", "exact"],
};

const ACTIONS: RuleAction[] = ["review", "spam", "trash"];

/** Endings that look like a domain but cover whole countries or sectors. Not exhaustive. */
const SHARED_SUFFIXES =
  /^(com|co|org|net|edu|gov|ac|gen|k12|bel|av|dr|web|info|biz|name|mil|gob|or|ne|go|gc|ns|on|qc|bc|ab)\.[a-z]{2}$/;

/** Domains used by many unrelated people. Blocking one is allowed but needs a second look. */
const SHARED_MAIL_DOMAINS = new Set(
  ("gmail.com googlemail.com outlook.com hotmail.com live.com msn.com yahoo.com ymail.com aol.com icloud.com " +
    "me.com mac.com proton.me protonmail.com gmx.com gmx.de gmx.net web.de mail.com zoho.com yandex.com " +
    "yandex.ru yandex.com.tr mail.ru fastmail.com hey.com hotmail.co.uk yahoo.co.uk hotmail.fr yahoo.ca").split(" "),
);

export interface Validation {
  /** Present only when there are no errors. Values are normalised. */
  draft?: RuleDraft;
  errors: string[];
  /** Broad-rule cautions. The user must acknowledge these before the rule can be turned on. */
  warnings: string[];
}

export function validateDraft(input: RuleDraft, ownAddresses: string[] = []): Validation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const fail = (message: string): Validation => ({ errors: [...errors, message], warnings });

  if (!FIELD_MATCHES[input.field]) return fail("Choose what the rule should look at.");
  if (!FIELD_MATCHES[input.field].includes(input.match)) return fail("Choose how the rule should match.");
  if (!ACTIONS.includes(input.action)) return fail("Choose what should happen to matching messages.");
  const raw = typeof input.value === "string" ? input.value.trim() : "";
  if (!raw) return fail("Enter something to match.");
  if (raw.length > MAX_VALUE) return fail(`Keep it under ${MAX_VALUE} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(raw)) return fail("Remove line breaks and hidden characters.");

  let value: string;
  if (input.field === "domain") {
    const domain = normaliseDomain(raw);
    if (!domain) {
      return fail("Enter a domain such as example.com, without https:// or an email address.");
    }
    if (SHARED_SUFFIXES.test(domain)) return fail(`${domain} covers many unrelated organisations. Enter a full domain.`);
    if (SHARED_MAIL_DOMAINS.has(domain)) {
      warnings.push(`${domain} is used by many unrelated people. This rule would match all of them.`);
    }
    if (ownAddresses.some((a) => domainOf(a) === domain)) {
      warnings.push(`${domain} is also the domain of your own connected account.`);
    }
    value = domain;
  } else if (input.field === "subject") {
    value = fold(raw);
    if (!/[\p{L}\p{N}]/u.test(value)) return fail("Include at least one letter or number.");
    if (input.match === "contains" && [...value].length < MIN_CONTAINS) {
      return fail(`Use at least ${MIN_CONTAINS} characters so the rule does not match almost everything.`);
    }
    if (input.match === "contains" && [...value].length < 5) {
      warnings.push("Short phrases can match ordinary messages. Test this rule first.");
    }
  } else if (input.match === "exact") {
    const address = normaliseAddress(raw);
    if (!address) return fail("Enter a full email address such as offers@example.com.");
    value = address;
  } else {
    value = fold(raw);
    if (/\s/.test(value)) return fail("Email addresses do not contain spaces.");
    if (value.replace(/[^\p{L}\p{N}]/gu, "").length < MIN_CONTAINS) {
      return fail(`Use at least ${MIN_CONTAINS} letters or numbers so the rule does not match almost everything.`);
    }
    if (/^\.?(com|net|org|edu|gov)$/.test(value.replace(/^@/, ""))) {
      return fail("That would match a large share of all email. Enter something more specific.");
    }
    const bare = value.replace(/^@/, "");
    if ([...SHARED_MAIL_DOMAINS].some((d) => d.includes(bare))) {
      warnings.push(`"${value}" appears in a widely used email service, so it could match many unrelated people.`);
    }
  }

  if (input.field === "recipient") {
    const hit = ownAddresses.find((a) => (input.match === "exact" ? a === value : a.includes(value)));
    if (hit) warnings.push(`This matches ${hit}, your main address, so it could catch nearly all of your email.`);
  }
  return { draft: { field: input.field, match: input.match, value, action: input.action }, errors, warnings };
}

/** Reads a stored rule defensively. Anything malformed is ignored instead of guessed at. */
export function parseRule(data: unknown): Rule | null {
  if (typeof data !== "object" || data === null) return null;
  const r = data as Rule;
  if (typeof r.id !== "string" || !r.id || typeof r.enabled !== "boolean") return null;
  if (!Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt)) return null;
  const { draft } = validateDraft(r);
  if (!draft || draft.value !== r.value) return null;
  return { ...draft, id: r.id, enabled: r.enabled, createdAt: r.createdAt, updatedAt: r.updatedAt };
}

const FIELD_TEXT: Record<RuleField, string> = {
  sender: "Sender",
  domain: "Domain",
  recipient: "Sent to",
  subject: "Subject",
};

export function describeRule(rule: RuleDraft): string {
  const how = rule.match === "exact" ? "is" : rule.match === "contains" ? "contains" : "is, or is under,";
  return `${FIELD_TEXT[rule.field]} ${how} “${rule.value}”`;
}

export const ACTION_TEXT: Record<RuleAction, string> = {
  review: "Mark for review",
  spam: "Move to Spam",
  trash: "Move to Trash",
};
