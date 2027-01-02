/** Text and address normalisation shared by rules and messages, so both sides compare equally. */

/** Lower-cases and folds text. Dotted and dotless i are treated alike so Turkish subjects match. */
export function fold(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, "")
    .replace(/[İı]/g, "i")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Returns an ASCII (punycode) host name, or null if it is not a plausible mail domain. */
export function normaliseDomain(input: string): string | null {
  const raw = input.trim().replace(/^@/, "").replace(/\.$/, "");
  if (!raw || raw.length > 253 || /[\s/@:?#\\%*[\]]/.test(raw)) return null;
  let host: string;
  try {
    host = new URL(`http://${raw}`).hostname;
  } catch {
    return null;
  }
  const labels = host.split(".");
  if (labels.length < 2 || /^[\d.]+$/.test(host)) return null;
  return labels.every((l) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l)) ? host : null;
}

export function normaliseAddress(input: string): string | null {
  const text = input.trim();
  const at = text.lastIndexOf("@");
  if (at < 1 || text.length > 254) return null;
  const local = text.slice(0, at);
  const domain = normaliseDomain(text.slice(at + 1));
  if (!domain || /[\s<>(),;:"\\@]/.test(local)) return null;
  return `${local.toLowerCase()}@${domain}`;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}

export interface Mailbox {
  name: string;
  address: string;
}

/**
 * Parses an address header. The address is only ever taken from the address position, so a
 * display name such as `"boss@work.example" <x@spam.example>` cannot impersonate a sender.
 */
export function parseMailboxes(header: string): Mailbox[] {
  const parts: { text: string; angle: string | null }[] = [];
  let text = "";
  let angle: string | null = null;
  let quoted = false;
  let inAngle = false;
  let comment = 0;
  const push = () => {
    if (text.trim() || angle !== null) parts.push({ text, angle });
    text = "";
    angle = null;
    inAngle = false;
  };
  for (let i = 0; i < header.length; i++) {
    const c = header[i]!;
    if (c === "\\" && (quoted || comment)) {
      const next = header[++i] ?? "";
      if (!comment) text += next;
    } else if (quoted) {
      if (c === '"') quoted = false;
      else text += c;
    } else if (comment) {
      if (c === "(") comment++;
      else if (c === ")") comment--;
    } else if (c === '"' && !inAngle) quoted = true;
    else if (c === "(" && !inAngle) comment++;
    else if (c === "<") {
      inAngle = true;
      angle = "";
    } else if (c === ">") inAngle = false;
    else if ((c === "," || c === ";") && !inAngle) push();
    else if (inAngle) angle += c;
    else text += c;
  }
  push();
  return parts.flatMap(({ text: t, angle: a }) => {
    const address = normaliseAddress(a ?? t);
    return address ? [{ name: a === null ? "" : decodeWords(t.trim()), address }] : [];
  });
}

/** Decodes RFC 2047 encoded words, for example =?UTF-8?B?...?= */
export function decodeWords(text: string): string {
  return text
    .replace(/(\?=)\s+(=\?)/g, "$1$2")
    .replace(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset: string, kind: string, body: string) => {
      try {
        const binary =
          kind.toLowerCase() === "b"
            ? atob(body)
            : body
                .replace(/_/g, " ")
                .replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
        const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
        return new TextDecoder(charset.split("*")[0]).decode(bytes);
      } catch {
        return whole;
      }
    });
}
