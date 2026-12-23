import Image from "next/image";
import { ConversationReply } from "./ConversationReply";
import { Harness } from "./Harness";
import { useState, useRef, useEffect, useLayoutEffect } from "react";
import {
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Copy,
  Download,
  FilePlus2,
  FileSpreadsheet,
  FileText,
  Files,
  FolderClosed,
  FolderPlus,
  History,
  Link2,
  LockKeyhole,
  MessageCircle,
  NotebookPen,
  Paperclip,
  PencilLine,
  Plus,
  Printer,
  Search,
  Square,
  Trash2,
  X,
  LoaderCircle,
  ListChecks,
  Network,
} from "lucide-react";
import { ThreadCanvasDivider } from "../centropy/shell/ThreadCanvasDivider";
import { useStudio, ModelButton } from "./service";
import {
  newRoom,
  uid,
  modeNames,
  botMode,
  status,
  addCheck,
  changeTask,
  updateSource,
  outdated,
  packet,
  exposure,
  stress,
  dollar,
} from "./ledger.mjs";
const chat = (mode, id) => "#thread/" + mode + (id ? "/" + id : "");
const modeFor = (t) =>
  t.area === "Closing"
    ? 3
    : t.area === "Dependencies"
      ? 4
      : t.area === "Custom"
        ? 5
        : 1;
