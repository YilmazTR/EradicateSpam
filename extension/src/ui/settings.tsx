import { useState } from "preact/hooks";
import { parseProtected, SETTING_RANGES } from "../core/store";
import { PROVIDERS } from "../providers/registry";
import { AutomationPanel } from "./dashboard";
import { Action, useUi } from "./shared";
import { call, plural, type AppState } from "./state";

function NumberSetting({ state, name, label, help }: { state: AppState; name: keyof typeof SETTING_RANGES; label: string; help: string }) {
  const { attempt, say } = useUi();
  const [min, max] = SETTING_RANGES[name];
  return (
    <div>
      <label for={name}>{label}</label>
      <input id={name} type="number" min={min} max={max} step={1} value={state.settings[name]} aria-describedby={`${name}-help`}
        onChange={(e) => {
          const input = e.currentTarget;
          const value = input.valueAsNumber;
          if (!Number.isInteger(value) || value < min || value > max) {
            input.value = String(state.settings[name]);
            say(`Enter a whole number from ${min} to ${max}.`, "bad");
            return;
          }
          void attempt(async () => { await call("updateSettings", { [name]: value }); return "Saved."; });
        }} />
      <p id={`${name}-help`} class="small muted">{help} Between {min} and {max}.</p>
    </div>
  );
}

function Protected({ state }: { state: AppState }) {
  const { attempt, say } = useUi();
  const [value, setValue] = useState("");
  const list = state.settings.protectedSenders;
  return (
    <section class="card stack" aria-labelledby="safe-title">
      <h2 id="safe-title">Protected senders</h2>
      <p>Rules never act on these addresses or domains, whatever the rule says.</p>
      <form class="actions" onSubmit={(e) => {
        e.preventDefault();
        const parsed = parseProtected(value);
        if (!parsed) return say("Enter an email address or a domain such as example.com.", "bad");
        void attempt(async () => {
          await call("updateSettings", { protectedSenders: [...list, parsed] });
          setValue("");
          return `${parsed} is protected.`;
        });
      }}>
        <label class="grow">Address or domain <input type="text" value={value} spellcheck={false} autocomplete="off" placeholder="family@example.com" onInput={(e) => setValue(e.currentTarget.value)} /></label>
        <button type="submit">Protect</button>
      </form>
      <ul class="list compact">{list.map((p) => (
        <li key={p} class="match"><span class="entry-main">{p}</span>
          <Action label={`Remove: ${p}`} run={() => attempt(async () => { await call("updateSettings", { protectedSenders: list.filter((x) => x !== p) }); })}>Remove</Action></li>
      ))}</ul>
    </section>
  );
}

