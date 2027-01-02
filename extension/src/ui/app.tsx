import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Dashboard } from "./dashboard";
import { Log } from "./log";
import { Rules } from "./rules";
import { Settings } from "./settings";
import { Setup } from "./setup";
import { UiProvider } from "./shared";
import { useAppState } from "./state";

const SCREENS = { dashboard: "Dashboard", rules: "Rules", log: "Review log", settings: "Settings", setup: "Set up" } as const;
type Screen = keyof typeof SCREENS;

function readRoute(): { screen: Screen | null; status: string } {
  const [path, query] = location.hash.replace(/^#\/?/, "").split("?");
  return { screen: path && Object.hasOwn(SCREENS, path) ? (path as Screen) : null, status: new URLSearchParams(query).get("status") ?? "all" };
}

function App() {
  const { state, failed } = useAppState();
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const change = () => { setRoute(readRoute()); window.scrollTo(0, 0); };
    addEventListener("hashchange", change);
    return () => removeEventListener("hashchange", change);
  }, []);
  const screen: Screen = route.screen ?? (state && !state.accounts.length ? "setup" : "dashboard");
  useEffect(() => { document.title = `${SCREENS[screen]} · EradicateSpam`; }, [screen]);
  const waiting = state?.activity.filter((e) => e.status === "needs-review").length ?? 0;
  return (
    <UiProvider>
      <a class="skip" href="#main" onClick={(e) => { e.preventDefault(); document.getElementById("main")?.focus(); }}>Skip to content</a>
      <div class="shell">
        <nav aria-label="Main">
          <p class="brand"><img src="icons/icon48.png" alt="" width="28" height="28" />EradicateSpam</p>
          <ul>{(Object.keys(SCREENS) as Screen[]).map((s) => (
            <li key={s}><a href={`#/${s}`} aria-current={s === screen ? "page" : undefined}>{SCREENS[s]}{s === "log" && waiting > 0 && <span class="count">{waiting}<span class="sr"> waiting for review</span></span>}</a></li>
          ))}</ul>
        </nav>
        <main id="main" tabIndex={-1}>
          {failed ? <p class="note bad" role="alert">Your saved data could not be read. Reload this page. If that does not help, restart Chrome.</p>
            : !state ? <p role="status">Loading…</p>
            : screen === "setup" ? <Setup state={state} />
            : screen === "rules" ? <Rules state={state} />
            : screen === "log" ? <Log key={route.status} state={state} status={route.status} />
            : screen === "settings" ? <Settings state={state} />
            : <Dashboard state={state} />}
        </main>
      </div>
    </UiProvider>
  );
}

render(<App />, document.getElementById("root")!);