const validMode = (n) => (Number.isInteger(+n) && modeNames[+n] ? +n : 0);
const labels = [
  "What do you want to know?",
  "What needs a closer look?",
  "What should the committee consider?",
  "What could hold up closing?",
  "Which relationships should we trace?",
  "What’s the objective?",
];
const prompts = [
  "Ask about your deal…",
  "Describe what you’re checking…",
  "Describe the memo or revision you need…",
  "Ask about a condition, owner or deadline…",
  "Ask how customers or work items depend on each other…",
  "Give Centropy a task and your constraints…",
];
function RecordIcon({ record }) {
  if (record?.kind === "ledger") return <FileSpreadsheet />;
  return record?.id.startsWith("W") ? <ListChecks /> : <FileText />;
}
function saveText(name, text) {
  const tag = document.createElement("a");
  tag.href = URL.createObjectURL(
    new Blob([text], { type: "text/plain;charset=utf-8" }),
  );
  tag.download = name;
  tag.click();
  setTimeout(() => URL.revokeObjectURL(tag.href), 5000);
}
export function ProjectSelect() {
  const { r, popup } = useStudio();
  return (
    <button
      className="row projectName dealName"
      onClick={() => popup({ type: "projects" })}
    >
      <span className="north">
        <Image
          unoptimized
          src="/marketing/northstar.svg"
          width="25"
          height="25"
          alt=""
        />
      </span>
      <span>
        {r.example && r.name === "Project Northstar" ? (
          <>
            <span className="projectPrefix">Project </span>Northstar
          </>
        ) : (
          r.name
        )}
      </span>
      <ChevronDown />
    </button>
  );
}
function Action({ children, action, icon: I = Plus, primary = false }) {
  return (
    <button
      type="button"
      className={"btn" + (primary ? " ink" : "")}
      onClick={action}
    >
      <I />
      {children}
    </button>
  );
}
export function Ask({ mode = 0, small = false, enter = false }) {
  const s = useStudio(),
    q = s.draft(mode),
    refs = s.selected(mode),
    field = useRef();
  const running = s.busy?.n === mode;
  function send() {
    if (!q.trim() || s.busy) return;
    if (s.send(mode) && enter) location.hash = chat(mode);
  }
  useLayoutEffect(() => {
    field.current.style.height = "auto";
    field.current.style.height =
      Math.min(field.current.scrollHeight, small ? 83 : 138) + "px";
  }, [q, mode, small]);
  return (
    <div className="askShell">
      {s.failed?.n === mode && (
        <p role="alert" className="wireError">
          {s.failed.message}
        </p>
      )}
      <div className="freeAsk" aria-busy={running}>
        <textarea
          aria-label="Ask Centropy"
          rows="1"
          maxLength={3000}
          ref={field}
          value={q}
          readOnly={running}
          placeholder={prompts[mode]}
          onChange={(e) => s.write(mode, e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="askRail">
          <button
            aria-label="Add a source"
            title="Add a source"
            onClick={() => s.popup({ type: "source", mode })}
          >
            <Plus />
          </button>
          <button
            aria-label={"Choose evidence · " + refs.length + " selected"}
            onClick={() => s.popup({ type: "choose", mode })}
          >
            <Paperclip />
            {refs.length} {refs.length === 1 ? "record" : "records"}
          </button>
          <div className="filler" />
          <ModelButton />
          {running ? (
            <button
              className="askGo"
              aria-label="Stop response"
              onClick={s.stop}
            >
              <Square fill="currentColor" />
            </button>
          ) : (
            <button
              className="askGo"
              disabled={!q.trim() || !!s.busy}
              title="Ask Centropy in this tab"
              aria-label="Ask Centropy in this tab"
              onClick={send}
            >
              <ArrowUp />
            </button>
          )}
        </div>
      </div>
      {!small && (
        <small className="privacyLine">
          Offline notebook · Answers use only this tab’s sample records.
        </small>
      )}
    </div>
  );
}
function Tokens({ text, refs, inspect }) {
  return text.split(/(\[[SWC]\d+\]|\*\*[^*\n]+\*\*)/g).map((t, i) =>
    t.startsWith("[") && refs.includes(t.slice(1, -1)) ? (
      <button
        className="inlineRef"
        key={i}
        onClick={() => inspect(t.slice(1, -1))}
      >
        {t.slice(1, -1)}
      </button>
    ) : t.startsWith("**") ? (
      <b key={i}>{t.slice(2, -2)}</b>
    ) : (
      t
    ),
  );
}
function Result({ t, inspect, compact }) {
  const s = useStudio(),
    { r } = s;
  if (t.conversation)
    return (
      <article className="liveTurn">
        <div className="theirQuestion">{t.q}</div>
        <div className="byAgent">
          <span className="opal" />
          Centropy
        </div>
        <ConversationReply answer={t.conversation} />
      </article>
    );
  const stale = outdated(t, r),
    saved = r.notes.find((n) => n.id === t.id);
  const add = () => {
    if (stale || saved || !t.refs.length) return;
    s.change((old) => ({
      ...old,
      notes: [...old.notes, { ...t, title: t.q, note: "" }],
    }));
    s.notify("Finding added to memo");
  };
  return (
    <article className="liveTurn">
      <div className="theirQuestion">{t.q}</div>
      <div className="byAgent">
        <span className="opal" />
        Centropy{" "}
        <small>
          {t.model === "Centropy simulation"
            ? "Deal simulation"
            : "Saved conversation"}
        </small>
      </div>
      <div className="plainResult">
        {stale ? (
          t.text
        ) : (
          <Tokens text={t.text} refs={t.refs} inspect={inspect} />
        )}
      </div>
      {stale ? (
        <div className="wireError">
          Evidence changed since this answer.{" "}
          <button onClick={() => s.write(t.mode, t.q)}>
            Use question again
          </button>
        </div>
      ) : !t.refs.length && t.sources?.length ? (
        <div className="answerRefs">
          {t.sources.map((c) => (
            <button
              key={c}
              onClick={() =>
                (location.hash =
                  "bot/" +
                  ({
                    "Closing register": 0,
                    Requests: 1,
                    Dependencies: 2,
                    "Review log": 1,
                  }[c] ?? 3))
              }
            >
              {c} <ChevronRight />
            </button>
          ))}
        </div>
      ) : !t.refs.length ? (
        <small>
          No record was cited. Check the answer before relying on it.
        </small>
      ) : (
        <div className="answerRefs">
          {t.refs.map((id) => (
            <button key={id} onClick={() => inspect(id)}>
              {id} · {t.used.find((u) => u.id === id)?.name}
            </button>
          ))}
        </div>
      )}
      <div className="replyTools">
        <button
          aria-label="Copy answer with citations"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(t.text);
              s.notify("Answer copied");
            } catch {
              saveText("Centropy-finding.txt", t.text);
            }
          }}
        >
          <Copy />
        </button>
        {saved && !stale ? (
          <a href="#packet">
            <Check />
            In memo
          </a>
        ) : (
          !stale &&
          t.refs.length > 0 && (
            <button onClick={add}>
              <Plus />
              Add to memo
            </button>
          )
        )}
        {!compact && (
          <button
            onClick={() =>
              s.popup({
                type: "check",
                initial: t.q,
                area:
                  t.mode === 3
                    ? "Closing"
                    : t.mode === 4
                      ? "Dependencies"
                      : "Diligence",
              })
            }
          >
            <ListChecks />
            Create check
          </button>
        )}
      </div>
      <details className="modelReceipt">
        <summary>Request details</summary>
        <div>
          {t.model} · {t.region}
          <br />
          {new Date(t.time).toLocaleString()} ·{" "}
          {(t.elapsedMs / 1000).toFixed(1)} s{" "}
          {t.tokens && " · " + t.tokens + " tokens"}
          <br />
          {t.requestId && "Request " + t.requestId}
          <br />
          Prior exchanges · {t.contextCount || 0}
          <br />
          Source versions ·{" "}
          {t.used.map((u) => u.id + " v" + u.version).join(", ") || "None"}
        </div>
      </details>
    </article>
  );
}
export function ThreadBody(props) {
  return <NotebookThread {...props} />;
}
function NotebookThread({ mode, inspect, small = false, Avatar }) {
  const s = useStudio(),
    { r } = s,
    log = useRef(),
    items = r.turns.filter((a) => a.mode === mode),
    busy = s.busy?.n === mode,
    bot = botMode.indexOf(mode);
  const lastTurn = items.at(-1);
  useLayoutEffect(() => {
    const el = log.current;
    if (!el) return;
    const last = el.lastElementChild;
    if (lastTurn?.conversation && last) {
      el.scrollTop +=
        last.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    } else el.scrollTop = el.scrollHeight;
  }, [items.length, busy, mode, lastTurn]);
  return (
    <>
      <div
        ref={log}
        className={small ? "exampleLog inlineConversation" : "chatLog"}
        aria-label="Conversation"
        role="log"
        tabIndex={0}
      >
        {!items.length && !busy && (
          <div className={"openQuestion" + (small ? " miniature" : "")}>
            {bot >= 0 && Avatar ? (
              <Avatar i={bot} mode="tile" />
            ) : (
              <span className="opal" />
            )}
            <h2>
              {small
                ? "Ask about " + r.name.replace(/^Project /, "")
                : labels[mode]}
            </h2>
            <p>
              {s.records.length
                ? small
                  ? "Ask about this deal and check the records behind the answer."
                  : s.selected(mode).length +
                    " " +
                    (s.selected(mode).length === 1 ? "record" : "records") +
                    " selected from " +
                    r.name +
                    ". Review the evidence or add your own before asking."
                : "Start with a document, a customer ledger or a question of your own."}
            </p>
            <div className="questionActions">
              <button onClick={() => s.popup({ type: "source", mode })}>
                <FilePlus2 />
                Add source
              </button>
              {r.sources.length > 0 && (
                <button onClick={() => s.popup({ type: "choose", mode })}>
                  <Files />
                  Choose records
                </button>
              )}
            </div>
          </div>
        )}
        {items.map((t) => (
          <Result key={t.id} t={t} inspect={inspect} compact={small} />
        ))}
        {busy && (
          <div className="liveTurn">
            <div className="theirQuestion">{s.busy.q}</div>
            <div className="byAgent" role="status">
              <LoaderCircle className="whirl" />
              Checking Centropy…
            </div>
          </div>
        )}
      </div>
      <Ask mode={mode} small={small} />
    </>
  );
}
function RecordRow({ record, onClick, active = false }) {
  return (
    <button className={"wireRow" + (active ? " active" : "")} onClick={onClick}>
      <RecordIcon record={record} />
      <span>
        {record.name}
        <small>
          {record.id} · v{record.version}
          {record.kind === "ledger" ? " · Customer ledger" : ""}
        </small>
      </span>
      <ChevronRight />
    </button>
  );
}
export function RecordPanel({ id, close, mode = 0, onAsk }) {
  const s = useStudio(),
    item = s.records.find((a) => a.id === id);
  if (!item)
    return (
      <>
        <p>This record is no longer available.</p>
        {close && (
          <button className="btn" onClick={close}>
            All records
          </button>
        )}
      </>
    );

  return (
    <div className="singleRecord">
      {close && (
        <button className="smallText" onClick={close}>
          <ChevronLeft />
          All records
        </button>
      )}
      <div className="recordFront">
        <RecordIcon record={item} />
        <div>
          <b>{item.name}</b>
          <small>
            {item.id} · Version {item.version}
          </small>
        </div>
      </div>
      {item.scope && <small>{item.scope}</small>}
      {item.kind === "ledger" ? (
        <>
          <div className="ledgerProof">
            <Ledger current={item} mini />
          </div>
          <details className="raw">
            <summary>View source rows</summary>
            <div className="recordRead">{item.content}</div>
          </details>
        </>
      ) : (
        <div className="recordRead">{item.content}</div>
      )}
      <div className="wireActions">
        <button
          className="btn"
          onClick={() => {
            s.choose(mode, [id]);
            s.popup(null);
            if (onAsk) onAsk();
            else location.hash = chat(mode).slice(1);
          }}
        >
          <MessageCircle />
          Ask about this
        </button>
        {id.startsWith("S") && (
          <button
            className="btn"
            onClick={() => s.popup({ type: "source", source: item, mode })}
          >
            <PencilLine />
            Revise
          </button>
        )}
        {id.startsWith("W") && (
          <a className="btn" href="#work" onClick={() => s.popup(null)}>
            Open checks
          </a>
        )}
      </div>
    </div>
  );
}
export function SourceList({ inspect, mode, work = true }) {
  const s = useStudio(),
    [q, query] = useState("");
  const records = (work ? s.records : s.r.sources).filter((u) =>
    (u.name + " " + u.content + " " + u.id)
      .toLowerCase()
      .includes(q.toLowerCase()),
  );
  return (
    <div className="recordDirectory">
      <div className="wireSearch">
        <Search />
        <input
          type="search"
          placeholder="Search source text…"
          aria-label="Search records"
          value={q}
          onChange={(e) => query(e.target.value)}
        />
      </div>
      {records.map((record) => (
        <RecordRow
          key={record.id}
          record={record}
          onClick={() => inspect(record.id)}
        />
      ))}
      {!records.length && (
        <p className="subtle">
          {q
            ? "No records match this search."
            : "Add the first source to this deal."}
        </p>
      )}
      <button
        className="smallText"
        onClick={() => s.popup({ type: "source", mode })}
      >
        <Plus />
        Add source
      </button>
    </div>
  );
}
function Conversation({ mode, source, Avatar }) {
  const s = useStudio(),
    [focused, show] = useState(source),
    [evidence, tab] = useState(!!source),
    pane = useRef(null);
  useLayoutEffect(() => {
    show(source);
    tab(!!source);
  }, [source, mode]);
  function inspect(id) {
    show(id);
    tab(true);
    requestAnimationFrame(() => {
      if (pane.current) {
        pane.current.scrollTop = 0;
        pane.current.focus({ preventScroll: true });
      }
    });
  }
  function ask() {
    tab(false);
    requestAnimationFrame(() =>
      document.querySelector(".chatCol textarea")?.focus(),
    );
  }
  return (
    <div className="dealing liveRoom">
      <div className="caseTitle">
        <div className="caseTitleText">
          <FolderClosed />
          <h1>{modeNames[mode]}</h1>
          <ChevronDown />
          <select
            aria-label="Investigation mode"
            value={mode}
            onChange={(e) => (location.hash = chat(e.target.value))}
          >
            {modeNames.map((m, i) => (
              <option key={m} value={i}>
                {m}
              </option>
            ))}
          </select>
        </div>
        <div className="filler" />
        <button
          className="quietAction"
          aria-label="Conversation history"
          onClick={() => s.popup({ type: "history", mode })}
        >
          <History />
          <span>History</span>
        </button>
        <button
          className="quietAction"
          aria-label="Create check"
          onClick={() =>
            s.popup({
              type: "check",
              area:
                mode === 3
                  ? "Closing"
                  : mode === 4
                    ? "Dependencies"
                    : "Diligence",
            })
          }
        >
          <Plus />
          <span>New check</span>
        </button>
      </div>
      <div className="mobileSwitch">
        <div className="segments">
          {["Chat", "Evidence"].map((name, n) => (
            <button
              key={n}
              onClick={() => tab(!!n)}
              aria-pressed={evidence === !!n}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div className={"chatBoard panel" + Number(evidence)}>
        <div className="chatCol" id="ct-workspace-thread">
          <NotebookThread mode={mode} inspect={inspect} Avatar={Avatar} />
        </div>
        <ThreadCanvasDivider />
        <div
          className="evidenceCol"
          ref={pane}
          id="ct-workspace-canvas"
          tabIndex={-1}
        >
          <div className="evidenceHead">
            <Files />
            <b>Evidence</b>
            <div className="filler" />
            <button
              className="smallText"
              onClick={() => s.popup({ type: "choose", mode })}
            >
              {s.selected(mode).length} selected
            </button>
          </div>
          {focused ? (
            <div className="recordSheet">
              <RecordPanel
                id={focused}
                onAsk={ask}
                mode={mode}
                close={() => show(null)}
              />
            </div>
          ) : (
            <>
              {mode === 0 && s.r.sources.some((r) => r.kind === "ledger") && (
                <div className="recordSheet compactChart">
                  <Ledger compact />
                </div>
              )}
              {[1, 3, 4].includes(mode) && (
                <div className="recordSheet">
                  <DependencyList limit={3} mode={mode} />
                </div>
              )}
              {mode === 2 && (
                <a href="#packet" className="wireRow">
                  <NotebookPen />
                  Investment memo · {s.r.notes.length} findings
                </a>
              )}
              <SourceList inspect={inspect} mode={mode} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
function ExposureRoom({ arg, scenario }) {
  const s = useStudio(),
    ledgers = s.r.sources.filter((a) => a.kind === "ledger"),
    [id, set] = useState(arg || ""),
    [selection, focus] = useState(""),
    [shock, adjust] = useState(() =>
      /^(?:[1-9]?[0-9]|100)$/.test(scenario || "") ? Number(scenario) : 0,
    );
  const item = ledgers.find((a) => a.id === id) || ledgers.at(-1);
  const roots = item && exposure(item.content, true),
    group =
      roots && (roots.list.find((a) => a.name === selection) || roots.list[0]);
  const trial = group && stress(roots, group, shock);
  const select = (key) => {
    set(key);
    focus("");
    adjust(0);
  };
  const target = (name) => {
    focus(name);
    adjust(0);
  };
  return (
    <div className="content dealCanvas exposureRoom">
      <div className="roomHead">
        <div>
          <small>
            {s.r.name}
            {item ? " · " + item.id + " v" + item.version : ""}
          </small>
          <h1>Customer exposure</h1>
        </div>
        <Action
          primary
          action={() => s.popup({ type: "source", ledger: true })}
        >
          Import ledger
        </Action>
      </div>
      <div className="roomGrid">
        <div className="livePaper ledgerPaper">
          <Ledger
            current={item}
            select={select}
            chosen={group?.name}
            focus={target}
          />
        </div>
        {group ? (
          <aside className="livePaper changeCase">
            <div className="groupTitle">
              <Network />{" "}
              {roots.hasParent ? "Parent exposure" : "Account exposure"}
            </div>
            <select
              value={group.name}
              aria-label="Analyze concentration for"
              onChange={(e) => target(e.target.value)}
            >
              {roots.list.map((g) => (
                <option key={g.name} value={g.name}>
                  {g.name}
                </option>
              ))}
            </select>
            <div className="groupSum">
              <b>{dollar(group.amount)}</b>
              <span>{group.share.toFixed(1)}% of revenue</span>
            </div>
            <div className="groupMembers">
              {group.accounts.map((row) => (
                <div key={row.customer}>
                  <span>{row.customer}</span>
                  <b>{dollar(row.amount)}</b>
                </div>
              ))}
            </div>
            <div className="stressPanel">
              <label htmlFor="scenario">
                Revenue lost from {group.name}
                <b>{shock}%</b>
              </label>
              <input
                id="scenario"
                type="range"
                min="0"
                max="100"
                value={shock}
                onChange={(e) => adjust(+e.target.value)}
              />
              <div className="lostTrack" aria-hidden="true">
                <i style={{ width: 100 - trial.share + "%" }} />
                <i style={{ width: trial.share + "%" }} />
              </div>
              <div className="scenarioLine">
                <span>Revenue remaining</span>
                <b>{dollar(trial.remaining)}</b>
              </div>
              <div className="scenarioLine">
                <span>Reduction · {trial.share.toFixed(1)}%</span>
                <b>{dollar(trial.lost)}</b>
              </div>
              <small>
                Scenario only. All other revenue stays constant. The source
                ledger is unchanged.
              </small>
            </div>
            <button
              className="smallText"
              onClick={() => {
                s.choose(4, [item.id]);
                location.hash = chat(4, item.id);
              }}
            >
              Ask about this ledger <ChevronRight />
            </button>
          </aside>
        ) : (
          <aside className="livePaper">
            <h2>Analyze a customer base</h2>
            <p>
              Start with the columns customer, parent and revenue. Use one row
              per account and USD amounts. Leave parent blank for independent
              customers.
            </p>
            <button
              className="btn"
              onClick={() =>
                saveText("customer-revenue.csv", "customer,parent,revenue\r\n")
              }
            >
              Download CSV template
            </button>
          </aside>
        )}
      </div>
    </div>
  );
}
export function Ledger({
  compact = false,
  mini = false,
  current,
  select,
  chosen,
  focus,
}) {
  const s = useStudio(),
    ledgers = s.r.sources.filter((a) => a.kind === "ledger");
  const [id, set] = useState(""),
    [parent, group] = useState(true),
    [count, top] = useState(3);
  const item = current || ledgers.find((a) => a.id === id) || ledgers.at(-1);
  if (!item)
    return (
      <div className="emptyRecords">
        <FileSpreadsheet />
        <h2>Customer analysis</h2>
        <p>
          Upload a CSV with customer and revenue columns. Group accounts by
          parent to see their combined exposure.
        </p>
        <Action action={() => s.popup({ type: "source", ledger: true })}>
          Import ledger
        </Action>
      </div>
    );
  const report = exposure(item.content, parent);
  const n = Math.min(count, report.list.length),
    portion = report.list.slice(0, n).reduce((tot, x) => tot + x.amount, 0),
    pct = (100 * portion) / report.total;
  const groupLabel = parent && report.hasParent;
  const single = n === 1;
  const show = report.list.slice(0, compact || mini ? 4 : report.list.length);
  return (
    <div className={"ownLedger" + (mini ? " miniLedger" : "")}>
      {!mini && (
        <div className="ledgerName">
          <FileSpreadsheet />
          {ledgers.length > 1 ? (
            <select
              aria-label="Customer ledger"
              value={item.id}
              onChange={(e) => (select || set)(e.target.value)}
            >
              {ledgers.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </select>
          ) : (
            <button onClick={() => s.popup({ type: "scope", id: item.id })}>
              {item.name}
            </button>
          )}
        </div>
      )}
      <div className="ledgerOptions">
        {["By parent", "By account"].map((x, i) => (
          <button
            key={x}
            aria-pressed={parent === !i}
            onClick={() => group(!i)}
          >
            {x}
          </button>
        ))}
      </div>
      <div className="ownNumber">
        <strong>{pct.toFixed(1)}%</strong>
        <span>
          {single
            ? groupLabel
              ? "Largest group"
              : "Largest account"
            : "Top " + n + (groupLabel ? " groups" : " accounts")}
        </span>
      </div>
      <div
        className="ledgerShare"
        role="img"
        aria-label={pct.toFixed(1) + " percent combined share"}
      >
        {report.list.slice(0, Math.max(8, n)).map((a, i) => (
          <div
            key={a.name}
            title={a.name + " · " + a.share.toFixed(1) + "%"}
            style={{
              width: a.share + "%",
              background:
                i < n
                  ? [
                      "#285ecf",
                      "#5285ee",
                      "#87a9f4",
                      "#9ebcfb",
                      "#a6c3ff",
                      "#b4ccfc",
                      "#c0d2fa",
                      "#d3e1ff",
                    ][Math.min(7, i)]
                  : "var(--line)",
            }}
          />
        ))}
      </div>
      {!mini && (
        <label className="wireRange">
          {n === 1 ? "Largest" : "Top " + n} of {report.list.length}
          <input
            aria-label="Number of accounts"
            type="range"
            disabled={report.list.length < 2}
            min="1"
            max={report.list.length}
            value={n}
            onChange={(e) => top(+e.target.value)}
          />
        </label>
      )}
      <div className="ledgerRows">
        {show.map((a, i) => (
          <div key={a.name}>
            <i style={{ background: i < n ? "#5285ee" : "var(--line)" }} />
            {focus && parent ? (
              <button
                className="groupLink"
                aria-pressed={chosen === a.name}
                onClick={() => focus(a.name)}
              >
                {a.name}
              </button>
            ) : (
              <span>{a.name}</span>
            )}
            <span>{dollar(a.amount)}</span>
            <b>{a.share.toFixed(1)}%</b>
          </div>
        ))}
      </div>
      <div className="ledgerTotal">
        <span>
          {report.rows} rows · {dollar(report.total)}
        </span>
        {(compact || mini) && <a href={"#screen/" + item.id}>Full analysis</a>}
      </div>
      {item.scope && <small>{item.scope}</small>}
      {!compact && !mini && (
        <div className="wireActions">
          <button
            className="btn"
            onClick={() => s.popup({ type: "source", source: item })}
          >
            Edit ledger
          </button>
          <button
            className="btn ink"
            onClick={() => {
              s.choose(4, [item.id]);
              location.hash = chat(4, item.id);
            }}
          >
            Investigate these accounts
          </button>
        </div>
      )}
    </div>
  );
}
function CheckForm({ initial, area }) {
  const s = useStudio(),
    [err, why] = useState("");
  function create(e) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      const r = addCheck(s.r, {
        title: f.get("title"),
        owner: f.get("owner"),
        area: f.get("area"),
        wait: f.getAll("wait"),
      });
      s.change(r);
      s.popup(null);
      s.notify("Check created");
      if (!location.hash.startsWith("#thread")) location.hash = "work";
    } catch (e) {
      why(e.message);
    }
  }
  return (
    <form className="wireForm" onSubmit={create}>
      <label>
        What needs checking?
        <input
          name="title"
          required
          autoFocus
          defaultValue={initial?.slice(0, 150) || ""}
          maxLength={150}
          placeholder="Confirm the reseller allocation"
        />
      </label>
      <div className="wirePair">
        <label>
          Owner
          <input
            name="owner"
            required
            placeholder="Team or person"
            maxLength={70}
          />
        </label>
        <label>
          Workstream
          <select name="area" defaultValue={area || "Diligence"}>
            {["Diligence", "Closing", "Dependencies", "Custom"].map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
      </div>
      {!!s.r.checks.length && (
        <>
          <small>Which checks must finish first?</small>
          <div className="wireList">
            {s.r.checks.map((c) => (
              <label className="wireRow" key={c.id}>
                <input type="checkbox" name="wait" value={c.id} />
                <span>
                  {c.title}
                  <small>
                    {c.id} · {c.owner}
                  </small>
                </span>
              </label>
            ))}
          </div>
        </>
      )}
      {err && (
        <p className="wireError" role="alert">
          {err}
        </p>
      )}
      <button className="btn ink">Create check</button>
    </form>
  );
}
function ProofForm({ check }) {
  const s = useStudio(),
    [id, choose] = useState(""),
    [marked, mark] = useState(false),
    src = s.r.sources.find((x) => x.id === id);
  return (
    <div className="wireForm">
      <b>{check.title}</b>
      <p>
        This records a review in this deal room. It cannot issue an approval,
        send a message or close the deal.
      </p>
      {s.r.sources.length ? (
        <>
          <label>
            Supporting source
            <select
              value={id}
              onChange={(e) => {
                choose(e.target.value);
                mark(false);
              }}
            >
              <option value="">Choose evidence</option>
              {s.r.sources.map((src) => (
                <option key={src.id} value={src.id}>
                  {src.name} · v{src.version}
                </option>
              ))}
            </select>
          </label>
          {src && (
            <>
              <div className="recordRead">{src.content}</div>
              <label className="wireRow">
                <input
                  type="checkbox"
                  checked={marked}
                  onChange={(e) => mark(e.target.checked)}
                />
                I reviewed this version against the requirement.
              </label>
            </>
          )}
          <button
            className="btn ink"
            disabled={!marked || !src}
            onClick={() => {
              s.change(changeTask(s.r, check.id, src));
              s.popup(null);
              s.notify("Review recorded");
            }}
          >
            Record review
          </button>
        </>
      ) : (
        <Action action={() => s.popup({ type: "source" })}>
          Add a source first
        </Action>
      )}
    </div>
  );
}
export function ExtraDialog() {
  const s = useStudio(),
    d = s.dialog;
  if (!d) return null;
  if (d.type === "proof") return <ProofForm check={d.check} />;
  if (d.type === "check") return <CheckForm {...d} />;
  if (d.type === "scope") return <RecordPanel id={d.id} mode={d.mode} />;
  if (d.type === "history") {
    const rows = s.r.turns.filter((t) => t.mode === d.mode);
    return (
      <div className="wireForm">
        {rows.length === 0 ? (
          <p>Local conversations will appear here.</p>
        ) : (
          rows
            .slice()
            .reverse()
            .map((t) => (
              <details key={t.id}>
                <summary>{t.q}</summary>
                <p className="plainResult">{t.text}</p>
                <button
                  className="link"
                  onClick={() => {
                    s.write(d.mode, t.q);
                    s.popup(null);
                  }}
                >
                  Use question again
                </button>
              </details>
            ))
        )}
      </div>
    );
  }
  if (d.type === "remove")
    return (
      <div className="wireForm">
        <p>
          Remove {d.source.name} from this deal? Linked findings will become
          outdated and affected checks will reopen.
        </p>
        <button
          className="btn ink"
          onClick={() => {
            s.change(updateSource(s.r, d.source, true));
            s.popup(null);
            s.notify("Source removed");
          }}
        >
          Remove source
        </button>
      </div>
    );
  if (d.type === "delete")
    return (
      <div className="wireForm">
        <p>
          This removes {s.r.name}, its conversations, evidence, checks and memo
          from this browser tab.
        </p>
        <button
          className="btn ink"
          onClick={() => {
            s.stop();
            s.purge();
            s.set((old) => {
              const remaining = old.rooms.filter((v) => v.key !== s.r.key);
              if (!remaining.length)
                remaining.push(newRoom("Project Northstar", true));
              return { rooms: remaining, id: remaining[0].key };
            });
            s.popup(null);
            location.hash = "home";
          }}
        >
          Delete deal from tab
        </button>
      </div>
    );
}
export function DependencyList({ limit, mode, area }) {
  const s = useStudio(),
    { r } = s;
  const subset = area
    ? r.checks.filter((c) => c.area === area)
    : mode === 3
      ? r.checks.filter((c) => c.area === "Closing")
      : mode === 1
        ? r.checks.filter((c) => c.area === "Diligence")
        : r.checks;
  const rows = limit ? subset.slice(0, limit) : subset;
  return (
    <div className="checkGroup">
      {limit && (
        <div className="row spread">
          <b>
            {mode === 3
              ? "Closing checks"
              : mode === 1
                ? "Diligence"
                : "Deal dependencies"}
          </b>
          <a className="smallText" href="#work">
            View all
          </a>
        </div>
      )}
      {rows.map((c) => {
        const name = status(r, c),
          done = name === "Reviewed",
          blocked = name === "Blocked",
          Icon = done ? CheckCircle2 : blocked ? LockKeyhole : CircleDashed;
        return (
          <div key={c.id} className={"caseCheck" + (done ? " checked" : "")}>
            <div className="checkSubject">
              <Icon />
              <div>
                <b>{c.title}</b>
                <small>
                  {c.id} · {c.owner} · {name}
                </small>
              </div>
            </div>
            {c.wait.length > 0 && (
              <div className="chainLinks">
                <Link2 />
                {c.wait.map((id) => {
                  const prev = r.checks.find((t) => t.id === id);
                  return (
                    <button
                      key={id}
                      className={status(r, prev) === "Reviewed" ? "done" : ""}
                      title={prev.title}
                      onClick={() => s.popup({ type: "scope", id })}
                    >
                      {id} · {prev.title}
                    </button>
                  );
                })}
              </div>
            )}
            {!limit && (
              <div className="checkActions">
                {done ? (
                  <>
                    <button
                      onClick={() => s.popup({ type: "scope", id: c.proof.id })}
                    >
                      {c.proof.id} · v{c.proof.version}
                    </button>
                    <button
                      onClick={() => {
                        s.change(changeTask(r, c.id, null));
                        s.notify("Check and dependent reviews reopened");
                      }}
                    >
                      Reopen
                    </button>
                  </>
                ) : !blocked ? (
                  <button onClick={() => s.popup({ type: "proof", check: c })}>
                    Review evidence
                  </button>
                ) : (
                  <span>Waiting on prerequisites</span>
                )}
                <button
                  onClick={() => {
                    const n = modeFor(c);
                    s.choose(n, [
                      ...new Set([...s.selected(n), c.id, ...c.wait]),
                    ]);
                    location.hash = chat(n, c.id);
                  }}
                >
                  Ask Centropy
                </button>
              </div>
            )}
          </div>
        );
      })}
      {!rows.length && (
        <p className="subtle">
          No checks here yet. Add one and choose what it depends on.
        </p>
      )}
    </div>
  );
}
function Workroom({ mode }) {
  const s = useStudio(),
    [filter, set] = useState(
      mode === 3 ? "Closing" : mode === 1 ? "Diligence" : "All",
    ),
    { r } = s;
  const finished = r.checks.filter((t) => status(r, t) === "Reviewed").length;
  return (
    <div className="content dealCanvas">
      <div className="roomHead">
        <div>
          <small>{r.name}</small>
          <h1>Work and dependencies</h1>
        </div>
        <Action
          primary
          action={() =>
            s.popup({
              type: "check",
              area: filter === "All" ? "Diligence" : filter,
            })
          }
        >
          New check
        </Action>
      </div>
      <div className="statRibbon">
        {["Open", "Blocked", "Reviewed"].map((x) => (
          <div key={x}>
            <span>{x}</span>
            <strong>{r.checks.filter((t) => status(r, t) === x).length}</strong>
          </div>
        ))}
      </div>
      <div className="roomGrid">
        <section>
          <div className="ledgerOptions">
            {["All", "Diligence", "Closing", "Dependencies", "Custom"].map(
              (x) => (
                <button
                  aria-pressed={x === filter}
                  key={x}
                  onClick={() => set(x)}
                >
                  {x}
                </button>
              ),
            )}
          </div>
          <DependencyList area={filter === "All" ? null : filter} />
        </section>
        <aside className="livePaper">
          <h2>Review progress</h2>
          <progress value={finished} max={r.checks.length || 1} />
          <p>
            {finished} of {r.checks.length} checks have supporting records.
            Updating a source reopens dependent reviews.
          </p>
          <a className="btn" href="#thread/4">
            <Network />
            Trace dependencies
          </a>
          <a className="btn" href="#thread/3">
            Ask about closing
          </a>
        </aside>
      </div>
    </div>
  );
}
function Sources({ source }) {
  const s = useStudio(),
    [id, focus] = useState(source),
    record = s.r.sources.find((a) => a.id === id) || s.r.sources[0];
  return (
    <div className="content dealCanvas">
      <div className="roomHead">
        <div>
          <small>{s.r.name}</small>
          <h1>Source library</h1>
        </div>
        <Action primary action={() => s.popup({ type: "source" })}>
          Add source
        </Action>
      </div>
      <div className="roomGrid libraryGrid">
        <SourceList
          work={false}
          inspect={(v) => {
            focus(v);
            if (matchMedia("(max-width:760px)").matches)
              s.popup({ type: "scope", id: v });
          }}
        />
        {record && (
          <div className="livePaper">
            <RecordPanel id={record.id} />
            <button
              className="removeSource"
              onClick={() => s.popup({ type: "remove", source: record })}
            >
              <Trash2 />
              Remove source
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
function MemoBoard() {
  const s = useStudio(),
    { r } = s,
    active = r.notes.filter((a) => !outdated(a, r)),
    old = r.notes.filter((a) => outdated(a, r));
  const edit = (id, v) =>
    s.change((o) => ({
      ...o,
      notes: o.notes.map((n) => (n.id === id ? { ...n, note: v } : n)),
    }));
  const remove = (n) => {
    s.change((o) => ({ ...o, notes: o.notes.filter((v) => v.id !== n.id) }));
    s.notify("Finding removed", () =>
      s.change((o) => ({
        ...o,
        notes: o.notes.some((p) => p.id === n.id) ? o.notes : [...o.notes, n],
      })),
    );
  };
  const inspect = (id) => s.popup({ type: "scope", id, mode: 2 });
  return (
    <div className="content dealCanvas ownPacket">
      <div className="roomHead">
        <div>
          <small>Human review required</small>
          <h1>Investment memo</h1>
        </div>
        <div className="wireActions">
          <Action action={() => window.print()} icon={Printer}>
            Print
          </Action>
          <Action
            primary
            action={() => saveText("Centropy-memo.txt", packet(r))}
            icon={Download}
          >
            Save draft
          </Action>
        </div>
      </div>
      <div className="roomGrid">
        <article className="packet surface">
          <small>Centropy · Working draft</small>
          <h2>{r.name}</h2>
          <textarea
            className="memoDraft"
            aria-label="Investment memo text"
            value={r.draft}
            placeholder="Write the case for review, or add a cited finding from a conversation."
            maxLength={14000}
            onChange={(e) => {
              const v = e.target.value;
              s.change((o) => ({ ...o, draft: v }));
            }}
          />
          <div className="paperPrint">{r.draft}</div>
          {active.map((n) => (
            <section className="memoFinding" key={n.id}>
              <div className="findingTop">
                <b>{n.title}</b>
                <button
                  className="icon"
                  aria-label="Remove finding"
                  onClick={() => remove(n)}
                >
                  <X />
                </button>
              </div>
              <p className="plainResult">
                <Tokens text={n.text} refs={n.refs} inspect={inspect} />
              </p>
              <div className="answerRefs">
                {n.refs.map((id) => (
                  <button key={id} onClick={() => inspect(id)}>
                    {id} · {n.used.find((x) => x.id === id)?.name}
                  </button>
                ))}
              </div>
              <textarea
                aria-label="Analyst note"
                placeholder="Add an analyst note…"
                value={n.note}
                onChange={(e) => edit(n.id, e.target.value)}
                maxLength={1400}
              />
              <p className="paperPrint">{n.note}</p>
            </section>
          ))}
          {r.checks.length > 0 && (
            <>
              <h3>Review conditions</h3>
              {r.checks.map((c) => (
                <div className="memoCondition" key={c.id}>
                  <span>
                    {c.title}
                    <small>{c.owner}</small>
                  </span>
                  <span>{status(r, c)}</span>
                </div>
              ))}
            </>
          )}
          <div className="paperPrint">
            {s.records
              .filter((x) => active.some((n) => n.refs.includes(x.id)))
              .map((x) => (
                <p key={x.id}>
                  [{x.id}] {x.name} · v{x.version}
                </p>
              ))}
          </div>
        </article>
        <aside className="livePaper">
          <h2>
            {active.length} {active.length === 1 ? "finding" : "findings"}
          </h2>
          <p>
            Save responses with citations from any investigation. If a source
            changes, affected findings stay out of the next export.
          </p>
          <a className="btn ink" href="#thread/2">
            Draft with Centropy
          </a>
          <a className="btn" href="#work">
            Review conditions
          </a>
          {old.length > 0 && (
            <div className="priorEvidence">
              <b>Outdated · {old.length}</b>
              {old.map((a) => (
                <details key={a.id}>
                  <summary>{a.title}</summary>
                  <p>{a.text}</p>
                  <p>{a.note}</p>
                  <button
                    className="link"
                    onClick={() => {
                      s.write(a.mode, a.q);
                      location.hash = chat(a.mode);
                    }}
                  >
                    Recheck question
                  </button>{" "}
                  <button className="link" onClick={() => remove(a)}>
                    Remove
                  </button>
                </details>
              ))}
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
function Overview({ Avatar }) {
  const s = useStudio(),
    { r } = s;
  return (
    <div className="content dealCanvas dealOverview">
      <div className="roomHead">
        <div>
          <small>
            {r.example ? "Fictional deal" : "This tab"} · {r.sources.length}{" "}
            sources
          </small>
          <h1>{r.name}</h1>
        </div>
        <div className="wireActions">
          <Action
            action={() => s.popup({ type: "projects" })}
            icon={FolderPlus}
          >
            New deal
          </Action>
          <Action primary action={() => s.popup({ type: "source" })}>
            Add source
          </Action>
        </div>
      </div>
      <section className="overviewAsk">
        <div>
          <span className="opal" />
          <h2>What would you like to investigate?</h2>
        </div>
        <Ask mode={0} enter />
        {(r.turns.some((t) => t.mode === 0) || s.busy?.n === 0) && (
          <a className="btn" href="#thread/0">
            Open conversation
          </a>
        )}
      </section>
      <div className="agentRibbon">
        {[0, 1, 2, 3].map((i) => (
          <a key={i} href={"#bot/" + i}>
            <Avatar i={i} />
            <span>{modeNames[botMode[i]]}</span>
          </a>
        ))}
      </div>
      <div className="roomGrid">
        <section>
          <div className="roomHead">
            <h2>Deal records</h2>
            <a className="smallText" href="#world">
              Source library
            </a>
          </div>
          {r.sources.slice(0, 5).map((item) => (
            <RecordRow
              key={item.id}
              record={item}
              onClick={() => s.popup({ type: "scope", id: item.id })}
            />
          ))}
          {!r.sources.length && (
            <p className="subtle">
              Paste an extract or add a file to give your first question
              context.
            </p>
          )}
          <div className="recentHeading">
            <h2>Conversations</h2>
          </div>
          {r.turns.length ? (
            r.turns
              .slice(-5)
              .reverse()
              .map((t) => (
                <a key={t.id} className="wireRow" href={chat(t.mode)}>
                  <MessageCircle />
                  <span>
                    {t.q}
                    <small>
                      {modeNames[t.mode]} · {t.model}
                    </small>
                  </span>
                </a>
              ))
          ) : (
            <a className="wireRow" href="#thread/0">
              <MessageCircle />
              Open a new investigation
            </a>
          )}
        </section>
        <aside className="livePaper">
          <DependencyList limit={3} />
          <Action action={() => s.popup({ type: "check" })}>Add check</Action>
        </aside>
      </div>
    </div>
  );
}
export function Room({ page, arg, extra, Avatar }) {
  const s = useStudio(),
    mode = validMode(arg);
  const source = s.records.some((x) => x.id === extra)
    ? extra
    : extra != null && /^\d+$/.test(extra)
      ? [
          "S1",
          "S2",
          "S2",
          "S1",
          "S3",
          "S4",
          "S5",
          null,
          "S6",
          "S5",
          "S5",
          "S1",
        ][+extra]
      : null;
  if (page === "home") return <Overview Avatar={Avatar} />;
  if (
    page === "bot" ||
    page === "mission" ||
    (page === "thread" && !source && botMode.includes(mode))
  ) {
    const index =
      page === "thread" ? botMode.indexOf(mode) : mode < 4 ? mode : 0;
    return <Harness key={index} index={index} Avatar={Avatar} />;
  }
  if (page === "thread" || page === "replay")
    return (
      <Conversation key={mode} mode={mode} source={source} Avatar={Avatar} />
    );
  if (page === "packet") return <MemoBoard />;
  if (page === "world") return <Sources key={arg || "all"} source={arg} />;
  if (page === "screen")
    return (
      <ExposureRoom
        key={s.r.seq + ":" + arg + ":" + extra}
        arg={arg}
        scenario={extra}
      />
    );
  return <Workroom mode={mode} />;
}
