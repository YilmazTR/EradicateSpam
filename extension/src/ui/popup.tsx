import { render } from "preact";
import { useState } from "preact/hooks";
import { call, messageOf, plural, useAppState } from "./state";

function Popup() {
  const { state, failed } = useAppState();
  const [error, setError] = useState("");
  if (failed) return <p class="note bad" role="alert">Your saved data could not be read.</p>;
  if (!state) return <p role="status">Loading…</p>;
  const on = state.settings.automationEnabled;
  const waiting = state.activity.filter((e) => e.status === "needs-review").length;
  const problems = state.accounts.filter((a) => a.problem).length;
  const open = (hash: string) => { void chrome.tabs.create({ url: chrome.runtime.getURL(`app.html#/${hash}`) }); window.close(); };
  return (
    <main class="stack">
      <h1>EradicateSpam</h1>
      <p>Automatic actions are <strong>{on ? "on" : "off"}</strong>.</p>
      {waiting > 0 && <p>{plural(waiting, "message")} waiting for review.</p>}
      {problems > 0 && <p class="note bad">{plural(problems, "account")} {problems === 1 ? "needs" : "need"} attention.</p>}
      {error && <p class="note bad" role="alert">{error}</p>}
      <div class="stack tight">
        <button type="button" class="primary" onClick={() => open(state.accounts.length ? "dashboard" : "setup")}>{state.accounts.length ? "Open dashboard" : "Set up"}</button>
        {waiting > 0 && <button type="button" onClick={() => open("log?status=needs-review")}>Review messages</button>}
        {on && <button type="button" onClick={() => { call("disableAutomation").catch((e) => setError(messageOf(e))); }}>Turn off automatic actions</button>}
      </div>
    </main>
  );
}

render(<Popup />, document.getElementById("root")!);
