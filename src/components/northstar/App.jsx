import {
  useState as state,
  useRef,
  useEffect as effect,
  useLayoutEffect,
  createContext,
  useContext,
} from "react";
import {
  Bot,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  ClipboardCheck,
  FileText,
  Globe,
  Home,
  Info,
  ListChecks,
  Lock,
  Menu,
  MessageCircle,
  Moon,
  Network,
  Plus,
  Search,
  Settings,
  Sun,
  Users,
  X,
  FileSearch,
} from "lucide-react";
import { BotAvatar } from "../centropy/bots/BotAvatar";
import { botCasings, botFinishes, bots } from "../centropy/bots/bot-profiles";
import { CentropyMark } from "../rebuild/CentropyMark";

import {
  Studio,
  useStudio,
  useEngine,
  ServiceModal,
  ModelButton,
} from "./service";
import { Room, ProjectSelect, ExtraDialog } from "./Room";
import { modeNames, outdated } from "./ledger.mjs";
const login = "/centropy/login";
function Brand() {
  return (
    <a className="brand product" href="#home">
      <CentropyMark />
      Centropy
    </a>
  );
}
const Context = createContext({});
const useApp = () => useContext(Context);
function local(name, init) {
  const key = "finnor.northstar.prefs." + name;
  const [value, set] = state(() => {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? init;
    } catch {
      return init;
    }
  });
  effect(() => {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {}
  }, [value]);
  return [value, set];
}
const go = (to) => {
  if (location.hash.slice(1) === to) {
    window.scrollTo(0, 0);
    return;
  }
  location.hash = to;
};
const link = (to) => "#" + to;
const join = (...c) => c.filter(Boolean).join(" ");

const destinations = [
  ["Deal overview", "home", Home],
  ["Investigations", "thread/0", MessageCircle],
  ["Work", "work", ListChecks],
  ["Investment memo", "packet", FileText],
  ["Source library", "world", Network],
  ["Bots", "bots", Bot],
];
const extras = [
  ["Customer exposure", "screen", ChartNoAxesCombined],
  ["Closing checks", "work/3", ClipboardCheck],
  ["Settings", "settings", Settings],
];

