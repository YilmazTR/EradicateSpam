import { useState } from "preact/hooks";
import { describeRule } from "../core/rules";
import { domainOf, fold } from "../core/text";
import type { ActivityEntry } from "../core/types";
import { Action, canUndo, Empty, Entry, undoSummary, useUi } from "./shared";
import { call, plural, type AppState } from "./state";

const BATCH = 50;
const PAGE = 50;
type Group = "none" | "sender" | "domain" | "alias" | "subject";

/** The value an entry is grouped under, or null if it does not belong in this view. */
function groupKey(entry: ActivityEntry, group: Group): string | null {
  switch (group) {
    case "none": return "";
    case "sender": return entry.from || "Unknown sender";
    case "domain": return entry.from ? domainOf(entry.from) : "Unknown domain";
    case "alias":
      return entry.recipients.find((r) => entry.rule.field === "recipient" && fold(r).includes(entry.rule.value))
        ?? entry.recipients[0] ?? "Address not shown";
    case "subject": return entry.rule.field === "subject" ? describeRule(entry.rule) : null;
  }
}

export function Log({ state, status: initial }: { state: AppState; status: string }) {
  const { ask, attempt } = useUi();
  const [group, setGroup] = useState<Group>("none");
  const [status, setStatus] = useState(initial);
  const [field, setField] = useState("all");
  const [account, setAccount] = useState("all");
  const [text, setText] = useState("");
  const [shown, setShown] = useState(PAGE);

  const needle = fold(text);
  const entries = state.activity.filter((e) =>
    (status === "all" || (status === "moved" ? canUndo(e) : e.status === status)) &&
    (field === "all" || e.rule.field === field) &&
    (account === "all" || e.accountId === account) &&
    (!needle || fold([e.from, e.subject, e.rule.value, ...e.recipients].join(" ")).includes(needle)),
  );
  const visible = entries.slice(0, shown);
  const groups = new Map<string, ActivityEntry[]>();
  for (const e of group === "none" ? visible : entries) {
    const key = groupKey(e, group);
    if (key !== null) groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const ordered = [...groups].sort((a, b) => b[1].length - a[1].length);
  const total = ordered.reduce((n, [, list]) => n + list.length, 0);

  const undoAll = (list: ActivityEntry[], label: string) => {
    const connected = new Set(state.accounts.map((a) => a.id));
    const ids = list.filter((e) => canUndo(e) && connected.has(e.accountId)).map((e) => e.id).slice(0, BATCH);
    if (ids.length < 2) return null;
    return (
      <Action busy="Restoring…" label={`Undo ${ids.length} ${label}`} run={async () => {
        if (await ask({ title: `Restore ${plural(ids.length, "message")}?`, body: <p>They will go back to where they were. Rules will leave them alone from now on.</p>, confirm: "Restore" })) {
          await attempt(async () => undoSummary(await call("undo", { entryIds: ids })));
        }
      }}>Undo {ids.length}</Action>
    );
  };

  return (
    <>
      <header class="page-head"><h1>Review log</h1><p>Everything your rules matched. The log is kept on this device for {state.settings.retentionDays} days.</p></header>
      <section class="card filters" aria-label="Filters">
        <label>Group by
          <select value={group} onChange={(e) => setGroup(e.currentTarget.value as Group)}>
            <option value="none">Newest first</option><option value="sender">Sender address</option><option value="domain">Domain</option>
            <option value="alias">Your address or alias</option><option value="subject">Subject rule</option>
          </select></label>
        <label>Status
          <select value={status} onChange={(e) => setStatus(e.currentTarget.value)}>
            <option value="all">All</option><option value="needs-review">Needs review</option><option value="moved">Moved, can undo</option>
            <option value="restored">Restored</option><option value="kept">Kept</option><option value="failed">Failed</option><option value="unrecoverable">Cannot restore</option>
          </select></label>
        <label>Rule type
          <select value={field} onChange={(e) => setField(e.currentTarget.value)}>
            <option value="all">All</option><option value="sender">Sender address</option><option value="domain">Domain</option>
            <option value="recipient">Alias</option><option value="subject">Subject</option>
          </select></label>
        {state.accounts.length > 1 && <label>Account
          <select value={account} onChange={(e) => setAccount(e.currentTarget.value)}>
            <option value="all">All</option>{state.accounts.map((a) => <option key={a.id} value={a.id}>{a.address}</option>)}
          </select></label>}
        <label>Search <input type="search" value={text} onInput={(e) => setText(e.currentTarget.value)} /></label>
      </section>
      <div class="row"><p aria-live="polite">{group === "none" ? plural(entries.length, "entry", "entries") : `${plural(total, "entry", "entries")} in ${plural(ordered.length, "group")}`}</p>{group === "none" && undoAll(visible, "shown messages")}</div>
      {!groups.size ? (
        <div class="card"><Empty title={state.activity.length ? "Nothing matches these filters" : "The log is empty"}>
          {state.activity.length ? "Try a different filter." : "Messages appear here when a rule matches them."}
        </Empty></div>
      ) : group === "none" ? (
        <section class="card" aria-label="Log entries">
          <ul class="list">{visible.map((e) => <Entry key={e.id} entry={e} accounts={state.accounts} />)}</ul>
          {entries.length > shown && <div class="actions"><button type="button" onClick={() => setShown(shown + PAGE)}>Show more</button></div>}
        </section>
      ) : ordered.map(([key, list]) => (
        <section class="card" key={key} aria-label={key}>
          <div class="row"><h2>{key} <span class="muted">({list.length})</span></h2>{undoAll(list, `from ${key}`)}</div>
          <ul class="list">{list.slice(0, 20).map((e) => <Entry key={e.id} entry={e} accounts={state.accounts} />)}</ul>
          {list.length > 20 && <p class="small muted">Showing the newest 20. Use search to narrow the list.</p>}
        </section>
      ))}
    </>
  );
}
