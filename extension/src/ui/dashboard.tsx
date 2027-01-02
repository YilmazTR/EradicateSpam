import { useState } from "preact/hooks";
import { describeRule } from "../core/rules";
import { PROVIDERS } from "../providers/registry";
import { Action, actionText, Dialog, Empty, Entry, useUi } from "./shared";
import { call, connect, plural, when, type AppState } from "./state";

function AutomationConsent({ state, onClose }: { state: AppState; onClose(): void }) {
  const { attempt } = useUi();
  const [chosen, setChosen] = useState(new Set(state.accounts.map((a) => a.id)));
  const active = state.rules.filter((r) => r.enabled);
  return (
    <Dialog title="Turn on automatic actions?" onClose={onClose}>
      <div class="stack">
        <p>New inbox messages will be checked every {plural(state.settings.checkEveryMinutes, "minute")} while Chrome is running. Messages you already have are not touched.</p>
        <fieldset>
          <legend>Act on these accounts</legend>
          {state.accounts.map((a) => (
            <label class="check" key={a.id}>
              <input type="checkbox" checked={chosen.has(a.id)} onChange={(e) => {
                const next = new Set(chosen);
                if (e.currentTarget.checked) next.add(a.id); else next.delete(a.id);
                setChosen(next);
              }} />
              {a.address}
            </label>
          ))}
        </fieldset>
        <div>
          <h3>Rules that are on</h3>
          {active.length ? (
            <ul class="scroll">{active.map((r) => <li key={r.id}>{describeRule(r)}: {actionText(r.action)}</li>)}</ul>
          ) : <p>None yet. Nothing will happen until you turn on a rule.</p>}
        </div>
        <p>If more than {state.settings.maxPerRun} messages match in one check, or moves would pass {state.settings.maxPerDay} in 24 hours, none of them are moved and automation switches itself off.</p>
      </div>
      <div class="actions end">
        <button type="button" onClick={onClose}>Cancel</button>
        <Action class="primary" disabled={!chosen.size} run={async () => {
          if (await attempt(async () => {
            await call("enableAutomation", { accountIds: [...chosen], confirmed: true });
            return "Automatic actions are on.";
          })) onClose();
        }}>Turn on</Action>
      </div>
    </Dialog>
  );
}

export function AutomationPanel({ state }: { state: AppState }) {
  const { attempt } = useUi();
  const [asking, setAsking] = useState(false);
  const { automationEnabled: on, pausedReason } = state.settings;
  const active = state.rules.filter((r) => r.enabled).length;
  return (
    <section class={`card automation ${on ? "on" : ""}`} aria-labelledby="automation-title">
      <div class="row">
        <div>
          <h2 id="automation-title">Automatic actions are {on ? "on" : "off"}</h2>
          <p>{on
            ? `${plural(active, "rule")} on. Checks run every ${plural(state.settings.checkEveryMinutes, "minute")} while Chrome is running.`
            : "Rules do not act by themselves. You can still test them and apply them by hand."}</p>
        </div>
        <button type="button" role="switch" aria-checked={on} aria-label="Automatic actions" class="switch" disabled={!on && !state.accounts.length}
          onClick={() => on
            ? void attempt(async () => { await call("disableAutomation"); return "Automatic actions are off."; })
            : setAsking(true)}><span /></button>
      </div>
      {pausedReason && <p class="note bad" role="alert">{pausedReason} <a href="#/log?status=needs-review">Review them</a></p>}
      {!on && !state.accounts.length && <p class="note">Connect an account first.</p>}
      {asking && <AutomationConsent state={state} onClose={() => setAsking(false)} />}
    </section>
  );
}

export function Dashboard({ state }: { state: AppState }) {
  const { attempt } = useUi();
  const [asking, setAsking] = useState(false);
  const week = Date.now() - 7 * 86_400_000;
  const waiting = state.activity.filter((e) => e.status === "needs-review").length;
  const moved = state.activity.filter((e) => e.status === "moved" && e.at > week).length;
  return (
    <>
      <header class="page-head"><h1>Dashboard</h1></header>
      <AutomationPanel state={state} />
      <dl class="figures">
        <div><dt>Waiting for review</dt><dd><a href="#/log?status=needs-review">{waiting}</a></dd></div>
        <div><dt>Moved in the last 7 days</dt><dd><a href="#/log?status=moved">{moved}</a></dd></div>
        <div><dt>Rules on</dt><dd><a href="#/rules">{state.rules.filter((r) => r.enabled).length} of {state.rules.length}</a></dd></div>
      </dl>

      <section class="card" aria-labelledby="accounts-title">
        <div class="row">
          <h2 id="accounts-title">Connected accounts</h2>
          <a class="button" href="#/setup">Add account</a>
        </div>
        {!state.accounts.length && <Empty title="No accounts connected">Connect Gmail, Outlook.com or the sample mailbox to get started.</Empty>}
        <ul class="list">
          {state.accounts.map((a) => (
            <li key={a.id} class="account">
              <div class="entry-main">
                <p class="entry-title">{a.address}</p>
                <p class="small muted">
                  {PROVIDERS[a.provider].label} · {state.settings.automationEnabled && a.automationAllowed ? "Automatic actions on" : "Automatic actions off"}
                  {a.lastCheckedAt ? ` · Last automatic check ${when(a.lastCheckedAt)}` : ""}
                </p>
                {a.problem && <p class="note bad" role="alert">{a.problem.message}</p>}
              </div>
              <div class="actions">
                {a.problem && ["auth", "permission"].includes(a.problem.code) && (
                  <Action class="primary" busy="Waiting for sign-in…" run={() => attempt(async () => { await connect(a.provider); return "Reconnected."; })}>Reconnect</Action>
                )}
                {a.provider === "sample" && (
                  <Action run={() => attempt(async () => { await call("deliverSample"); return "Three sample messages arrived."; })}>Receive sample mail</Action>
                )}
                {state.settings.automationEnabled && !a.automationAllowed && <button type="button" onClick={() => setAsking(true)}>Allow automatic actions</button>}
              </div>
            </li>
          ))}
        </ul>
        {state.settings.automationEnabled && (
          <div class="actions"><Action busy="Checking…" run={() => attempt(async () => { await call("checkNow"); return "Check finished."; })}>Check now</Action></div>
        )}
      </section>

      <section class="card" aria-labelledby="recent-title">
        <div class="row"><h2 id="recent-title">Recent activity</h2><a href="#/log">See the full log</a></div>
        {state.activity.length ? (
          <ul class="list">{state.activity.slice(0, 5).map((e) => <Entry key={e.id} entry={e} accounts={state.accounts} />)}</ul>
        ) : <Empty title="Nothing yet">Messages that match your rules will appear here.</Empty>}
      </section>
      {asking && <AutomationConsent state={state} onClose={() => setAsking(false)} />}
    </>
  );
}
