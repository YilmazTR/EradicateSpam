import { AppError } from "../../core/types";
import type { Fetch } from "../http";

/** The narrowest Gmail scope that can both read headers and move messages. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.modify";

export interface GmailAuth {
  getToken(options: { interactive: boolean; rejected?: string }): Promise<string>;
  signOut(): Promise<{ revoked: boolean }>;
}

type Identity = Pick<typeof chrome.identity, "getAuthToken" | "removeCachedAuthToken">;

/** Uses Chrome's own Google sign-in. Chrome holds the tokens; the extension never stores them. */
export class ChromeGmailAuth implements GmailAuth {
  constructor(private readonly identity: Identity, private readonly fetch: Fetch) {}

  async getToken({ interactive, rejected }: { interactive: boolean; rejected?: string }): Promise<string> {
    if (rejected) await this.identity.removeCachedAuthToken({ token: rejected });
    let result: chrome.identity.GetAuthTokenResult;
    try {
      result = await this.identity.getAuthToken({ interactive, scopes: [GMAIL_SCOPE] });
    } catch (error) {
      const detail = error instanceof Error ? error.message : "";
      if (interactive && /not approve|denied|cancel|closed/i.test(detail)) {
        throw new AppError("cancelled", "Google sign-in was cancelled. Nothing was connected.");
      }
      if (interactive) {
        throw new AppError("auth", "Chrome could not complete Google sign-in. Check that this is Google Chrome and that you can sign in to it.");
      }
      throw new AppError("auth", "Gmail needs you to sign in again.");
    }
    if (!result?.token) throw new AppError("auth", "Gmail needs you to sign in again.");
    if (result.grantedScopes && !result.grantedScopes.includes(GMAIL_SCOPE)) {
      throw new AppError("permission", "Gmail access was not granted, so messages cannot be checked or moved.");
    }
    return result.token;
  }

  async signOut(): Promise<{ revoked: boolean }> {
    let token: string;
    try {
      token = await this.getToken({ interactive: false });
    } catch {
      return { revoked: false };
    }
    let revoked = false;
    try {
      const response = await this.fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }).toString(),
        credentials: "omit",
      });
      revoked = response.ok;
    } catch {
      // Offline. The cached token is still removed below.
    }
    await this.identity.removeCachedAuthToken({ token });
    return { revoked };
  }
}
