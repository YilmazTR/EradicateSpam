import { useEffect, useRef, useState } from "preact/hooks";
import type { Preview, SenderGroup } from "../background/engine";
import { findConflicts } from "../core/conflicts";
import { describeRule, FIELD_MATCHES, validateDraft } from "../core/rules";
import type { MatchKind, Rule, RuleDraft, RuleField } from "../core/types";
import { Action, actionText, Empty, useUi } from "./shared";
import { call, messageOf, plural, when, type AppState } from "./state";

const FIELDS: Record<RuleField, { label: string; input: string; example: string; help: string }> = {
  sender: { label: "Sender address", input: "Sender", example: "offers@example.com", help: "The address the message says it is from." },
  domain: { label: "Sender domain", input: "Domain", example: "example.com", help: "Everyone who writes from this domain." },
  recipient: {
    label: "Your address or alias", input: "Address the message was sent to", example: "you+shop@example.com",
    help: "Useful for aliases you gave to a shop or website. Works when the alias appears in the message’s recipient details.",
  },
  subject: { label: "Subject text", input: "Word or phrase", example: "limited time offer", help: "Capital letters and extra spaces do not matter." },
};
const MATCH_TEXT: Record<RuleField, Partial<Record<MatchKind, string>>> = {
  sender: { exact: "Is exactly", contains: "Contains" },
  domain: { exact: "This domain only", subdomains: "This domain and its subdomains" },
  recipient: { exact: "Is exactly", contains: "Contains" },
  subject: { contains: "Contains", exact: "Is exactly" },
};
const EMPTY: RuleDraft = { field: "sender", match: "exact", value: "", action: "review" };
const warningsFor = (rule: RuleDraft, state: AppState) => validateDraft(rule, state.accounts.map((a) => a.address)).warnings;

