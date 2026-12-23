import { ConversationReply } from "./ConversationReply";
import { useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  ArrowUpRight,
  ArrowRight,
  Check,
  CircleDashed,
  ChevronRight,
  FileText,
  History,
  RefreshCw,
  Undo2,
  Eye,
  FolderOpen,
  PanelRight,
  ChevronDown,
} from "lucide-react";
import { useStudio } from "./service";
import { bots, botHref } from "../centropy/bots/bot-profiles";
import {
  actions,
  checks,
  checkLabels,
  stateFor,
  nextEvents,
  changeEvidence,
  investigate,
  runCheck,
  ledgerFor,
} from "./deal-engine.mjs";
import { dealChecks } from "./native.mjs";
import { dollar } from "./ledger.mjs";
const stringTime = (d) =>
  new Date(d).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const destination = (i) => "https://finnorai.com" + botHref(bots[i]);
const stateLabels = {
  open: "Open",
  pending: "Pending",
  expected: "Awaiting delivery",
  ready: "Ready to verify",
  received: "Awaiting review",
  rejected: "Returned",
  accepted: "Accepted",
  achieved: "Recorded",
  verified: "Verified",
  fulfilled: "Resolved",
};
const past = {
  receive: "Schedule received",
  reject: "Schedule returned",
  accept: "Schedule accepted",
  fulfill: "Request resolved",
  consent: "Parent consent recorded",
  lenderReady: "Lender evidence attached",
  lenderVerify: "Lender consent verified",
  fileReady: "Filing evidence attached",
  fileVerify: "Filing verified",
};
function State({ state }) {
  const done = ["verified", "achieved", "accepted", "fulfilled"].includes(
    state,
  );
  return (
    <span className={"hnState " + (done ? "done" : "")}>
      {done ? <Check /> : <CircleDashed />}
      {stateLabels[state] || state}
    </span>
  );
}
function EvidenceRow({ title, state, detail, number }) {
  return (
    <div className="hnRow">
      <span className="hnRef">{number}</span>
      <div>
        <b>{title}</b>
        <State state={state} />
        {detail && <small>{detail}</small>}
      </div>
    </div>
  );
}
function Inspector({ view, room, index, openIndex, change, tab, setTab }) {
  const [action, pick] = useState(null),
    [text, setText] = useState(""),
    [error, fail] = useState(null);
  const log = room.botEvents || [],
    watch = room.watches || [];
  const available = nextEvents(view)[openIndex];
  const { delivery, request, milestone, lender, file, graph } = view;
  function submit(e) {
    e.preventDefault();
    try {
      const item = {
        action,
        actor: actions[action][1],
        proof: text.trim(),
        at: Date.now(),
      };
      const next = changeEvidence(room, item);
      change(next);
      pick(null);
      setText("");
      fail(null);
    } catch (e) {
      fail(e.message);
    }
  }
  const ledger = ledgerFor(room);
  return (
    <aside className="hnRight" id="deal-inspector" aria-label="Deal inspector">
      <nav aria-label="Deal inspector views">
        {["Evidence", "Activity"].map((t, i) => (
          <button key={t} aria-pressed={tab === i} onClick={() => setTab(i)}>
            {t}
            {i === 1 && log.length > 0 ? <span>{log.length}</span> : null}
          </button>
        ))}
      </nav>
      {tab === 1 ? (
        <section>
          <h3>Review history</h3>
          <p>Test actions stay in this tab. They do not update Centropy.</p>
          {!log.length && !watch.length && (
            <div className="hnQuiet">
              <History />
              No changes yet
            </div>
          )}
          {watch.map((w) => (
            <div key={w.id} className="hnEvent">
              <b>{w.objective || checkLabels[w.index]}</b>
              <span>
                Watch started at {stringTime(w.at)} ·{" "}
                {view.report[w.index].verified ? "Check met" : "Pending"}
              </span>
            </div>
          ))}
          {[...log].reverse().map((ev, i) => (
            <div className="hnEvent" key={ev.at + i}>
              <strong>{past[ev.action]}</strong>
              <span>
                {ev.actor} · {stringTime(ev.at)}
              </span>
              <p>{ev.proof}</p>
              {ev.checks?.map((c, j) => (
                <span key={j}>
                  {checkLabels[c.index]} · {c.met ? "Check met" : "Still open"}
                </span>
              ))}
            </div>
          ))}
          {log.length > 0 && (
            <button
              className="hnMinor"
              onClick={() => {
                change({
                  ...room,
                  botEvents: log.slice(0, -1),
                  rev: room.rev + 1,
                });
                pick(null);
                fail(null);
              }}
            >
              <Undo2 />
              Undo last test event
            </button>
          )}
        </section>
      ) : (
        <section>
          <div className="hnLine">
            <h3>
              {["Closing file", "Delivery record", "Customer links"][openIndex]}
            </h3>
            <a className="hnMinor" href="#world">
              Sources
              <ArrowUpRight />
            </a>
          </div>
          {!room.example ? (
            <>
              {room.checks
                .filter((t) =>
                  openIndex === 2
                    ? t.wait.length
                    : openIndex === 0
                      ? t.area === "Closing"
                      : t.area !== "Closing",
                )
                .map((t) => (
                  <div className="hnEvent" key={t.id}>
                    <b>{t.title}</b>
                    <span>
                      {t.owner} · {t.id}
                    </span>
                  </div>
                ))}
              <p>This deal uses the checks and evidence in your notebook.</p>
              <a className="hnPrimary" href="#work">
                Review Work
                <ArrowUpRight />
              </a>
            </>
          ) : (
            <>
              {openIndex === 0 && (
                <>
                  <EvidenceRow
                    title={lender.itemText}
                    state={lender.state}
                    number="01"
                  />
                  <EvidenceRow
                    title={file.itemText}
                    state={file.state}
                    number="02"
                    detail={
                      milestone.state === "pending"
                        ? "Waiting on Atlas consent"
                        : null
                    }
                  />
                  <EvidenceRow
                    title="Closing specification"
                    state="Missing"
                    number="03"
                    detail="Independent acceptance required"
                  />
                </>
              )}
              {openIndex === 1 && (
                <>
                  <EvidenceRow
                    title={delivery.description}
                    state={delivery.state}
                    number="01"
                  />
                  <EvidenceRow
                    title="Resolve the seller request"
                    state={request.state}
                    number="02"
                    detail="Requires an accepted deliverable"
                  />
                </>
              )}
              {openIndex === 2 && (
                <>
                  <div className="hnChain">
                    <EvidenceRow
                      title="Atlas customer schedule"
                      state={request.state}
                      number="01"
                    />
                    <EvidenceRow
                      title="Atlas parent consent"
                      state={milestone.state}
                      number="02"
                    />
                    <EvidenceRow
                      title={file.itemText}
                      state={file.state}
                      number="03"
                    />
                  </div>
                  {request.state !== "fulfilled" && (
                    <a className="hnLink" href="#bot/1">
                      Review the schedule in Diligence <ArrowRight />
                    </a>
                  )}
                  {milestone.state === "achieved" &&
                    file.state !== "verified" && (
                      <a className="hnLink" href="#bot/0">
                        Review filing in Closing <ArrowRight />
                      </a>
                    )}
                </>
              )}
              {action && available.includes(action) ? (
                <form className="hnReview" onSubmit={submit}>
                  <small>
                    Simulating the {actions[action][1].toLowerCase()} role
                  </small>
                  <label>
                    {actions[action][0]}
                    <textarea
                      autoFocus
                      required
                      value={text}
                      maxLength={400}
                      rows="3"
                      onChange={(e) => setText(e.target.value)}
                      placeholder="Evidence reference or review note"
                    />
                  </label>
                  {error && <p role="alert">{error}</p>}
                  <div className="hnLine">
                    <button
                      type="button"
                      className="hnMinor"
                      onClick={() => {
                        pick(null);
                        fail(null);
                        setText("");
                      }}
                    >
                      Cancel
                    </button>
                    <button className="hnPrimary" disabled={!text.trim()}>
                      Record test event
                    </button>
                  </div>
                </form>
              ) : (
                available.length > 0 && (
                  <div className="hnControls">
                    <small>Simulate a review</small>
                    {available.map((a, i) => (
                      <button
                        className={i === 0 ? "hnPrimary" : "hnSecondary"}
                        key={a}
                        onClick={() => {
                          pick(a);
                          setText("");
                          fail(null);
                        }}
                      >
                        {actions[a][0]}
                        <ArrowRight />
                      </button>
                    ))}
                  </div>
                )
              )}
              {log.length > 0 && (
                <button className="hnLast" onClick={() => setTab(1)}>
                  <History />
                  {past[log.at(-1).action]}
                  <ChevronRight />
                </button>
              )}
              {openIndex === 1 && request.state === "fulfilled" && (
                <a className="hnLink" href="#bot/2">
                  Trace the next dependency <ArrowRight />
                </a>
              )}
            </>
          )}
          {openIndex === 2 && ledger.report && (
            <div className="hnLedger">
              <div className="hnLine">
                <strong>Customer ledger</strong>
                <a className="hnMinor" href="#screen">
                  Explore <ArrowUpRight />
                </a>
              </div>
              {ledger.report.list.slice(0, 3).map((a) => (
                <div key={a.name}>
                  <div className="hnLine">
                    <span>{a.name}</span>
                    <span>{a.share.toFixed(1)}%</span>
                  </div>
                  <div className="hnTrack">
                    <div style={{ width: a.share + "%" }} />
                  </div>
                </div>
              ))}
              <small>
                {dollar(ledger.report.total)} · {ledger.report.rows} rows
                {ledger.source.scope ? " · Regional subset" : ""}
              </small>
            </div>
          )}
          <details className="hnDetails">
            <summary>Check details</summary>
            <p>{checkLabels[openIndex]}</p>
            <code>{bots[index].packId}</code>
            <p>
              {openIndex === 0
                ? "Eligibility must be true. A missing closing specification keeps the deal ineligible."
                : openIndex === 1
                  ? "No requests may remain open. Receipt and acceptance are separate steps."
                  : "No unresolved links may remain."}
            </p>
            <code>{graph.deal.id}</code>
          </details>
        </section>
      )}
    </aside>
  );
}
function Simulation({ index, Avatar }) {
  const s = useStudio(),
    room = s.r,
    profile = bots[index];
  const [idx, choose] = useState(
      index === 3
        ? (room.watches?.find((w) => w.bot === index)?.index ?? 0)
        : index,
    ),
    [objective, type] = useState(""),
    [tab, setTab] = useState(0),
    [error, fail] = useState(null);
  const key = index + "-" + idx;
  const input = useRef(),
    log = useRef();
  const view = stateFor(room),
    status = view.report[idx];
  const turns = room.botThreads?.[key] || [],
    watch = room.watches?.find((w) => w.index === idx && w.bot === index);
  const [draft, setDraft] = useState("");
  const navigate = (i) => {
    setTab(i);
    document
      .querySelector("#deal-inspector")
      ?.scrollIntoView({ block: "nearest" });
  };
  const turnId = turns.at(-1)?.id;
  useEffect(() => {
    if (log.current) {
      const last = log.current.lastElementChild;
      log.current.scrollTop = last ? last.offsetTop : 0;
    }
  }, [turnId, key]);
  function ask(e) {
    e.preventDefault();
    try {
      const q = draft.trim();
      if (!q) return;
      const latest = turns.at(-1);
      const answer = investigate(room, idx, q, latest?.answer, index);
      const record = {
        id: crypto.randomUUID(),
        q,
        answer,
        rev: room.rev,
        at: Date.now(),
      };
      s.change({
        ...room,
        botThreads: {
          ...room.botThreads,
          [key]: [...turns.slice(-24), record],
        },
      });
      setDraft("");
      fail(null);
      input.current?.focus();
    } catch (e) {
      fail(e.message);
    }
  }
  function toggle() {
    try {
      const watches = [...(room.watches || [])];
      if (watch) watches.splice(watches.indexOf(watch), 1);
      else
        watches.push({
          ...runCheck(room, idx, index === 3 ? objective : undefined),
          bot: index,
        });
      s.change({ ...room, watches });
      fail(null);
    } catch (e) {
      fail(e.message);
    }
  }

  const badge = status.unknown
    ? "No records"
    : status.verified
      ? "Check met"
      : idx === 0
        ? "Not ready"
        : idx === 1
          ? view.rows.length + " open"
          : view.edges.length + " open";
  const headline = [
    view.unmet.length > 0
      ? view.unmet.length +
        " closing " +
        (view.unmet.length === 1 ? "item needs" : "items need") +
        " verification"
      : "A closing specification is still required",
    view.rows.length
      ? view.rows.length +
        " open diligence " +
        (view.rows.length === 1 ? "request" : "requests")
      : "No open requests",
    view.edges.length
      ? view.edges.length +
        " unresolved " +
        (view.edges.length === 1 ? "dependency" : "dependencies")
      : "No open dependencies",
  ][idx];
  const content = room.example
    ? [
        view.unmet
          .map(
            (u) => u.item + (u.state === "ready" ? " (ready for review)" : ""),
          )
          .join(" · ") +
          (view.unmet.length ? ". " : "") +
          "The closing specification has no independent acceptance.",
        view.request.state === "fulfilled"
          ? "The reviewer accepted the schedule and the team resolved the request."
          : view.delivery.state === "received"
            ? "The seller supplied the schedule. It still needs reviewer acceptance."
            : view.delivery.state === "accepted"
              ? "The schedule was accepted. Resolve the outstanding request to clear this dependency."
              : view.delivery.state === "rejected"
                ? "The reviewer returned the schedule. A new version is required."
                : "The seller owes a countersigned Atlas schedule. A reviewer must accept it before the request can close.",
        view.edges.length
          ? view.request.state === "fulfilled"
            ? "Atlas consent is still pending. It blocks the subsidiary filing."
            : "Atlas’s schedule holds up parent consent. Without consent, the subsidiary filing stays open."
          : "The dependency chain is clear. Closing still has its own verification requirements.",
      ][idx]
    : status.summary;
  return (
    <div className="hnSplit">
      <section className="hnPrimaryPane">
        <div className="hnTitle">
          <div className="hnFace">
            <Avatar i={index} mode="tile" />
          </div>
          <div>
            <small>
              {room.name} <span>/</span>{" "}
              {room.example ? "Sample deal" : "Local deal"}
            </small>
            <h1>{profile.name}</h1>
          </div>
        </div>
        {index === 3 && (
          <div className="hnMission">
            <label>
              Verification check
              <select
                value={idx}
                onChange={(e) => {
                  choose(+e.target.value);
                  fail(null);
                  type("");
                  setTab(0);
                }}
              >
                {checkLabels.map((l, i) => (
                  <option key={l} value={i}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Objective
              <input
                value={watch?.objective || objective}
                disabled={!!watch}
                onChange={(e) => type(e.target.value)}
                placeholder={dealChecks[checks[idx]].sample}
              />
            </label>
          </div>
        )}
        <div
          className={"hnSummary " + (turns.length ? "hnCondensed" : "")}
          aria-live="polite"
        >
          <div className="hnLine">
            <span className={"hnFlag " + (status.verified ? "pass" : "")}>
              <i />
              {badge}
            </span>
            <button className="hnMinor" onClick={() => navigate(0)}>
              <PanelRight />
              Evidence
            </button>
          </div>
          <h2>{status.unknown ? "Add a check to this deal" : headline}</h2>
          <p>{content}</p>
          <div className="hnLine hnWatch">
            <button
              className="hnSecondary"
              aria-pressed={!!watch}
              onClick={toggle}
            >
              <Eye />
              {watch ? "Stop watching" : "Watch this check"}
            </button>
            {watch ? (
              <span>
                {status.verified
                  ? "Check met · no sign-off"
                  : "Watching this deal"}
              </span>
            ) : (
              <span className="hnCaption">Updates with new evidence</span>
            )}
          </div>
        </div>
        <div
          className="hnLog"
          ref={log}
          role="log"
          aria-label="Investigation"
          tabIndex={turns.length ? 0 : -1}
        >
          {!turns.length ? (
            <p className="hnStart">
              Ask about{" "}
              {idx === 0
                ? "a blocker, missing proof or the target date"
                : idx === 1
                  ? "delivery, acceptance or outstanding evidence"
                  : "an account, a delay or revenue at risk"}
              . Then change the evidence and check again.
            </p>
          ) : (
            turns.map((t) => (
              <div className="hnTurn" key={t.id}>
                <div className="hnAsk">{t.q}</div>
                <div className="hnAuthor">
                  <Avatar i={index} />
                  {profile.name}
                  <small>
                    {stringTime(t.at)}
                    {!t.answer.kind && t.rev !== room.rev
                      ? " · Earlier records"
                      : ""}
                  </small>
                </div>
                {t.answer.kind ? (
                  <ConversationReply
                    answer={t.answer}
                    active={index}
                    inspect={() => navigate(0)}
                  />
                ) : (
                  <>
                    <div className="hnAnswer">
                      {t.answer.lines.map((a, i) => (
                        <p key={i}>{a}</p>
                      ))}
                    </div>
                    <div className="hnCites">
                      {t.answer.sources.map((label) =>
                        label.match(/^S\d+ /) ? (
                          <a key={label} href={"#world/" + label.split(" ")[0]}>
                            <FileText />
                            {label}
                          </a>
                        ) : (
                          <button
                            key={label}
                            onClick={() => {
                              if (label === "Review log") navigate(1);
                              else {
                                let i = [
                                  "Closing register",
                                  "Requests",
                                  "Dependencies",
                                ].indexOf(label);
                                if (i === idx || i === -1) navigate(0);
                                else location.hash = "bot/" + i;
                              }
                            }}
                          >
                            <FolderOpen />
                            {label}
                          </button>
                        ),
                      )}
                      {t.rev !== room.rev && (
                        <button
                          onClick={() => {
                            setDraft(t.q);
                            input.current?.focus();
                          }}
                        >
                          <RefreshCw />
                          Ask again
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            ))
          )}
        </div>
        <div className="hnBottom">
          {error && (
            <p role="alert" className="hnWarn">
              {error}
            </p>
          )}
          <form className="hnCompose" onSubmit={ask}>
            <textarea
              aria-label={"Ask " + profile.name}
              placeholder={"Ask " + profile.name + " about " + room.name + "…"}
              rows="2"
              maxLength={3000}
              ref={input}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                )
                  ask(e);
              }}
            />
            <div className="hnLine">
              <button
                type="button"
                className="hnMinor"
                onClick={() => s.popup({ type: "projects" })}
              >
                <FolderOpen />
                {room.name}
                <ChevronDown />
              </button>
              <button
                type="submit"
                className="hnSend"
                aria-label="Ask this bot"
                disabled={!draft.trim()}
              >
                <ArrowUp />
              </button>
            </div>
          </form>
          <div className="hnFoot">
            Local simulation · Deal records and rules only · No external actions
          </div>
        </div>
      </section>
      <Inspector
        key={idx}
        room={room}
        view={view}
        change={s.change}
        index={index}
        openIndex={idx}
        tab={tab}
        setTab={setTab}
      />
    </div>
  );
}
export function Harness({ index, Avatar }) {
  const { r } = useStudio();
  return (
    <div className="hn">
      <div className="hnTop">
        <div className="hnTabs">
          {bots.map((b, i) => (
            <a
              key={b.slug}
              aria-current={i === index ? "page" : undefined}
              href={"#bot/" + i}
            >
              {b.name}
            </a>
          ))}
        </div>
        <a
          className="hnMinor hnOpen"
          target="_blank"
          rel="noreferrer"
          href={destination(index)}
        >
          Sign in to Centropy
          <ArrowUpRight />
        </a>
      </div>
      <Simulation key={r.key} index={index} Avatar={Avatar} />
    </div>
  );
}
