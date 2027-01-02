import type { ProviderId } from "../core/types";
import { CONFIGURED, PROVIDERS } from "../providers/registry";
import { Action, useUi } from "./shared";
import { connect, type AppState } from "./state";

function ProviderCard({ id, state }: { id: ProviderId; state: AppState }) {
  const { attempt } = useUi();
  const info = PROVIDERS[id];
  const connected = state.accounts.filter((a) => a.provider === id);
  const ready = CONFIGURED[id];
  const many = id === "outlook";
  return (
    <section class="card provider" aria-labelledby={`provider-${id}`}>
      <div class="row">
        <h3 id={`provider-${id}`}>{info.label}</h3>
        <span class={`tag ${connected.length ? "done" : ready ? "quiet" : "attention"}`}>
          {connected.length ? "Connected" : ready ? "Available" : "Not set up in this build"}
        </span>
      </div>
      <p>{info.covers}.</p>
      {connected.map((a) => <p key={a.id}><strong>{a.address}</strong></p>)}
      {info.permissions.length > 0 && (
        <details>
          <summary>What you will be asked to allow</summary>
          <dl>{info.permissions.map((p) => <div key={p.name}><dt>{p.name}</dt><dd>{p.why}</dd></div>)}</dl>
        </details>
      )}
      <details>
        <summary>Limits to know about</summary>
        <ul>{info.limits.map((l) => <li key={l}>{l}</li>)}</ul>
      </details>
      {!ready && <p class="note">The person who builds this extension needs to add a client ID for {info.label}. The README explains how.</p>}
      {ready && (many || !connected.length) && (
        <Action class="primary" busy="Waiting for sign-in…" run={() => attempt(async () => {
          const account = await connect(id);
          return `${account.address} is connected. Nothing will be moved until you allow it.`;
        })}>
          {id === "sample" ? "Try the sample mailbox" : connected.length ? "Add another account" : `Allow and connect ${info.label}`}
        </Action>
      )}
    </section>
  );
}

export function Setup({ state }: { state: AppState }) {
  return (
    <>
      <header class="page-head">
        <h1>Set up EradicateSpam</h1>
        <p>You write the rules. Matching messages are moved to Spam or Trash, or marked for you to review. Every move is logged and can be undone while your email service still has the message.</p>
      </header>
      <h2>Choose an account</h2>
      <div class="grid">
        {(Object.keys(PROVIDERS) as ProviderId[]).map((id) => <ProviderCard key={id} id={id} state={state} />)}
      </div>
      <section class="card">
        <h2>What to expect</h2>
        <ul>
          <li>You sign in on Google’s or Microsoft’s own page. EradicateSpam never sees your password.</li>
          <li>It reads the sender, recipients, subject and date. It does not request message text or attachments.</li>
          <li>Messages are checked on this device. There is no EradicateSpam server.</li>
          <li>It never permanently deletes email.</li>
          <li>It checks every few minutes while Chrome is running, so a message may reach your inbox first.</li>
          <li>It only acts on your inbox, and only on the services listed here. It cannot catch every unwanted message.</li>
        </ul>
        {state.accounts.length > 0 && <div class="actions"><a class="button primary" href="#/rules">Next: create a rule</a></div>}
      </section>
    </>
  );
}