/** Shows what a rule would match. With a saved rule, the user can also apply it to messages they select. */
function TestPanel({ state, draft, rule }: { state: AppState; draft?: RuleDraft; rule?: Rule }) {
  const { ask, attempt } = useUi();
  const [accountId, setAccountId] = useState(state.accounts[0]?.id ?? "");
  const [result, setResult] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const subject = JSON.stringify(draft ?? rule);
  useEffect(() => { setResult(null); setError(""); }, [subject, accountId]);

  if (!state.accounts.length) return <p class="note">Connect an account to test rules against real messages. <a href="#/setup">Set up</a></p>;
  const test = async () => {
    setError("");
    try {
      setResult(await call("preview", { accountId, ...(rule ? { ruleId: rule.id } : { draft: draft! }) }));
      setChosen(new Set());
    } catch (e) {
      setResult(null);
      setError(messageOf(e));
    }
  };
  const limit = state.settings.maxPerRun;
  const usable = result?.matches.filter((m) => m.action) ?? [];
  const apply = async () => {
    const moves = usable.filter((m) => chosen.has(m.messageId) && m.action !== "review").length;
    if (!(await ask({
      title: `Apply this rule to ${plural(chosen.size, "message")}?`,
      body: <p>{moves ? `${plural(moves, "message")} will be moved. You can undo this from the review log.` : "They will be marked for review and stay in your inbox."}</p>,
      confirm: "Apply",
    }))) return;
    await attempt(async () => {
      const c = await call("applyRule", { accountId, ruleId: rule!.id, messageIds: [...chosen], confirmed: true });
      await test();
      return [c.moved && `${c.moved} moved.`, c.review && `${c.review} marked for review.`, c.skipped && `${c.skipped} skipped.`, c.failed && `${c.failed} failed.`].filter(Boolean).join(" ");
    });
  };
  return (
    <div class="test">
      <div class="actions">
        {state.accounts.length > 1 && (
          <label>Account <select value={accountId} onChange={(e) => setAccountId(e.currentTarget.value)}>
            {state.accounts.map((a) => <option key={a.id} value={a.id}>{a.address}</option>)}
          </select></label>
        )}
        <Action busy="Testing…" run={test}>Test against my inbox</Action>
        <span class="small muted">Testing never moves anything.</span>
      </div>
      {error && <p class="note bad" role="alert">{error}</p>}
      {result && (
        <div aria-live="polite">
          <p><strong>{plural(result.matches.length, "match", "matches")}</strong> in the {result.truncated ? "newest " : ""}{plural(result.scanned, "inbox message")} checked.</p>
          <ul class="list compact scroll">
            {result.matches.map((m) => (
              <li key={m.messageId} class="match">
                {rule && (
                  <input type="checkbox" aria-label={`Select ${m.subject || "message with no subject"}`} disabled={!m.action || (!chosen.has(m.messageId) && chosen.size >= limit)}
                    checked={chosen.has(m.messageId)} onChange={(e) => {
                      const next = new Set(chosen);
                      if (e.currentTarget.checked) next.add(m.messageId); else next.delete(m.messageId);
                      setChosen(next);
                    }} />
                )}
                <div class="entry-main">
                  <p class="entry-title">{m.subject || "(no subject)"}</p>
                  <p class="small muted">{m.from} · {when(m.receivedAt)}</p>
                </div>
                <div class="small">
                  <p>{m.action ? actionText(m.action) : "Would be skipped"}</p>
                  {m.reason && <p class="muted">{m.reason}</p>}
                </div>
              </li>
            ))}
          </ul>
          {rule && usable.length > 0 && (
            <div class="actions">
              <button type="button" onClick={() => setChosen(new Set(usable.slice(0, limit).map((m) => m.messageId)))}>Select {usable.length > limit ? `first ${limit}` : "all"}</button>
              <Action class="primary" disabled={!chosen.size} run={apply}>Apply to selected ({chosen.size})</Action>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RuleForm({ state, editing, start, onDone }: { state: AppState; editing?: Rule; start: RuleDraft; onDone(): void }) {
  const { ask, attempt } = useUi();
  const [draft, setDraft] = useState<RuleDraft>(start);
  const [tried, setTried] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { heading.current?.focus(); heading.current?.scrollIntoView({ block: "start" }); }, []);

  const check = validateDraft(draft, state.accounts.map((a) => a.address));
  const findings = check.draft ? findConflicts(check.draft, state.rules, editing?.id) : [];
  const duplicate = findings.some((f) => f.kind === "duplicate");
  const showErrors = check.errors.length > 0 && (tried || draft.value.trim() !== "");
  const field = FIELDS[draft.field];

  const save = async (enable: boolean) => {
    setTried(true);
    if (!check.draft || duplicate) {
      input.current?.focus();
      return;
    }
    if (enable && (check.draft.action !== "review" || check.warnings.length)) {
      const ok = await ask({
        title: "Turn on this rule?",
        body: (
          <>
            <p><strong>{describeRule(check.draft)}</strong>: {actionText(check.draft.action)}</p>
            {[...check.warnings, ...findings.map((f) => f.message)].map((w) => <p class="note" key={w}>{w}</p>)}
            <p>{state.settings.automationEnabled
              ? "Automatic actions are on, so new messages that match will be handled without asking."
              : "Automatic actions are off, so nothing happens until you turn them on."}</p>
          </>
        ),
        confirm: "Turn on rule",
      });
      if (!ok) return;
    }
    if (await attempt(async () => {
      await call("saveRule", { draft: check.draft!, enable, confirmed: enable, ...(editing ? { id: editing.id } : {}) });
      return enable ? "Rule saved and turned on." : "Rule saved. It is paused until you turn it on.";
    })) onDone();
  };

  return (
    <section class="card" aria-labelledby="form-title">
      <h2 id="form-title" ref={heading} tabIndex={-1}>{editing ? "Edit rule" : "New rule"}</h2>
      <form class="stack" onSubmit={(e) => { e.preventDefault(); void save(false); }}>
        <div class="fields">
          <label>Look at
            <select value={draft.field} onChange={(e) => {
              const next = e.currentTarget.value as RuleField;
              setDraft({ ...draft, field: next, match: FIELD_MATCHES[next][0]! });
            }}>
              {(Object.keys(FIELDS) as RuleField[]).map((f) => <option key={f} value={f}>{FIELDS[f].label}</option>)}
            </select>
          </label>
          <label>How to match
            <select value={draft.match} onChange={(e) => setDraft({ ...draft, match: e.currentTarget.value as MatchKind })}>
              {FIELD_MATCHES[draft.field].map((m) => <option key={m} value={m}>{MATCH_TEXT[draft.field][m]}</option>)}
            </select>
          </label>
        </div>
        <div>
          <label for="rule-value">{field.input}</label>
          <input id="rule-value" ref={input} type="text" autocomplete="off" spellcheck={false} maxLength={200} value={draft.value} placeholder={`For example: ${field.example}`}
            aria-describedby="rule-help rule-errors" aria-invalid={showErrors || duplicate} onInput={(e) => setDraft({ ...draft, value: e.currentTarget.value })} />
          <p id="rule-help" class="small muted">{field.help}</p>
          <div id="rule-errors" aria-live="polite">
            {showErrors && check.errors.map((e) => <p class="error" key={e}>{e}</p>)}
            {check.warnings.map((w) => <p class="note" key={w}>{w}</p>)}
            {findings.map((f) => <p class={`note ${f.kind === "duplicate" ? "bad" : ""}`} key={f.ruleId}>{f.message}</p>)}
          </div>
        </div>
        <fieldset>
          <legend>What to do with matching messages</legend>
          <label class="check"><input type="radio" name="action" checked={draft.action === "review"} onChange={() => setDraft({ ...draft, action: "review" })} /><span>Mark for review <span class="muted">(safest: the message stays in your inbox and is listed here)</span></span></label>
          <label class="check"><input type="radio" name="action" checked={draft.action === "spam"} onChange={() => setDraft({ ...draft, action: "spam" })} /><span>Move to Spam <span class="muted">(called Junk Email in Outlook)</span></span></label>
          <label class="check"><input type="radio" name="action" checked={draft.action === "trash"} onChange={() => setDraft({ ...draft, action: "trash" })} /><span>Move to Trash <span class="muted">(called Deleted Items in Outlook)</span></span></label>
        </fieldset>
        {check.draft && <TestPanel state={state} draft={check.draft} />}
        <div class="actions">
          <button type="submit" class="primary">Save paused</button>
          <Action run={() => save(true)}>Save and turn on</Action>
          <button type="button" class="plain" onClick={onDone}>Cancel</button>
        </div>
      </form>
    </section>
  );
}

function SenderFinder({ state, onPick }: { state: AppState; onPick(draft: RuleDraft): void }) {
  const [accountId, setAccountId] = useState(state.accounts[0]?.id ?? "");
  const [found, setFound] = useState<{ scanned: number; senders: SenderGroup[] } | null>(null);
  const [error, setError] = useState("");
  if (!state.accounts.length) return null;
  return (
    <section class="card" aria-labelledby="finder-title">
      <h2 id="finder-title">Find frequent senders</h2>
      <p>Lists who writes to you most in your newest inbox messages. It is a count, not a spam verdict, and the list is not saved.</p>
      <div class="actions">
        {state.accounts.length > 1 && <label>Account <select value={accountId} onChange={(e) => { setAccountId(e.currentTarget.value); setFound(null); }}>
          {state.accounts.map((a) => <option key={a.id} value={a.id}>{a.address}</option>)}
        </select></label>}
        <Action busy="Looking…" run={async () => {
          setError("");
          try { setFound(await call("scanSenders", { accountId })); } catch (e) { setFound(null); setError(messageOf(e)); }
        }}>Look at my inbox</Action>
      </div>
      {error && <p class="note bad" role="alert">{error}</p>}
      {found && (found.senders.length ? (
        <>
          <p class="small muted">From {plural(found.scanned, "message")}.</p>
          <ul class="list compact scroll">
            {found.senders.slice(0, 50).map((s) => (
              <li key={s.address} class="match">
                <div class="entry-main">
                  <p class="entry-title">{s.name || s.address} <span class="muted">({s.count})</span></p>
                  <p class="small muted">{s.address}</p>
                  <p class="small muted">{s.subjects.join(" · ")}</p>
                </div>
                <div class="actions">
                  <button type="button" aria-label={`Use address: ${s.address}`} onClick={() => onPick({ ...EMPTY, value: s.address })}>Use address</button>
                  <button type="button" aria-label={`Use domain: ${s.domain}`} onClick={() => onPick({ field: "domain", match: "exact", value: s.domain, action: "review" })}>Use domain</button>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : <Empty title="No messages found">This inbox is empty.</Empty>)}
    </section>
  );
}

function RuleRow({ rule, state, onEdit }: { rule: Rule; state: AppState; onEdit(): void }) {
  const { ask, attempt } = useUi();
  const [testing, setTesting] = useState(false);
  const name = describeRule(rule);
  const toggle = async () => {
    const warnings = warningsFor(rule, state);
    if (!rule.enabled && (rule.action !== "review" || warnings.length) && !(await ask({
      title: "Turn on this rule?",
      body: <><p><strong>{name}</strong>: {actionText(rule.action)}</p>{warnings.map((w) => <p class="note" key={w}>{w}</p>)}</>,
      confirm: "Turn on rule",
    }))) return;
    await attempt(async () => {
      await call("setRuleEnabled", { id: rule.id, enabled: !rule.enabled, confirmed: true });
      return rule.enabled ? "Rule paused." : "Rule turned on.";
    });
  };
  const remove = async () => {
    if (!(await ask({
      title: "Delete this rule?", confirm: "Delete rule", danger: true,
      body: <p>{name}. Messages it already moved stay where they are, and you can still undo them in the log.</p>,
    }))) return;
    await attempt(async () => { await call("deleteRule", { id: rule.id }); return "Rule deleted."; });
  };
  return (
    <li class="rule">
      <div class="row">
        <div class="entry-main">
          <p class="entry-title">{name}</p>
          <p class="small muted">{actionText(rule.action)} · {rule.enabled ? "On" : "Paused"}</p>
          {findConflicts(rule, state.rules, rule.id).filter((f) => f.kind === "conflict").map((f) => <p class="small" key={f.ruleId}>{f.message}</p>)}
        </div>
        <div class="actions">
          <Action label={`${rule.enabled ? "Pause" : "Turn on"}: ${name}`} run={toggle}>{rule.enabled ? "Pause" : "Turn on"}</Action>
          <button type="button" aria-expanded={testing} aria-label={`Test or apply: ${name}`} onClick={() => setTesting(!testing)}>Test or apply</button>
          <button type="button" aria-label={`Edit: ${name}`} onClick={onEdit}>Edit</button>
          <Action label={`Delete: ${name}`} run={remove}>Delete</Action>
        </div>
      </div>
      {testing && <TestPanel state={state} rule={rule} />}
    </li>
  );
}

export function Rules({ state }: { state: AppState }) {
  const [form, setForm] = useState<{ key: number; editing?: Rule; start: RuleDraft } | null>(null);
  const open = (start: RuleDraft, editing?: Rule) => setForm({ key: Date.now(), start, ...(editing ? { editing } : {}) });
  return (
    <>
      <header class="page-head row">
        <div><h1>Rules</h1><p>If several rules match one message, the gentlest action is used.</p></div>
        {!form && <button type="button" class="primary" onClick={() => open(EMPTY)}>New rule</button>}
      </header>
      {form && <RuleForm key={form.key} state={state} start={form.start} {...(form.editing ? { editing: form.editing } : {})} onDone={() => setForm(null)} />}
      <section class="card" aria-labelledby="rules-title">
        <h2 id="rules-title">Your rules</h2>
        {!state.rules.length && (
          <Empty title="No rules yet">Good first rules: a shop’s address you no longer want, a domain such as example.com, or a phrase such as “limited time offer”.</Empty>
        )}
        <ul class="list">{state.rules.map((rule) => <RuleRow key={rule.id} rule={rule} state={state} onEdit={() => open(rule, rule)} />)}</ul>
      </section>
      <SenderFinder state={state} onPick={(d) => open(d)} />
    </>
  );
}
