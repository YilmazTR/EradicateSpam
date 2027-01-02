import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import { ACTION_TEXT, describeRule } from "../core/rules";
import type { Account, ActivityEntry, RuleAction } from "../core/types";
import { PROVIDERS } from "../providers/registry";
import { call, messageOf, plural, when } from "./state";

export function Dialog({ title, onClose, children }: { title: string; onClose(): void; children: ComponentChildren }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.showModal();
    return () => opener?.focus();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onCancel={(e) => { e.preventDefault(); onClose(); }}>
      <h2 id="dialog-title">{title}</h2>
      {children}
    </dialog>
  );
}

interface Question {
  title: string;
  body: ComponentChildren;
  confirm: string;
  danger?: boolean;
}
interface Ui {
  ask(question: Question): Promise<boolean>;
  say(text: string, tone?: "good" | "bad"): void;
  /** Runs an action and reports any failure in plain language. */
  attempt(work: () => Promise<string | void>): Promise<boolean>;
}
const UiContext = createContext<Ui>(null!);
export const useUi = () => useContext(UiContext);

export function UiProvider({ children }: { children: ComponentChildren }) {
  const [question, setQuestion] = useState<(Question & { answer(ok: boolean): void }) | null>(null);
  const [message, setMessage] = useState<{ text: string; tone: string } | null>(null);
  // Confirmations clear themselves; errors stay until dismissed.
  useEffect(() => {
    if (!message || message.tone === "bad") return;
    const timer = setTimeout(() => setMessage(null), 6_000 + message.text.length * 60);
    return () => clearTimeout(timer);
  }, [message]);
  const say: Ui["say"] = (text, tone = "good") => setMessage({ text, tone });
  const ui: Ui = {
    say,
    ask: (q) => new Promise((resolve) => setQuestion({ ...q, answer: (ok) => { setQuestion(null); resolve(ok); } })),
    attempt: async (work) => {
      try {
        const text = await work();
        if (text) say(text);
        return true;
      } catch (error) {
        say(messageOf(error), "bad");
        return false;
      }
    },
  };
  return (
    <UiContext.Provider value={ui}>
      {children}
      <div class="toast-area" role="status" aria-live="polite">
        {message && (
          <div class={`toast ${message.tone}`}>
            <span>{message.text}</span>
            <button type="button" class="plain" onClick={() => setMessage(null)}>Dismiss</button>
          </div>
        )}
      </div>
      {question && (
        <Dialog title={question.title} onClose={() => question.answer(false)}>
          <div class="stack">{question.body}</div>
          <div class="actions end">
            <button type="button" onClick={() => question.answer(false)}>Cancel</button>
            <button type="button" class={question.danger ? "danger" : "primary"} onClick={() => question.answer(true)}>{question.confirm}</button>
          </div>
        </Dialog>
      )}
    </UiContext.Provider>
  );
}

/** A button that shows when it is working and cannot be pressed twice. */
export function Action({ run, busy, children, class: cls, disabled, label }: {
  run(): Promise<unknown>; busy?: string; children: ComponentChildren; class?: string; disabled?: boolean; label?: string;
}) {
  const [working, setWorking] = useState(false);
  return (
    <button
      type="button" class={cls} disabled={working || disabled} aria-busy={working} aria-label={label}
      onClick={async () => { setWorking(true); try { await run(); } finally { setWorking(false); } }}
    >
      {working ? (busy ?? "Working…") : children}
    </button>
  );
}

export function Empty({ title, children }: { title: string; children?: ComponentChildren }) {
  return <div class="empty"><h3>{title}</h3><p>{children}</p></div>;
}

const STATUS: Record<ActivityEntry["status"], [string, string]> = {
  "needs-review": ["Needs review", "attention"],
  kept: ["Kept", "quiet"],
  moving: ["Moving", "quiet"],
  moved: ["Moved", "done"],
  unconfirmed: ["Not confirmed", "attention"],
  failed: ["Failed", "problem"],
  restored: ["Restored", "quiet"],
  unrecoverable: ["Cannot restore", "problem"],
};

function statusText(entry: ActivityEntry, accounts: Account[]): string {
  const provider = accounts.find((a) => a.id === entry.accountId)?.provider;
  if (entry.status === "moved" && entry.action !== "review") {
    return `Moved to ${provider ? PROVIDERS[provider].folders[entry.action] : entry.action === "spam" ? "Spam" : "Trash"}`;
  }
  return STATUS[entry.status][0];
}

export const canUndo = (e: ActivityEntry) => e.status === "moved" || e.status === "unconfirmed";

export function undoSummary(r: { restored: number; alreadyMoved: number; gone: number; failed: number }): string {
  return [
    r.restored && `${plural(r.restored, "message")} restored.`,
    r.alreadyMoved && `${r.alreadyMoved} had already been moved elsewhere and left alone.`,
    r.gone && `${r.gone} no longer in the mailbox.`,
    r.failed && `${r.failed} could not be restored. Try again.`,
  ].filter(Boolean).join(" ") || "Nothing needed restoring.";
}

export function Entry({ entry, accounts }: { entry: ActivityEntry; accounts: Account[] }) {
  const { attempt } = useUi();
  const connected = accounts.some((a) => a.id === entry.accountId);
  const subject = entry.subject || "(no subject)";
  const settle = (decision: "spam" | "trash" | "keep") =>
    attempt(async () => {
      await call("resolveReview", { entryId: entry.id, decision });
      return decision === "keep" ? "Kept in your inbox. Rules will leave it alone." : "Done. The log shows the result.";
    });
  return (
    <li class="entry">
      <div class="entry-main">
        <p class="entry-title">{subject}</p>
        <p class="muted">{entry.from || "Unknown sender"}</p>
        <p class="small muted">{describeRule(entry.rule)} · {entry.mode === "automatic" ? "Automatic" : "By you"} · <time dateTime={new Date(entry.at).toISOString()}>{when(entry.at)}</time></p>
        {entry.note && <p class="small">{entry.note}</p>}
      </div>
      <div class="entry-side">
        <span class={`tag ${STATUS[entry.status][1]}`}>{statusText(entry, accounts)}</span>
        {connected && (
          <div class="actions">
            {canUndo(entry) && (
              <Action label={`Undo: ${subject}`} busy="Restoring…" run={() => attempt(async () => undoSummary(await call("undo", { entryIds: [entry.id] })))}>Undo</Action>
            )}
            {entry.status === "needs-review" && (
              <>
                <Action label={`Keep: ${subject}`} run={() => settle("keep")}>Keep</Action>
                <Action label={`Move to Spam: ${subject}`} run={() => settle("spam")}>Spam</Action>
                <Action label={`Move to Trash: ${subject}`} run={() => settle("trash")}>Trash</Action>
              </>
            )}
            {entry.link && <a class="button" href={entry.link} target="_blank" rel="noreferrer" aria-label={`Open: ${subject}`}>Open</a>}
          </div>
        )}
      </div>
    </li>
  );
}

export const actionText = (action: RuleAction) => ACTION_TEXT[action];
