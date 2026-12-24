import { appendTurn, threadFor } from "./thread.mjs";
import { modeFocus, repairUnanswered } from "./conversation.mjs";
import { investigate } from "./deal-engine.mjs";
import { createContext, useContext, useEffect, useState } from "react";
import {
  ShieldCheck,
  Check,
  Plus,
  Upload,
  FolderPlus,
  Search,
} from "lucide-react";
import {
  newRoom,
  updateSource,
  allRecords,
  uid,
  historyFor,
} from "./ledger.mjs";
export const Studio = createContext(null);
export const useStudio = () => useContext(Studio);
const storeKey = "finnor.northstar.demo.v1";
function initial() {
  try {
    const d = JSON.parse(sessionStorage.getItem(storeKey));
    if (d?.rooms?.length && d.rooms.some((x) => x.key === d.id))
      return { ...d, rooms: d.rooms.map(repairUnanswered) };
  } catch {}
  const r = newRoom("Project Northstar", true);
  return { id: r.key, rooms: [r] };
}
export function useEngine(notify) {
  const [state, set] = useState(initial),
    r = state.rooms.find((v) => v.key === state.id);
  const [dialog, popup] = useState(null);
  const busy = null,
    [failed, problem] = useState(null);
  const [drafts, edit] = useState({}),
    [scopes, scope] = useState(state.scopes || {}),
    [excluded, exclude] = useState(state.excluded || {}),
    [persisted, persist] = useState(true);
  const records = allRecords(r);
  function change(action, id = r.key) {
    set((old) => ({
      ...old,
      rooms: old.rooms.map((x) =>
        x.key === id ? (typeof action === "function" ? action(x) : action) : x,
      ),
    }));
  }
  useEffect(() => {
    try {
      sessionStorage.setItem(
        storeKey,
        JSON.stringify({ ...state, scopes, excluded }),
      );
      persist(true);
    } catch {
      try {
        sessionStorage.removeItem(storeKey);
      } catch {}
      persist(false);
    }
  }, [state, scopes, excluded]);
  function position(n) {
    return r.key + ":" + n;
  }
  function write(n, s) {
    edit((old) => ({ ...old, [position(n)]: s }));
  }
  function selected(n) {
    const ids = scopes[position(n)];
    return records.filter((s) => !ids || ids.includes(s.id)).map((s) => s.id);
  }
  function choose(n, ids) {
    scope((old) => ({ ...old, [position(n)]: ids }));
  }
  function purge() {
    const clear = (old) =>
      Object.fromEntries(
        Object.entries(old).filter(([id]) => !id.startsWith(r.key + ":")),
      );
    edit(clear);
    scope(clear);
    exclude(clear);
  }
  function switchTo(id) {
    problem(null);
    set((old) => ({ ...old, id }));
    popup(null);
    location.hash = "home";
  }
  function create(name, example = false) {
    const row = newRoom(name.trim(), example);
    set((old) => ({ ...old, rooms: [...old.rooms, row] }));
    switchTo(row.key);
  }
  const recent = (n) => historyFor(r, n, selected(n));
  const include = (n) => !excluded[position(n)];
  const toggle = (n) =>
    exclude((old) => ({ ...old, [position(n)]: !old[position(n)] }));
  function send(n) {
    const q = draft(n).trim(),
      start = performance.now();
    if (!q) return false;
    try {
      const ids = selected(n),
        mode = [1, 1, 1, 0, 2, 0][n] ?? 0;
      const chosen = records.filter((s) => ids.includes(s.id));
      const scope = {
        ...r,
        sources: chosen,
        checks: r.checks.filter((c) => ids.includes(c.id)),
      };
      const thread = include(n) ? threadFor(r, n) : { turns: [] };
      const latest = thread.turns.at(-1);
      const a = investigate(scope, mode, q, latest?.context, modeFocus(n), thread);
      const refs = [
        ...new Set(
          a.sources
            .map((x) => x.split(" ")[0])
            .filter((id) => ids.includes(id)),
        ),
      ];
      const used = chosen
        .filter((c) => refs.includes(c.id))
        .map(({ id, version, name }) => ({ id, version, name }));
      const record = {
        id: uid(),
        q,
        mode: n,
        text: a.lines.join("\n\n"),
        refs,
        used,
        time: Date.now(),
        model: "Centropy simulation",
        region: "In this tab",
        proofVersion: JSON.stringify(r.botEvents || []),
        conversation: a.kind ? a : undefined,
        context: { group: a.group, topics: a.topics, helpTopic: a.helpTopic },
        sources: a.sources,
        contextCount: thread.turns.length,
        elapsedMs: performance.now() - start,
      };
      change(appendTurn(r, record));
      write(n, "");
      problem(null);
      return true;
    } catch (e) {
      problem({ n, message: e.message });
      return false;
    }
  }
  function stop() {
    problem(null);
  }
  const draft = (n) => drafts[position(n)] || "";
  return {
    state,
    set,
    purge,
    r,
    records,
    recent,
    include,
    toggle,
    change,

    busy,
    failed,
    popup,
    dialog,
    choose,
    selected,
    write,
    draft,
    switchTo,
    create,
    send,
    stop,
    notify,
    persisted,
  };
}
export function ModelButton({ full = false }) {
  return (
    <a className="modelState" href="#bots" title="Open the bot directory">
      <ShieldCheck />
      {full ? "Open Centropy bots" : "Bots"}
    </a>
  );
}
function Projects() {
  const s = useStudio();
  return (
    <div className="wireForm">
      <p>
        This demo keeps your questions, evidence and notes in this browser tab.
        Use fictional records only.
      </p>
      <div className="wireList">
        {s.state.rooms.map((r) => (
          <button
            key={r.key}
            className="wireRow"
            onClick={() => s.switchTo(r.key)}
          >
            <FolderPlus />
            <span>
              {r.name}
              <small>
                {r.sources.length} sources · {r.checks.length} checks
              </small>
            </span>
            {r.key === s.r.key && <Check />}
          </button>
        ))}
      </div>
      <form
        className="wireForm"
        onSubmit={(e) => {
          e.preventDefault();
          const name = new FormData(e.currentTarget).get("name")?.trim();
          if (name) s.create(name);
        }}
      >
        <label>
          New sample notebook
          <input
            name="name"
            autoFocus
            required
            maxLength={90}
            placeholder="Deal name"
          />
        </label>
        <button className="btn ink">
          <Plus />
          Create notebook
        </button>
      </form>
      {!s.state.rooms.some((r) => r.example) && (
        <button
          className="link"
          onClick={() => s.create("Project Northstar", true)}
        >
          Load the fictional Northstar deal
        </button>
      )}
    </div>
  );
}
function SourceForm({ source, mode, ledger }) {
  const s = useStudio();
  const [name, title] = useState(source?.name || ""),
    [body, set] = useState(source?.content || ""),
    [kind, select] = useState(source?.kind || (ledger ? "ledger" : "text")),
    [error, fail] = useState(""),
    [working, read] = useState(false);
  async function load(e) {
    const file = e.target.files?.[0];
    if (!file) return;
    read(true);
    try {
      if (!/\.(csv|md|txt)$/i.test(file.name) || file.size > 60000)
        throw Error("Use a small CSV, TXT or Markdown file.");
      const content = await file.text();
      if (content.includes("\0") || content.length > 14000)
        throw Error("Use a text extract under 14,000 characters.");
      title(file.name.slice(0, 120));
      set(content);
      select(
        /\.csv$/i.test(file.name) &&
          /customer/i.test(content.split("\n")[0]) &&
          /revenue/i.test(content.split("\n")[0])
          ? "ledger"
          : "text",
      );
      fail("");
    } catch (err) {
      fail(err.message);
    } finally {
      e.target.value = "";
      read(false);
    }
  }
  function save(e) {
    e.preventDefault();
    try {
      const next = updateSource(s.r, {
        ...source,
        name: name.trim(),
        content: body.trim(),
        kind,
        scope:
          source?.scope && body === source.content ? source.scope : undefined,
      });
      s.change(next);
      if (mode != null && !source)
        s.choose(mode, [...s.selected(mode), next.sources.at(-1).id]);
      s.popup(null);
      s.notify(
        source ? "New source revision saved" : "Source added to " + s.r.name,
      );
    } catch (err) {
      fail(err.message);
    }
  }
  return (
    <form className="wireForm" onSubmit={save}>
      <p>
        Use a fictional sample only. Files stay in this tab. The Northstar bots
        use the original demo records.
      </p>
      <label className="wireUpload">
        <Upload />
        Choose a CSV, TXT or Markdown file
        <input
          disabled={working}
          type="file"
          onChange={load}
          accept=".md,.txt,.csv"
        />
      </label>
      <div className="wirePair">
        <label>
          Source name
          <input
            required
            value={name}
            maxLength={120}
            placeholder="Customer report · Q3"
            onChange={(e) => title(e.target.value)}
          />
        </label>
        <label>
          Record type
          <select value={kind} onChange={(e) => select(e.target.value)}>
            <option value="text">Document or note</option>
            <option value="ledger">Customer revenue CSV</option>
          </select>
        </label>
      </div>
      <label>
        {kind === "ledger" ? "Revenue in USD · parent optional" : "Source text"}
        <textarea
          required
          rows={7}
          value={body}
          onChange={(e) => set(e.target.value)}
          placeholder={
            kind === "ledger"
              ? "customer,parent,revenue\nAcme West,Acme,75000\nAcme East,Acme,51000"
              : "Paste your deal evidence here…"
          }
        />
      </label>
      <small>
        {body.length.toLocaleString()} / 14,000 characters
        {source
          ? " · Updating this source will flag earlier findings and reopen linked checks."
          : ""}
      </small>
      {error && (
        <p role="alert" className="wireError">
          {error}
        </p>
      )}
      <div className="wireActions">
        <button type="button" className="btn" onClick={() => s.popup(null)}>
          Cancel
        </button>
        <button
          className="btn ink"
          disabled={working || !name.trim() || !body.trim()}
        >
          {source ? "Save revision" : "Add source"}
        </button>
      </div>
    </form>
  );
}
function SourceChoice({ mode }) {
  const s = useStudio(),
    ids = s.selected(mode);
  const [filter, f] = useState("");
  return (
    <div className="wireForm">
      <p>
        Choose notebook records. The selected bot also checks the current deal’s
        workflow.
      </p>

      <input
        aria-label="Search sources"
        value={filter}
        onChange={(e) => f(e.target.value)}
        placeholder="Search names or text…"
      />
      <div className="row spread">
        <button
          className="link"
          onClick={() =>
            s.choose(
              mode,
              s.records.map((x) => x.id),
            )
          }
        >
          Select all
        </button>
        <button className="link" onClick={() => s.choose(mode, [])}>
          Clear selection
        </button>
      </div>
      <div className="wireList">
        {s.records
          .filter((x) =>
            (x.name + " " + x.content)
              .toLowerCase()
              .includes(filter.toLowerCase()),
          )
          .map((x) => (
            <label key={x.id} className="wireRow">
              <input
                type="checkbox"
                checked={ids.includes(x.id)}
                onChange={(e) =>
                  s.choose(
                    mode,
                    e.target.checked
                      ? [...ids, x.id]
                      : ids.filter((id) => id !== x.id),
                  )
                }
              />
              <span>
                {x.name}
                <small>
                  {x.id} · v{x.version}
                </small>
              </span>
            </label>
          ))}
      </div>
      <div className="wireActions">
        <button
          className="btn"
          onClick={() => s.popup({ type: "source", mode })}
        >
          <Plus />
          Add source
        </button>
        <button className="btn ink" onClick={() => s.popup(null)}>
          Done · {ids.length}
        </button>
      </div>
    </div>
  );
}
export function ServiceModal({ Modal, children }) {
  const s = useStudio(),
    d = s.dialog;
  if (!d) return null;
  const title = {
    projects: "Deal rooms",
    source: d.source ? "Revise source" : "Add a source",
    choose: "Choose evidence",
    check: "Create a check",
    proof: "Review evidence",
    scope: "Source details",
    remove: "Remove source",
    delete: "Delete this deal?",
    history: "Conversation history",
  }[d.type];
  return (
    <Modal title={title} close={() => s.popup(null)}>
      {d.type === "projects" ? (
        <Projects />
      ) : d.type === "source" ? (
        <SourceForm {...d} />
      ) : d.type === "choose" ? (
        <SourceChoice mode={d.mode} />
      ) : (
        children
      )}
    </Modal>
  );
}
