import type { ProviderId } from "../core/types";
import { GMAIL_INFO } from "./gmail/adapter";
import { OUTLOOK_INFO } from "./outlook/adapter";
import { SAMPLE_INFO } from "./sample/adapter";
import type { ProviderInfo } from "./types";

/** Descriptions used by the interface. Adapters themselves are created in background/main.ts. */
export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  gmail: GMAIL_INFO,
  outlook: OUTLOOK_INFO,
  sample: SAMPLE_INFO,
};

/** OAuth client IDs are public identifiers, fixed at build time. */
export const CONFIGURED: Record<ProviderId, boolean> = {
  gmail: Boolean(process.env.GOOGLE_CLIENT_ID),
  outlook: Boolean(process.env.MICROSOFT_CLIENT_ID),
  sample: true,
};
