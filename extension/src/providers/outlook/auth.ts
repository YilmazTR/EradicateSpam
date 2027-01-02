import { normaliseAddress } from "../../core/text";
import { AppError } from "../../core/types";
import type { KeyValue } from "../../core/store";
import type { Fetch } from "../http";

/** Mail.ReadWrite is the least-privileged permission Microsoft offers for moving messages. */
export const OUTLOOK_SCOPES = ["openid", "profile", "offline_access", "https://graph.microsoft.com/Mail.ReadWrite"];

export interface OutlookAuth {
  signIn(): Promise<string>;
  getToken(address: string, rejected?: string): Promise<string>;
  signOut(address: string): Promise<void>;
}

interface Tokens {
  access: string;
  refresh?: string;
  expiresAt: number;
}

type Identity = Pick<typeof chrome.identity, "launchWebAuthFlow" | "getRedirectURL">;

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

/**
 * Microsoft sign-in: authorization code flow with PKCE, and no client secret.
 * Tokens are held in chrome.storage.session, which is memory only and cleared when the browser closes.
 */
export class MicrosoftAuth implements OutlookAuth {
  private readonly base: string;

  constructor(
    private readonly identity: Identity,
    private readonly fetch: Fetch,
    private readonly session: KeyValue,
    private readonly clientId: string,
    tenant = "consumers",
    private readonly now: () => number = Date.now,
  ) {
    this.base = `https://login.microsoftonline.com/${tenant}/oauth2/v2.0`;
  }

  signIn = () => this.authorise({ interactive: true });

  async getToken(address: string, rejected?: string): Promise<string> {
    const key = this.key(address);
    const saved = (await this.session.get(key))[key] as Tokens | undefined;
    if (saved && saved.access !== rejected && saved.expiresAt > this.now() + 60_000) return saved.access;
    if (saved?.refresh) {
      try {
        return (await this.redeem({ grant_type: "refresh_token", refresh_token: saved.refresh }, address)).access;
      } catch (error) {
        if (error instanceof AppError && error.code === "network") throw error;
      }
    }
    // Refresh tokens last 24 hours and are not kept after a restart. Renew quietly using the browser's Microsoft session.
    await this.authorise({ interactive: false, address });
    const renewed = (await this.session.get(key))[key] as Tokens | undefined;
    if (!renewed) throw new AppError("auth", "Outlook needs you to sign in again.");
    return renewed.access;
  }

  signOut = (address: string) => this.session.remove(this.key(address));

  private key = (address: string) => `outlook:${address}`;

  private async authorise({ interactive, address }: { interactive: boolean; address?: string }): Promise<string> {
    const [verifier, state, nonce] = [random(), random(), random()];
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const redirect = this.identity.getRedirectURL("outlook");
    const url = `${this.base}/authorize?${new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      response_mode: "query",
      redirect_uri: redirect,
      scope: OUTLOOK_SCOPES.join(" "),
      state,
      nonce,
      code_challenge: base64url(new Uint8Array(digest)),
      code_challenge_method: "S256",
      prompt: interactive ? "select_account" : "none",
      ...(address ? { login_hint: address } : {}),
    })}`;

    let result: string | undefined;
    try {
      result = await this.identity.launchWebAuthFlow(
        interactive ? { url, interactive } : { url, interactive, abortOnLoadForNonInteractive: false, timeoutMsForNonInteractive: 15_000 },
      );
    } catch {
      throw interactive
        ? new AppError("cancelled", "Microsoft sign-in was closed before it finished. Nothing was connected.")
        : new AppError("auth", "Outlook needs you to sign in again.");
    }
    if (!result?.startsWith(redirect)) throw new AppError("auth", "Microsoft sign-in did not finish correctly.");
    const params = new URL(result).searchParams;
    if (params.get("state") !== state) throw new AppError("auth", "The sign-in response could not be verified, so it was ignored.");
    if (params.get("error") === "access_denied") {
      throw new AppError("cancelled", "You declined access on Microsoft’s page. Nothing was connected.");
    }
    const code = params.get("code");
    if (!code) throw new AppError("auth", "Outlook needs you to sign in again.");
    const { address: signedIn } = await this.redeem(
      { grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier },
      address,
      nonce,
    );
    return signedIn;
  }

  private async redeem(grant: Record<string, string>, expected?: string, nonce?: string): Promise<{ access: string; address: string }> {
    let response: Response;
    try {
      response = await this.fetch(`${this.base}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: this.clientId, scope: OUTLOOK_SCOPES.join(" "), ...grant }).toString(),
        credentials: "omit",
        signal: AbortSignal.timeout(25_000),
      });
    } catch {
      throw new AppError("network", "Could not reach Microsoft sign-in. Check your internet connection.");
    }
    if (response.status >= 500 || response.status === 429) {
      throw new AppError("network", "Microsoft sign-in is temporarily unavailable. Try again shortly.");
    }
    if (!response.ok) throw new AppError("auth", "Outlook needs you to sign in again.");
    const data = (await response.json()) as {
      access_token: string; refresh_token?: string; expires_in: number; scope?: string; id_token?: string;
    };
    if (data.scope && !/(^|[\s/])Mail\.ReadWrite(\s|$)/i.test(data.scope)) {
      throw new AppError("permission", "Outlook mail access was not granted, so messages cannot be checked or moved.");
    }
    const claims = data.id_token ? readClaims(data.id_token) : {};
    if (nonce && (claims["nonce"] !== nonce || claims["aud"] !== this.clientId)) {
      throw new AppError("auth", "The sign-in response could not be verified, so it was ignored.");
    }
    const signedIn = normaliseAddress(String(claims["preferred_username"] ?? claims["email"] ?? ""));
    const address = signedIn ?? expected;
    if (!address) throw new AppError("auth", "Microsoft did not say which account this is.");
    if (expected && address !== expected) {
      throw new AppError("auth", `A different Microsoft account is signed in. Reconnect ${expected} to continue.`);
    }
    const tokens: Tokens = { access: data.access_token, expiresAt: this.now() + data.expires_in * 1000 };
    if (data.refresh_token) tokens.refresh = data.refresh_token;
    await this.session.set({ [this.key(address)]: tokens });
    return { access: tokens.access, address };
  }
}

/** The token arrives straight from Microsoft over TLS, so its claims can be read without checking a signature. */
function readClaims(idToken: string): Record<string, unknown> {
  try {
    const body = (idToken.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))));
  } catch {
    return {};
  }
}
