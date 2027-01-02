import type { KeyValue } from "../../src/core/store";
import type { Account, MessageSummary, Rule, RuleDraft } from "../../src/core/types";

/** In-memory storage that copies values, as chrome.storage does. */
export class MemoryStorage implements KeyValue {
  data: Record<string, unknown> = {};
  async get(key: string) {
    return key in this.data ? { [key]: structuredClone(this.data[key]) } : {};
  }
  async set(items: Record<string, unknown>) {
    Object.assign(this.data, JSON.parse(JSON.stringify(items)));
  }
  async remove(keys: string | string[]) {
    for (const k of [keys].flat()) delete this.data[k];
  }
  async clear() {
    this.data = {};
  }
}

let n = 0;
export const rule = (draft: Partial<RuleDraft>, extra: Partial<Rule> = {}): Rule => ({
  id: `r${++n}`, field: "sender", match: "exact", value: "a@b.example", action: "review",
  enabled: true, createdAt: n, updatedAt: n, ...draft, ...extra,
});

export const message = (m: Partial<MessageSummary> = {}): MessageSummary => ({
  id: `m${++n}`, from: "a@b.example", fromName: "", recipients: ["me@home.example"], subject: "Hello",
  receivedAt: 0, inInbox: true, original: {}, ...m,
});

export const account = (a: Partial<Account> = {}): Account => ({
  id: "gmail:me@home.example", provider: "gmail", address: "me@home.example", connectedAt: 0,
  automationAllowed: false, watermark: 0, ...a,
});

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
