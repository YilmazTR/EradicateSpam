import { describe, expect, it } from "vitest";
import { covers, findConflicts } from "../../src/core/conflicts";
import { decide, matchesRule } from "../../src/core/matcher";
import { parseRule, validateDraft } from "../../src/core/rules";
import { parseActivity, parseSettings } from "../../src/core/store";
import { decodeWords, normaliseDomain, parseMailboxes } from "../../src/core/text";
import type { RuleDraft } from "../../src/core/types";
import { message, rule } from "./helpers";

const draft = (d: Partial<RuleDraft>): RuleDraft => ({ field: "sender", match: "exact", value: "", action: "review", ...d });

describe("matching", () => {
  it("matches senders exactly or by part", () => {
    const m = message({ from: "offers@shop.example" });
    expect(matchesRule(rule({ value: "offers@shop.example" }), m)).toBe(true);
    expect(matchesRule(rule({ value: "offer@shop.example" }), m)).toBe(false);
    expect(matchesRule(rule({ match: "contains", value: "offers@" }), m)).toBe(true);
  });

  it("does not confuse a domain with a look-alike", () => {
    const exact = rule({ field: "domain", value: "example.com" });
    const wide = rule({ field: "domain", match: "subdomains", value: "example.com" });
    const from = (from: string) => message({ from });
    expect(matchesRule(exact, from("x@example.com"))).toBe(true);
    expect(matchesRule(exact, from("x@mail.example.com"))).toBe(false);
    expect(matchesRule(wide, from("x@mail.example.com"))).toBe(true);
    for (const r of [exact, wide]) {
      expect(matchesRule(r, from("x@notexample.com"))).toBe(false);
      expect(matchesRule(r, from("x@example.com.evil.test"))).toBe(false);
    }
  });

  it("matches any recipient, including plus aliases", () => {
    const m = message({ recipients: ["other@x.example", "me+shop@home.example"] });
    expect(matchesRule(rule({ field: "recipient", value: "me+shop@home.example" }), m)).toBe(true);
    expect(matchesRule(rule({ field: "recipient", match: "contains", value: "+shop" }), m)).toBe(true);
    expect(matchesRule(rule({ field: "recipient", value: "me@home.example" }), m)).toBe(false);
  });

  it("ignores case, spacing and hidden characters in subjects, including Turkish i", () => {
    const value = validateDraft(draft({ field: "subject", match: "contains", value: "İNDİRİM fırsatı" })).draft!.value;
    const r = rule({ field: "subject", match: "contains", value });
    expect(matchesRule(r, message({ subject: "Büyük  indirim   FIRSATI!" }))).toBe(true);
    expect(matchesRule(r, message({ subject: "Büyük in\u200bdirim fırsatı" }))).toBe(true);
    expect(matchesRule(r, message({ subject: "indirim" }))).toBe(false);
  });

  it("treats rule text as text, never as a pattern", () => {
    expect(matchesRule(rule({ field: "subject", match: "contains", value: ".*" }), message({ subject: "anything" }))).toBe(false);
  });
});

describe("choosing an action", () => {
  it("uses the gentlest matching action", () => {
    const m = message({ from: "x@shop.example", subject: "Big sale" });
    const rules = [
      rule({ field: "subject", match: "contains", value: "sale", action: "trash" }),
      rule({ field: "domain", value: "shop.example", action: "spam" }),
    ];
    expect(decide(rules, m, [])).toMatchObject({ action: "spam", others: 1 });
    expect(decide([...rules, rule({ value: "x@shop.example", action: "review" })], m, [])?.action).toBe("review");
  });

  it("never acts on protected senders", () => {
    const m = message({ from: "mum@family.example" });
    const rules = [rule({ value: "mum@family.example", action: "trash" })];
    expect(decide(rules, m, ["mum@family.example"])).toBeNull();
    expect(decide(rules, m, ["family.example"])).toBeNull();
    expect(decide(rules, m, ["amily.example"])).not.toBeNull();
  });

  it("ignores messages with nothing to match", () => {
    expect(decide([rule({})], message({ from: "", recipients: [], subject: "" }), [])).toBeNull();
  });
});