export function Settings({ state }: { state: AppState }) {
  const { ask, attempt } = useUi();
  const { settings } = state;

  const disconnect = async (id: string) => {
    const account = state.accounts.find((a) => a.id === id)!;
    const info = PROVIDERS[account.provider];
    if (!(await ask({
      title: `Disconnect ${account.address}?`, confirm: "Disconnect", danger: true,
      body: <><p>EradicateSpam will sign out and delete this account’s log from this device. Messages already moved stay where they are, and undo will no longer be available here.</p><p>Your rules are kept.</p></>,
    }))) return;
    await attempt(async () => {
      const { revoked } = await call("disconnect", { accountId: id, eraseActivity: true });
      const last = !state.accounts.some((a) => a.id !== id && a.provider === account.provider);
      if (last && info.origins.length) await chrome.permissions.remove({ origins: info.origins });
      return revoked || !info.accessPage
        ? `${account.address} is disconnected.`
        : `${account.address} is disconnected from this device. To withdraw consent at ${info.label} too, use the link under “Accounts”.`;
    });
  };

  return (
    <>
      <header class="page-head"><h1>Settings</h1></header>
      <AutomationPanel state={state} />
      <section class="card stack" aria-labelledby="limits-title">
        <h2 id="limits-title">Safety limits</h2>
        <div class="fields">
          <NumberSetting state={state} name="checkEveryMinutes" label="Minutes between checks" help="How often new mail is checked." />
          <NumberSetting state={state} name="maxPerRun" label="Most messages at once" help="If more match in one check, none are moved and automation switches off." />
          <NumberSetting state={state} name="maxPerDay" label="Most automatic moves in 24 hours" help="Automation switches off before passing this." />
        </div>
      </section>
      <Protected state={state} />
      <section class="card stack" aria-labelledby="notify-title">
        <h2 id="notify-title">Notifications</h2>
        <label class="check"><input type="checkbox" checked={settings.notifications} onChange={async (e) => {
          const box = e.currentTarget;
          const on = box.checked;
          await attempt(async () => {
            if (on && !(await chrome.permissions.request({ permissions: ["notifications"] }))) {
              box.checked = false;
              return "Chrome was not given permission to show notifications, so they stay off.";
            }
            await call("updateSettings", { notifications: on });
            if (!on) await chrome.permissions.remove({ permissions: ["notifications"] });
            return on ? "Notifications are on." : "Notifications are off.";
          });
        }} /><span>Tell me when messages are moved, need review, or something goes wrong <span class="muted">(shows counts only, never names or subjects)</span></span></label>
      </section>
      <section class="card stack" aria-labelledby="accounts-title">
        <h2 id="accounts-title">Accounts</h2>
        {!state.accounts.length && <p>No accounts connected. <a href="#/setup">Connect one</a></p>}
        <ul class="list">{state.accounts.map((a) => (
          <li key={a.id} class="account"><div class="entry-main"><p class="entry-title">{a.address}</p><p class="small muted">{PROVIDERS[a.provider].label}</p></div>
            <div class="actions"><Action class="danger" label={`Disconnect ${a.address}`} run={() => disconnect(a.id)}>Disconnect</Action></div></li>
        ))}</ul>
        <p class="small">You can also withdraw access on the <a href={PROVIDERS.gmail.accessPage} target="_blank" rel="noreferrer">Google connections page</a> or the <a href={PROVIDERS.outlook.accessPage} target="_blank" rel="noreferrer">Microsoft permissions page</a>.</p>
      </section>
      <section class="card stack" aria-labelledby="privacy-title">
        <h2 id="privacy-title">Privacy</h2>
        <ul>
          <li>Nothing is sent to the makers of EradicateSpam. It talks only to your email service.</li>
          <li>Your rules and settings are saved in this browser profile.</li>
          <li>The log saves the sender, recipients, subject and dates of matched messages, so you can review and undo. This is stored unencrypted in your browser profile, like browsing history.</li>
          <li>Google tokens are kept by Chrome. Microsoft tokens are kept in memory and disappear when the browser closes.</li>
        </ul>
        <div class="fields"><NumberSetting state={state} name="retentionDays" label="Days to keep the log" help="Older entries are removed and can no longer be undone from here." /></div>
        <div class="actions">
          <Action run={async () => {
            if (!(await ask({
              title: "Clear the review log?", confirm: "Clear log", danger: true,
              body: <p>{plural(state.activity.length, "entry", "entries")} will be removed. You will no longer be able to undo those moves from here. Messages are not affected.</p>,
            }))) return;
            await attempt(async () => { await call("clearActivity"); return "The log is empty."; });
          }}>Clear log</Action>
          <Action class="danger" run={async () => {
            if (!(await ask({
              title: "Erase everything?", confirm: "Erase everything", danger: true,
              body: <p>This signs out of every account and deletes all rules, settings and the log from this device. Your email is not affected. This cannot be undone.</p>,
            }))) return;
            await attempt(async () => {
              await call("eraseAll");
              await chrome.permissions.remove({ origins: Object.values(PROVIDERS).flatMap((p) => p.origins), permissions: ["notifications"] });
              location.hash = "#/setup";
              return "Everything has been erased from this device.";
            });
          }}>Erase everything</Action>
        </div>
      </section>
    </>
  );
}
