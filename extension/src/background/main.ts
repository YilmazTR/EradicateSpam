import { Store } from "../core/store";
import { AppError, type ErrorCode, type ProviderId } from "../core/types";
import { GmailProvider } from "../providers/gmail/adapter";
import { ChromeGmailAuth } from "../providers/gmail/auth";
import { OutlookProvider } from "../providers/outlook/adapter";
import { MicrosoftAuth } from "../providers/outlook/auth";
import { CONFIGURED, PROVIDERS } from "../providers/registry";
import { SampleProvider } from "../providers/sample/adapter";
import type { MailProvider } from "../providers/types";
import { Engine } from "./engine";

const ALARM = "check-mail";
const http = (url: string, init?: RequestInit) => fetch(url, init);
const store = new Store(chrome.storage.local);
const sample = new SampleProvider(chrome.storage.local);

const providers: Record<ProviderId, MailProvider> = {
  gmail: new GmailProvider(new ChromeGmailAuth(chrome.identity, http), http, CONFIGURED.gmail),
  outlook: new OutlookProvider(
    new MicrosoftAuth(chrome.identity, http, chrome.storage.session, process.env.MICROSOFT_CLIENT_ID ?? ""),
    http,
    CONFIGURED.outlook,
  ),
  sample,
};

const engine = new Engine({
  store,
  providers,
  hasAccess: async (id) => {
    const { origins } = PROVIDERS[id];
    return origins.length === 0 || chrome.permissions.contains({ origins });
  },
  notify: (title, message) => {
    void (async () => {
      if (!(await store.settings()).notifications) return;
      if (!(await chrome.permissions.contains({ permissions: ["notifications"] }))) return;
      await chrome.notifications.create({ type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title, message });
    })().catch(() => undefined);
  },
});
const ready = engine.recover();

const handlers = {
  connect: engine.connect,
  disconnect: engine.disconnect,
  saveRule: engine.saveRule,
  setRuleEnabled: engine.setRuleEnabled,
  deleteRule: engine.deleteRule,
  preview: engine.preview,
  applyRule: engine.applyRule,
  scanSenders: engine.scanSenders,
  resolveReview: engine.resolveReview,
  undo: engine.undo,
  updateSettings: engine.updateSettings,
  enableAutomation: engine.enableAutomation,
  disableAutomation: engine.disableAutomation,
  clearActivity: engine.clearActivity,
  eraseAll: engine.eraseAll,
  checkNow: engine.runOnce,
  deliverSample: async () => {
    await sample.deliver();
    await engine.runOnce();
  },
};

export type Api = typeof handlers;
export type Reply<T> = { ok: true; data: T } | { ok: false; code: ErrorCode; message: string };

chrome.runtime.onMessage.addListener((request: { type?: string; args?: unknown }, sender, respond) => {
  // Only this extension's own pages may give instructions.
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (!request.type || !Object.hasOwn(handlers, request.type)) return false;
  const handler = handlers[request.type as keyof Api] as (args: unknown) => Promise<unknown>;
  ready
    .then(() => handler(request.args))
    .then(
      (data) => respond({ ok: true, data }),
      (error: unknown) =>
        respond(
          error instanceof AppError
            ? { ok: false, code: error.code, message: error.message }
            : { ok: false, code: "provider", message: "Something unexpected went wrong. Nothing else was changed." },
        ),
    );
  return true;
});

async function syncAlarm(): Promise<void> {
  const { automationEnabled, checkEveryMinutes } = await store.settings();
  const current = await chrome.alarms.get(ALARM);
  if (!automationEnabled) await chrome.alarms.clear(ALARM);
  else if (current?.periodInMinutes !== checkEveryMinutes) {
    await chrome.alarms.create(ALARM, { delayInMinutes: checkEveryMinutes, periodInMinutes: checkEveryMinutes });
  }
}

async function syncBadge(): Promise<void> {
  const waiting = (await store.activity()).filter((e) => e.status === "needs-review").length;
  await chrome.action.setBadgeBackgroundColor({ color: "#1d5f56" });
  await chrome.action.setBadgeText({ text: waiting ? (waiting > 99 ? "99+" : String(waiting)) : "" });
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM) void ready.then(engine.runOnce).catch(() => undefined);
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes["settings"]) void syncAlarm();
  if (changes["activity"]) void syncBadge();
});
chrome.runtime.onStartup.addListener(() => {
  void syncAlarm();
  void syncBadge();
});
chrome.runtime.onInstalled.addListener(({ reason }) => {
  void syncAlarm();
  if (reason === "install") void chrome.tabs.create({ url: chrome.runtime.getURL("app.html#/setup") });
});