describe("validation", () => {
  const errors = (d: Partial<RuleDraft>) => validateDraft(draft(d)).errors.length;
  it.each([
    [{ value: "" }], [{ value: "   " }], [{ value: "not-an-address" }], [{ value: "a b@example.com" }],
    [{ field: "domain", value: "com" }], [{ field: "domain", value: "co.uk" }], [{ field: "domain", value: "com.tr" }],
    [{ field: "domain", value: "https://example.com/x" }], [{ field: "domain", value: "a@example.com" }], [{ field: "domain", value: "10.0.0.1" }],
    [{ field: "domain", match: "contains", value: "example.com" }],
    [{ field: "subject", match: "contains", value: "a" }], [{ field: "subject", match: "contains", value: "!!!!" }],
    [{ match: "contains", value: "@" }], [{ match: "contains", value: ".com" }], [{ match: "contains", value: "@.a" }],
    [{ field: "subject", match: "contains", value: "x".repeat(201) }], [{ field: "subject", match: "contains", value: "line\nbreak" }],
    [{ field: "nonsense" as never, value: "abc" }], [{ action: "delete" as never, value: "a@example.com" }],
  ] as [Partial<RuleDraft>][])("rejects %j", (d) => expect(errors(d)).toBeGreaterThan(0));

  it("normalises what it accepts", () => {
    expect(validateDraft(draft({ value: " Offers@Example.COM " })).draft?.value).toBe("offers@example.com");
    expect(validateDraft(draft({ field: "domain", value: "@Example.com." })).draft?.value).toBe("example.com");
    expect(normaliseDomain("bücher.example")).toBe("xn--bcher-kva.example");
  });

  it("warns about rules that could catch a lot", () => {
    const warns = (d: Partial<RuleDraft>, own: string[] = []) => validateDraft(draft(d), own).warnings.length;
    expect(warns({ field: "domain", value: "gmail.com" })).toBe(1);
    expect(warns({ match: "contains", value: "@gmail" })).toBe(1);
    expect(warns({ field: "recipient", value: "me@home.example" }, ["me@home.example"])).toBe(1);
    expect(warns({ value: "offers@shop.example" }, ["me@home.example"])).toBe(0);
  });
});

describe("duplicates and conflicts", () => {
  const domain = rule({ field: "domain", match: "subdomains", value: "shop.example", action: "spam" });
  it("finds duplicates even when the action differs, but not against itself", () => {
    const same = draft({ field: "domain", match: "subdomains", value: "shop.example", action: "trash" });
    expect(findConflicts(same, [domain])[0]?.kind).toBe("duplicate");
    expect(findConflicts(same, [domain], domain.id)).toEqual([]);
  });
  it("explains overlaps and conflicts", () => {
    expect(findConflicts(draft({ value: "x@mail.shop.example", action: "spam" }), [domain])[0]?.kind).toBe("overlap");
    const conflict = findConflicts(draft({ value: "x@shop.example", action: "trash" }), [domain])[0];
    expect(conflict?.kind).toBe("conflict");
    expect(conflict?.message).toContain("Move to Spam");
  });
  it("does not invent relationships", () => {
    expect(findConflicts(draft({ value: "x@other.example" }), [domain])).toEqual([]);
    expect(findConflicts(draft({ field: "subject", match: "contains", value: "shop.example" }), [domain])).toEqual([]);
  });
  it("only claims coverage that holds for real messages", () => {
    const drafts = [
      draft({ value: "x@shop.example" }), draft({ value: "x@mail.shop.example" }), draft({ match: "contains", value: "shop" }),
      draft({ match: "contains", value: "@shop.example" }), draft({ match: "contains", value: "mail.shop" }),
      draft({ field: "domain", value: "shop.example" }), draft({ field: "domain", match: "subdomains", value: "shop.example" }),
      draft({ field: "domain", value: "mail.shop.example" }),
    ];
    const senders = ["x@shop.example", "x@mail.shop.example", "y@mail.shop.example", "shop@else.example", "q@shop.example.evil.test"];
    for (const a of drafts) for (const b of drafts) {
      if (covers(a, b)) for (const from of senders) if (matchesRule(b, message({ from }))) expect(matchesRule(a, message({ from }))).toBe(true);
    }
  });
});

describe("address headers", () => {
  it("cannot be fooled by an address in the display name", () => {
    expect(parseMailboxes('"boss@work.example" <x@spam.example>')).toEqual([{ name: "boss@work.example", address: "x@spam.example" }]);
    expect(parseMailboxes('"a, b <fake@work.example>" <x@spam.example>').map((m) => m.address)).toEqual(["x@spam.example"]);
  });
  it("reads lists, comments and encoded names", () => {
    expect(parseMailboxes("a@x.example, B <b@x.example> (note, here), nonsense").map((m) => m.address)).toEqual(["a@x.example", "b@x.example"]);
    expect(decodeWords("=?UTF-8?B?xLBuZGlyaW0=?= =?utf-8?q?_f=C4=B1rsat?=")).toBe("İndirim fırsat");
    expect(decodeWords("=?nope?B?!!?=")).toBe("=?nope?B?!!?=");
  });
});

describe("saved data", () => {
  it("ignores malformed rules and activity", () => {
    expect(parseRule(rule({}))).not.toBeNull();
    for (const bad of [null, 1, {}, { ...rule({}), value: "com", field: "domain" }, { ...rule({}), enabled: "yes" }, { ...rule({}), action: "delete" }]) {
      expect(parseRule(bad)).toBeNull();
    }
    expect(parseActivity({ id: "x" })).toBeNull();
  });
  it("never lets damaged settings loosen a limit or switch automation on", () => {
    expect(parseSettings({ maxPerRun: 1e9, maxPerDay: -4, automationEnabled: "yes", checkEveryMinutes: NaN })).toMatchObject({
      maxPerRun: 100, maxPerDay: 1, automationEnabled: false, checkEveryMinutes: 5,
    });
  });
});
