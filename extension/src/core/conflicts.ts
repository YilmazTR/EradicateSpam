import { domainMatches } from "./matcher";
import { ACTION_TEXT, describeRule } from "./rules";
import { domainOf } from "./text";
import type { Rule, RuleDraft } from "./types";

export interface Finding {
  kind: "duplicate" | "overlap" | "conflict";
  ruleId: string;
  message: string;
}

/** True when every message matched by `b` is certain to be matched by `a` as well. */
export function covers(a: RuleDraft, b: RuleDraft): boolean {
  if (a.field === b.field) {
    if (a.field === "domain") {
      if (a.match === "exact") return b.match === "exact" && a.value === b.value;
      return domainMatches(b.value, a.value, true);
    }
    return a.match === "contains" ? b.value.includes(a.value) : b.match === "exact" && a.value === b.value;
  }
  if (a.field === "domain" && b.field === "sender" && b.match === "exact") {
    return domainMatches(domainOf(b.value), a.value, a.match === "subdomains");
  }
  if (a.field === "sender" && a.match === "contains" && b.field === "domain") {
    return (b.match === "exact" ? `@${b.value}` : b.value).includes(a.value);
  }
  return false;
}

/** Explains how a rule relates to the existing ones. Pass `ignoreId` when editing. */
export function findConflicts(draft: RuleDraft, rules: Rule[], ignoreId?: string): Finding[] {
  const order = ["review", "spam", "trash"];
  const findings: Finding[] = [];
  for (const rule of rules) {
    if (rule.id === ignoreId) continue;
    const name = `${describeRule(rule)}${rule.enabled ? "" : " (paused)"}`;
    if (rule.field === draft.field && rule.match === draft.match && rule.value === draft.value) {
      findings.push({
        kind: "duplicate",
        ruleId: rule.id,
        message: `You already have this rule: ${name}. Edit that one instead.`,
      });
      continue;
    }
    const wider = covers(rule, draft);
    const narrower = !wider && covers(draft, rule);
    if (!wider && !narrower) continue;
    const relation = wider
      ? `Everything this rule matches is already matched by: ${name}.`
      : `This rule also matches everything in: ${name}.`;
    if (rule.action === draft.action) {
      findings.push({ kind: "overlap", ruleId: rule.id, message: `${relation} Both do the same thing, so one is enough.` });
    } else {
      const gentler = order.indexOf(rule.action) < order.indexOf(draft.action) ? rule.action : draft.action;
      findings.push({
        kind: "conflict",
        ruleId: rule.id,
        message: `${relation} Their actions differ. When both are on, the gentler one is used: ${ACTION_TEXT[gentler]}.`,
      });
    }
  }
  return findings;
}
