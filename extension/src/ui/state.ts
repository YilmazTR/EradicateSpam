import { useEffect, useState } from "preact/hooks";
import type { Api, Reply } from "../background/main";
import { Store } from "../core/store";
import { AppError, type Account, type ActivityEntry, type ProviderId, type Rule, type Settings } from "../core/types";
import { PROVIDERS } from "../providers/registry";

/** Asks the background worker to do something. Screens never write to storage themselves. */
export async function call<K extends keyof Api>(type: K, ...args: Parameters<Api[K]>): Promise<Awaited<ReturnType<Api[K]>>> {
  const reply = (await chrome.runtime.sendMessage({ type, args: args[0] })) as Reply<Awaited<ReturnType<Api[K]>>> | undefined;
  if (!reply) throw new AppError("provider", "EradicateSpam did not respond. Reload this page and try again.");
  if (!reply.ok) throw new AppError(reply.code, reply.message);
  return reply.data;
}

export interface AppState {
  rules: Rule[];
  accounts: Account[];
  activity: ActivityEntry[];
  settings: Settings;
}

const store = new Store(chrome.storage.local);

export function useAppState(): { state: AppState | null; failed: boolean } {
  const [state, setState] = useState<AppState | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let latest = 0;
    const load = async () => {
      const turn = ++latest;
      try {
        const [rules, accounts, activity, settings] = await Promise.all([
          store.rules(), store.accounts(), store.activity(), store.settings(),
        ]);
        if (turn === latest) setState({ rules, accounts, activity, settings });
      } catch {
        setFailed(true);
      }
    };
    const changed = (_: unknown, area: string) => {
      if (area === "local") void load();
    };
    void load();
    chrome.storage.onChanged.addListener(changed);
    return () => chrome.storage.onChanged.removeListener(changed);
  }, []);
  return { state, failed };
}

/** Must be called directly from a click: Chrome only shows its permission prompt in response to one. */
export async function connect(provider: ProviderId): Promise<Account> {
  const { origins, label } = PROVIDERS[provider];
  if (origins.length && !(await chrome.permissions.request({ origins }))) {
    throw new AppError("permission", `You did not allow access to ${label}, so nothing was connected. You can try again at any time.`);
  }
  return call("connect", { provider });
}

export const messageOf = (error: unknown) =>
  error instanceof Error && error.message ? error.message : "Something went wrong. Please try again.";

export const when = (time: number) =>
  new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