function Avatar({ i = 1, mode = "icon", a }) {
  const { prefs, looks } = useApp();
  return (
    <BotAvatar
      profile={bots[i]}
      paused={prefs.quiet}
      mode={mode}
      appearance={a || looks[i] || bots[i].appearance}
    />
  );
}
function Tag({ children, tone = "" }) {
  return <span className={"tag " + tone}>{children}</span>;
}
function Next({ to, children, style = "", icon: Icon, onClick }) {
  return (
    <a href={link(to)} onClick={onClick} className={"btn " + style}>
      {Icon && <Icon />}
      {children}
    </a>
  );
}
function Items({ items, active, onChange, label }) {
  return (
    <div className="segments" role="group" aria-label={label}>
      {items.map((t, i) => (
        <button key={t} aria-pressed={active === i} onClick={() => onChange(i)}>
          {t}
        </button>
      ))}
    </div>
  );
}
function Title({ cap, children, sub, action }) {
  return (
    <div className="headline">
      <div>
        {cap && <small>{cap}</small>}
        <h1>{children}</h1>
        {sub && <p>{sub}</p>}
      </div>
      {action}
    </div>
  );
}
function Modal({ title, children, close }) {
  const ref = useRef(null);
  effect(() => {
    const el = ref.current;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="modal">
        <div className="row spread">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close dialog" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
function Find() {
  const [q, set] = state("");
  const { close } = useApp();
  const { records } = useStudio();
  const all = [
    ...destinations,
    ...modeNames.map((t, i) => [t, "thread/" + i, MessageCircle]),
    ...records.map((a) => [
      a.name + " · " + a.id,
      "thread/0/" + a.id,
      FileSearch,
    ]),
    ...bots.map((b, i) => [b.name + " bot", "bot/" + i, Bot]),
    ...extras,
  ];
  const filtered = all.filter(([t]) =>
    t.toLowerCase().includes(q.toLowerCase()),
  );
  return (
    <>
      <div className="find">
        <Search />
        <input
          autoFocus
          aria-label="Search deal records"
          value={q}
          placeholder="Search deals, evidence, work and bots"
          onChange={(e) => set(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && filtered.length) {
              close();
              go(filtered[0][1]);
            }
          }}
        />
      </div>
      <div className="menuList">
        {filtered.map(([t, r, I]) => (
          <a key={t} href={link(r)} onClick={close}>
            <I />
            {t}
          </a>
        ))}
        {!filtered.length && <p>No matches. Try “revenue” or “work”.</p>}
      </div>
    </>
  );
}
function feedback(prefs) {
  if (
    prefs.touch &&
    matchMedia("(pointer:coarse)").matches &&
    typeof navigator.vibrate === "function"
  )
    navigator.vibrate(9);
}
export default function Root() {
  const [route, setRoute] = state(location.hash.slice(1) || "home");
  const [page, arg, extra] = route.split("/");
  const [drawer, show] = state(false),
    [modal, open] = state(null),
    [toast, say] = state(null);
  const [prefs, prefer] = local("prefs", { dark: false, quiet: false }),
    [looks, dress] = local("looks", {}),
    [selection, select] = local("choices", {}),
    [notes, note] = local("feedback", "");
  const notify = (message, undo) => {
    say({ message, undo });
    if (/saved|reviewed/i.test(message)) feedback(prefs);
  };
  const engine = useEngine(notify);
  const close = () => {
    show(false);
    open(null);
  };
  effect(() => {
    function navigate() {
      engine.popup(null);
      setRoute(location.hash.slice(1) || "home");
      close();
      say(null);
    }
    function keys(e) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (document.querySelector("dialog[open]")) return;
        show(false);
        open("find");
      }
      if (e.key === "Escape") show(false);
      if (e.key === "Tab" && !document.querySelector("dialog[open]")) {
        const menu = document.querySelector(".expanded .side");
        if (menu) {
          const targets = [...menu.querySelectorAll("a,button,summary")].filter(
            (item) => item.getClientRects().length > 0,
          );
          if (e.shiftKey && document.activeElement === targets[0]) {
            e.preventDefault();
            targets.at(-1)?.focus();
          } else if (!e.shiftKey && document.activeElement === targets.at(-1)) {
            e.preventDefault();
            targets[0]?.focus();
          }
        }
      }
    }
    window.addEventListener("hashchange", navigate);
    window.addEventListener("keydown", keys);
    return () => {
      window.removeEventListener("hashchange", navigate);
      window.removeEventListener("keydown", keys);
    };
  }, []);
  useLayoutEffect(() => {
    const html = document.documentElement;
    html.classList.add("retint");
    document.documentElement.dataset.mode = prefs.dark ? "dark" : "light";
    document.documentElement.classList.toggle("quiet", prefs.quiet);
    void html.offsetHeight;
    html.classList.remove("retint");
  }, [prefs]);
  const prior = useRef(null);
  useLayoutEffect(() => {
    const mq = window.matchMedia("(max-width:1070px)");
    const collapse = () => {
      if (!mq.matches) show(false);
    };
    mq.addEventListener("change", collapse);
    return () => mq.removeEventListener("change", collapse);
  }, [show]);
  useLayoutEffect(() => {
    if (!drawer) return;
    const opener = document.activeElement;
    document.querySelector(".side button.mobile")?.focus();
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, [drawer]);
  useLayoutEffect(() => {
    const sameWorld = page === "world" && prior.current === "world";
    prior.current = page;
    document.title =
      (document.querySelector("h1")?.textContent || "Deal workspace") +
      " · Centropy by Finnor AI";
    if (sameWorld) return;
    if (
      page === "world" &&
      arg !== undefined &&
      matchMedia("(max-width:760px)").matches
    ) {
      const view = document.querySelector(".worldGrid>.stack");
      view?.focus({ preventScroll: true });
      view?.scrollIntoView({ block: "start" });
      return;
    }
    {
      window.scrollTo(0, 0);
      const el = document.querySelector("main");
      el?.focus({ preventScroll: true });
    }
  }, [route, page, arg]);
  effect(() => {
    if (!toast) return;
    const timer = setTimeout(() => say(null), 4800);
    return () => clearTimeout(timer);
  }, [toast]);
  const ctx = {
    route,
    page,
    arg,
    extra,
    prefs,
    prefer,
    looks,
    dress,
    selection,
    select,
    notes,
    note,
    open,
    show,
    drawer,
    close,
    notify,
  };
  return (
    <Context.Provider value={ctx}>
      <Studio.Provider value={engine}>
        <a
          className="skip"
          href="#content"
          onClick={(e) => {
            e.preventDefault();
            document.querySelector("main")?.focus();
          }}
        >
          Skip to content
        </a>
        <div className={"shell " + (drawer ? "expanded" : "")}>
          <Side />
          {drawer && (
            <button
              aria-label="Dismiss navigation"
              className="veil"
              onClick={close}
            />
          )}
          <div className="appContent" inert={drawer || undefined}>
            <Appbar />
            <main
              id="content"
              key={page === "world" || page === "thread" ? page : route}
              tabIndex={-1}
            >
              <Workspace />
            </main>
          </div>
        </div>
        {modal && (
          <Modal
            title={
              modal === "find" ? "Search Centropy" : "About the Centropy demo"
            }
            close={close}
          >
            {modal === "find" ? (
              <Find />
            ) : (
              <>
                <p>
                  Project Northstar is a fictional deal. Explore the customer
                  ledger, check closing documents and build a sample investment
                  memo. Use only fictional data.
                </p>
                <p>
                  This demo runs sample checks in your browser. Draft text and
                  separate notebooks stay in this browser tab. The demo cannot
                  contact a counterparty, approve a transaction or access your
                  firm’s records.
                </p>
                <p>
                  Already a customer? Sign in to open your firm’s separate
                  Centropy workspace.
                </p>
                <div className="row">
                  <a href={login} className="btn ink">
                    Sign in
                  </a>
                  <a className="btn" href="/book-a-demo">
                    Book a demo
                  </a>
                </div>
              </>
            )}
          </Modal>
        )}
        {!engine.persisted && (
          <div role="alert" className="notice">
            Storage full or unavailable. Export your work before leaving.
          </div>
        )}
        {toast && (
          <div
            className={page === "thread" ? "notice answerNotice" : "notice"}
            role="status"
          >
            {toast.message}
            {toast.undo && (
              <button
                onClick={() => {
                  toast.undo();
                  say(null);
                }}
              >
                Undo
              </button>
            )}
          </div>
        )}
        <ServiceModal Modal={Modal}>
          <ExtraDialog />
        </ServiceModal>
      </Studio.Provider>
    </Context.Provider>
  );
}
function Side() {
  const { page, arg, close, open, route } = useApp();
  const { r } = useStudio();
  const count = r.notes.filter((n) => !outdated(n, r)).length;
  function nav([t, path, I]) {
    return (
      <a
        key={t}
        onClick={close}
        href={link(path)}
        aria-current={
          (
            path === "work"
              ? page === "work" && arg !== "3"
              : path === "work/3"
                ? route === path
                : path.split("/")[0] === page
          )
            ? "page"
            : undefined
        }
        className={join(
          "navitem",
          ((path === "work"
            ? page === "work" && arg !== "3"
            : path === "work/3"
              ? route === path
              : path.split("/")[0] === page) ||
            (page === "task" && path === "work") ||
            (page === "mission" && path === "bots")) &&
            "selected",
        )}
      >
        <I />
        {t}
        {path === "packet" && count > 0 && (
          <span
            className="memoCount"
            aria-label={count + " saved finding" + (count === 1 ? "" : "s")}
          >
            {count}
          </span>
        )}
      </a>
    );
  }
  return (
    <aside
      className="side"
      id="main-menu"
      onClick={(e) => {
        if (e.target.closest("a")) close();
      }}
    >
      <div className="row spread">
        <Brand product />
        <button
          className="icon mobile"
          onClick={close}
          aria-label="Close navigation"
        >
          <X />
        </button>
      </div>
      <button
        className="navitem searchbox"
        onClick={() => {
          close();
          open("find");
        }}
      >
        <Search />
        Search <kbd>⌘ K</kbd>
      </button>
      <p className="navcap">Deal room</p>
      <nav aria-label="Deal">{destinations.map(nav)}</nav>
      <p className="navcap">Your bots</p>
      <nav aria-label="Bots">
        {bots.map(({ name }, i) => (
          <a
            key={name}
            className={join(
              "navitem",
              page === "bot" && Number(arg) === i && "selected",
            )}
            href={"#bot/" + i}
            onClick={close}
          >
            <Avatar i={i} />
            {name}
          </a>
        ))}
      </nav>
      <div className="filler" />
      <details
        className="orgMenu"
        open={["screen", "settings"].includes(page) || undefined}
      >
        <summary>
          <Users />
          Workspace
          <ChevronDown />
        </summary>
        <nav aria-label="More">{extras.slice(0, 3).map(nav)}</nav>
        <a className="navitem" href={login}>
          <Lock />
          Sign in to Centropy
        </a>
      </details>
      <a className="navitem toFinnor" href="/" onClick={close}>
        <Globe />
        Finnor AI
      </a>
    </aside>
  );
}
function Appbar() {
  const bus = useStudio();
  const {
    open,
    show,
    prefer,
    prefs,
    page,
    drawer,
    arg: botArg,
    extra: extraBotSource,
  } = useApp();
  return (
    <header className="appbar">
      <button
        className="icon mobile"
        aria-expanded={drawer}
        aria-controls="main-menu"
        aria-label="Open navigation"
        onClick={() => show(true)}
      >
        <Menu />
      </button>
      {page === "bot" ||
      page === "mission" ||
      (page === "thread" &&
        !extraBotSource &&
        ["1", "3", "4", "5"].includes(String(botArg))) ? (
        <a className="hCrumb" href="#bots">
          Centropy <span>/</span> {bus.r.example ? "Demo bots" : "Bots"}
        </a>
      ) : (
        <>
          <ProjectSelect />
          {bus.r.example && <Tag>Fictional deal</Tag>}
        </>
      )}
      <div className="filler" />
      {page !== "bot" && page !== "mission" && <ModelButton />}
      <button
        className="icon mobile"
        aria-label="Search"
        onClick={() => open("find")}
      >
        <Search />
      </button>
      <button
        className="icon"
        aria-label={prefs.dark ? "Light mode" : "Dark mode"}
        onClick={() => prefer({ ...prefs, dark: !prefs.dark })}
      >
        {prefs.dark ? <Sun /> : <Moon />}
      </button>
      <button
        aria-label="About the Centropy demo"
        onClick={() => open("about")}
        className="icon"
      >
        <Info />
      </button>
      <a className="person" aria-label="Workspace settings" href="#settings">
        <Settings />
      </a>
    </header>
  );
}
function Workspace() {
  const { page, arg, extra } = useApp(),
    { r } = useStudio();
  const views = {
      settings: SettingsView,
      bots: Directory,
    },
    View = views[page];
  return Object.hasOwn(views, page) ? (
    <View />
  ) : (
    <Room key={r.key} page={page} arg={arg} extra={extra} Avatar={Avatar} />
  );
}
function Directory() {
  const [k, set] = state(0);
  return (
    <div className="content">
      <Title
        cap="Centropy"
        sub="Choose a responsibility, then define what the bot must bring back."
        action={
          <Next to="bot/3" style="ink" icon={Plus}>
            Custom analysis
          </Next>
        }
      >
        Bots
      </Title>
      <Items
        label="Responsibilities"
        items={["All bots", "Diligence", "Closing", "Custom"]}
        active={k}
        onChange={set}
      />
      <div className="botGrid">
        {[1, 0, 2, 3]
          .filter((i) => !k || [[1], [0, 2], [3]][k - 1].includes(i))
          .map((i) => (
            <div key={i} className="botCard">
              <a href={"#bot/" + i}>
                <div className={"portrait p" + i}>
                  <Avatar i={i} mode="tile" />
                </div>
                <h2>{bots[i].name}</h2>
                <p>{bots[i].responsibility}</p>
              </a>
              <details>
                <summary>
                  Scope <Plus />
                </summary>
                <p>
                  {
                    [
                      "Review outstanding conditions and their evidence.",
                      "Identify evidence gaps and source discrepancies.",
                      "Trace linked accounts and blocked work.",
                      "Set a scope for a question using your selected sources.",
                    ][i]
                  }
                </p>
              </details>
              <details>
                <summary>
                  Appearance <Plus />
                </summary>
                <Appearance i={i} />
              </details>
              <div className="row">
                <Next to={"bot/" + i} style="ink">
                  Open bot
                </Next>
                <Next to="work">View checks</Next>
              </div>
            </div>
          ))}
      </div>
    </div>
  );
}
function Appearance({ i }) {
  const { looks, dress } = useApp(),
    a = looks[i] || bots[i].appearance;
  function put(changes) {
    dress({ ...looks, [i]: { ...a, ...changes } });
  }
  return (
    <div className="stack styleChoice">
      <small>Shell</small>
      <Items
        label="Bot shell"
        items={botCasings.map((s) => s[0].toUpperCase() + s.slice(1))}
        active={botCasings.indexOf(a.casing)}
        onChange={(n) => put({ casing: botCasings[n] })}
      />
      <small>Finish · {a.finish}</small>
      <div className="row">
        {Object.entries(botFinishes).map(([f, c]) => (
          <button
            key={f}
            style={{ background: c }}
            aria-label={f}
            aria-pressed={f === a.finish}
            onClick={() => put({ finish: f })}
          >
            {f === a.finish && <Check />}
          </button>
        ))}
      </div>
      <button className="link" onClick={() => put(bots[i].appearance)}>
        Restore original
      </button>
    </div>
  );
}

function SettingsView() {
  const { prefs, prefer } = useApp();
  const model = useStudio();
  return (
    <div className="content narrow stack">
      <Title cap="Centropy by Finnor AI">Workspace settings</Title>
      {["dark", "quiet"].map((key, i) => (
        <label className="recordRow" key={key}>
          <div>
            {i ? "Reduce motion" : "Dark workspace"}
            <small>
              {i
                ? "Keep bot portraits and transitions still."
                : "Use a darker palette inside Centropy."}
            </small>
          </div>
          <input
            type="checkbox"
            checked={prefs[key]}
            onChange={() => prefer({ ...prefs, [key]: !prefs[key] })}
          />
        </label>
      ))}
      {typeof navigator.vibrate === "function" &&
        matchMedia("(pointer:coarse)").matches && (
          <label className="recordRow">
            <div>
              Touch feedback
              <small>
                Use a short vibration for draft saves and review confirmations
                on supported devices.
              </small>
            </div>
            <input
              type="checkbox"
              checked={!!prefs.touch}
              onChange={(e) => prefer({ ...prefs, touch: e.target.checked })}
            />
          </label>
        )}
      <h3>Bot workspace</h3>
      <ModelButton full />
      <p>
        Bots use your Centropy workspace and its existing permissions. Notebook
        entries stay in this tab.
      </p>
      <div className="wireActions">
        <button
          className="btn"
          onClick={() => model.popup({ type: "projects" })}
        >
          Manage deals
        </button>
        <button className="btn" onClick={() => model.popup({ type: "delete" })}>
          Delete current deal
        </button>
      </div>
    </div>
  );
}
