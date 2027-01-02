import { AppError } from "../core/types";

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface ApiOptions {
  fetch: Fetch;
  /** `rejected` is a token the service refused, so a different one is needed. */
  getToken(rejected?: string): Promise<string>;
  headers?: Record<string, string>;
  service: string;
  sleep?: (ms: number) => Promise<void>;
}

const MAX_ATTEMPTS = 4;
const MAX_WAIT = 20_000;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Calls a JSON API. Retries short rate limits, renews a rejected token once, and maps failures to plain errors. */
export async function callApi<T>(api: ApiOptions, url: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const sleep = api.sleep ?? pause;
  let token = await api.getToken();
  let renewed = false;
  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await api.fetch(url, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
          ...api.headers,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new AppError("network", `Could not reach ${api.service}. Check your internet connection.`);
    }
    if (response.ok) return (response.status === 204 ? undefined : await response.json()) as T;

    if (response.status === 401 && !renewed) {
      renewed = true;
      token = await api.getToken(token);
      continue;
    }
    const limited = response.status === 429 || (response.status === 403 && (await isQuotaError(response)));
    if ((limited || response.status >= 500) && attempt < MAX_ATTEMPTS) {
      const seconds = Number(response.headers.get("Retry-After"));
      const wait = seconds > 0 ? seconds * 1000 : 500 * 2 ** attempt;
      if (wait <= MAX_WAIT) {
        await sleep(wait);
        continue;
      }
    }
    if (limited) throw new AppError("rate-limited", `${api.service} asked us to slow down. Try again in a few minutes.`);
    if (response.status === 401) throw new AppError("auth", `${api.service} needs you to sign in again.`);
    if (response.status === 403) {
      throw new AppError("permission", `${api.service} refused access. Reconnect the account and allow the requested access.`);
    }
    if (response.status === 404 || response.status === 410) {
      throw new AppError("not-found", "That message is no longer in the mailbox.");
    }
    throw new AppError("provider", `${api.service} returned an error (${response.status}). Nothing else was changed.`);
  }
}

async function isQuotaError(response: Response): Promise<boolean> {
  try {
    return /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|RESOURCE_EXHAUSTED/.test(await response.text());
  } catch {
    return false;
  }
}

/** Runs `work` over items a few at a time, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}
