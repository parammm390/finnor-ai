import { useId } from "react"
import {
  Check,
  FileText,
  FileSpreadsheet,
  Clock3,
  BookOpen,
  FileSearch,
  Landmark,
  FilePenLine,
  X,
} from "lucide-react"
import { accounts, comparison, growth, downside, million, sources, usd } from "./northstar.mjs"
import s from "./Film.module.css"

export const labels = [
  "Financials",
  "Revenue bridge",
  "Cohorts",
  "Sales ledger",
  "Legal checklist",
  "IC register",
  "Regional ledger",
]
const icons = [
  FileSpreadsheet,
  FileText,
  FileSpreadsheet,
  FileSpreadsheet,
  FileText,
  BookOpen,
  FileSpreadsheet,
]
type Inspect = (n: number) => void

export function Source({ n, inspect }: { n: number; inspect: Inspect }) {
  const Icon = icons[n]
  return (
    <button
      type="button"
      className={s.source}
      onClick={() => inspect(n)}
      aria-label={"Inspect " + sources[n].name}
    >
      <Icon size={15} color={Icon === FileSpreadsheet ? "#11845b" : "#376acb"} />
      {labels[n]}
    </button>
  )
}

// Area is proportional to the two contributions. The reveal follows the same
// clock as the transport, so there is no second animation to restart on seek.
function Flow() {
  const id = useId().replace(/[^a-zA-Z0-9]/g, "")
  const { gain, existing, fresh } = growth
  const split = existing / gain
  const a = 112 * split,
    b = 112 - a
  const ribbon = (start: number, end: number, h: number) =>
    "M8 " +
    start +
    " C105 " +
    start +
    " 104 " +
    end +
    " 208 " +
    end +
    " v" +
    h +
    " C104 " +
    (end + h) +
    " 105 " +
    (start + h) +
    " 8 " +
    (start + h) +
    "Z"
  return (
    <div className={s.flow}>
      <div className={s.flowInput}>
        <span>Net growth</span>
        <b>+{million(gain, 1)}</b>
      </div>
      <svg viewBox="0 0 216 184" fill="none" preserveAspectRatio="none" aria-hidden="true">
        <defs>
          {["#2169f7", "#198d89"].map((c, i) => (
            <linearGradient key={c} id={id + i} x1="0%" x2="100%">
              <stop stopColor="#92b6ff" stopOpacity=".48" />
              <stop offset=".56" stopColor={c} stopOpacity=".22" />
              <stop offset="1" stopColor={c} stopOpacity=".59" />
            </linearGradient>
          ))}
          <pattern
            id={id + "h"}
            width="5"
            height="5"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(35)"
          >
            <path d="M0 0V5" stroke="#fff" strokeWidth="1.4" />
          </pattern>
        </defs>
        <rect x="1" y="36" width="8" height="112" rx="3" fill="#243962" />
        {[ribbon(36, 11, a), ribbon(36 + a, 173 - b, b)].map((d, i) => (
          <g key={d} className={i ? s.drawSecond : s.drawFirst}>
            <path d={d} fill={"url(#" + id + i + ")"} />
            <path d={d} fill={"url(#" + id + "h)"} opacity=".36" />
            <rect
              x="207"
              y={i ? 173 - b : 11}
              width="8"
              height={i ? b : a}
              rx="3"
              fill={i ? "#198d89" : "#2169f7"}
            />
          </g>
        ))}
      </svg>
      <div className={s.flowLabels}>
        <div className={s.beatOne}>
          <span>Existing</span>
          <b>+{million(existing, 1)}</b>
        </div>
        <div className={s.beatTwo}>
          <span>New</span>
          <b>+{million(fresh, 1)}</b>
        </div>
      </div>
    </div>
  )
}

export function Growth() {
  return (
    <div className={s.growth}>
      <div className={s.note}>FY25 revenue</div>
      <div className={s.big}>
        {million(growth.end, 1)}
        <span>+{growth.rate} YoY</span>
      </div>
      <Flow />
    </div>
  )
}

export function Difference({ inspect }: { inspect: Inspect }) {
  return (
    <div className={s.difference}>
      <div className={s.note}>Top ten accounts · FY25</div>
      {[
        [2, comparison.low, comparison.cohorts],
        [3, comparison.high, comparison.ledger],
      ].map(([n, pct, amount], i) => (
        <button
          key={n}
          type="button"
          className={s.compare}
          onClick={() => inspect(n)}
          aria-label={"Inspect " + labels[n] + " at " + pct + "%"}
        >
          <span>
            <FileSpreadsheet size={17} />
            {i ? "Ledger · H24" : "Cohorts · E14"}
            <b>{million(amount, 3)}</b>
            <strong>{pct}%</strong>
          </span>
          <span className={s.track}>
            <i style={{ width: pct + "%" }} />
            {i === 1 && (
              <em
                className={s.beatTwo}
                style={{ left: comparison.low + "%", width: comparison.points + "%" }}
              />
            )}
          </span>
        </button>
      ))}
      <div className={s.flag}>
        <FileSearch size={17} /> <b>{comparison.points} percentage points</b> <span>Unresolved</span>
      </div>
    </div>
  )
}

export function Scenario({
  percent,
  change,
  pause,
}: {
  percent: number
  change: (n: number) => void
  pause: () => void
}) {
  const x = downside(percent)
  return (
    <div className={s.scenario}>
      <div className={s.note}>Regional revenue after the decline</div>
      <div className={s.big} aria-live="polite">
        {million(x.remaining)}
        <span>
          {x.lost ? "−" : ""}
          {million(x.lost)}
        </span>
      </div>
      <div className={s.exposure} aria-hidden="true">
        <b style={{ flex: x.total - x.atlas }} />
        <i style={{ flex: x.atlas - x.lost }} />
        <em style={{ flex: x.lost }} />
      </div>
      <div className={s.legend}>
        <span>Other accounts</span>
        <span>Atlas</span>
        <span>Lost</span>
      </div>
      <label className={s.slider}>
        <span>
          Drop in Atlas orders <b>{percent}%</b>
        </span>
        <input
          aria-label="Drop in Atlas orders"
          aria-valuetext={percent + " percent, " + usd(x.lost) + " lost"}
          type="range"
          min="0"
          max="100"
          step="1"
          value={percent}
          onPointerDown={pause}
          onFocus={pause}
          onChange={(e) => change(+e.currentTarget.value)}
          style={{ backgroundSize: percent + "% 4px,100% 4px" }}
        />
      </label>
    </div>
  )
}

export function Memo({ percent, inspect }: { percent: number; inspect: Inspect }) {
  return (
    <div className={s.memo}>
      <div className={s.memoHead}>
        <FilePenLine size={17} />
        Project Northstar · Draft
      </div>
      <h3>Investment memo</h3>
      <p>
        Revenue grew <button onClick={() => inspect(0)}>{growth.rate}</button>. The top ten customer figures
        still differ by <button onClick={() => inspect(3)}>{million(comparison.delta, 3)}</button>.
      </p>
      <p className={s.beatOne}>
        A {percent}% drop in Atlas orders would reduce regional revenue by{" "}
        <button onClick={() => inspect(6)}>{usd(downside(percent).lost)}</button>.
      </p>
      <div className={s.memoFoot}>
        <Clock3 size={15} /> Committee vote pending
      </div>
    </div>
  )
}

export function Findings({ i, percent }: { i: number; percent: number }) {
  const x = downside(percent)
  return (
    <>
      {i === 0 ? (
        <>
          <p>
            Revenue rose from <b>{million(growth.start, 1)}</b> to <b>{million(growth.end, 1)}</b>.
          </p>
          <p className={s.takeaway}>
            Existing customers drove <mark>{Math.round((growth.existing / growth.gain) * 100)}%</mark> of
            growth. New customers added the remaining {million(growth.fresh, 1)}.
          </p>
        </>
      ) : i === 1 ? (
        <>
          <p>
            The top ten totals differ by <mark>{million(comparison.delta, 3)}</mark>. Both reports use the
            same revenue base.
          </p>
          <p className={s.takeaway}>Ask Finance to confirm which accounts roll up to one parent.</p>
        </>
      ) : i === 2 ? (
        <>
          <p>
            Atlas East and West share a parent. Together they account for <mark>{x.share}</mark> of regional
            sales.
          </p>
          <p className={s.takeaway}>
            Adjust the slider to see how much of the {million(x.total)} sample is at risk.
          </p>
        </>
      ) : (
        <>
          <p>
            <b>2 of 4 checks complete.</b> Keep closing on hold.
          </p>
          <div className={s.todo}>
            {["Financial statements", "Entity register", "Signed lender consent", "Committee approval"].map(
              (t, n) => (
                <span key={t}>
                  {n < 2 ? <Check size={16} /> : <Clock3 size={15} />} {t}
                </span>
              ),
            )}
          </div>
        </>
      )}
    </>
  )
}

export function Evidence({ id, select, close }: { id: number; select: Inspect; close: () => void }) {
  const source = sources[id]
  return (
    <>
      <div className={s.inspectHead}>
        <span>
          <Landmark size={17} />
          Northstar sources
        </span>
        <button type="button" className={s.icon} onClick={close} aria-label="Close sources">
          <X size={19} />
        </button>
      </div>
      <div className={s.inspectContent}>
        <nav aria-label="Source files">
          {sources.map((q, n) => (
            <button type="button" key={q.id} aria-pressed={id === n} onClick={() => select(n)}>
              <span>{q.id}</span>
              {labels[n]}
            </button>
          ))}
        </nav>
        <div key={source.id} aria-live="polite" className={s.extract}>
          <small>{source.id} · Fictional record</small>
          <h2>{source.name}</h2>
          {id === 6 ? (
            <table>
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Parent</th>
                  <th>Revenue</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((row) => (
                  <tr key={row.name}>
                    <td>{row.name}</td>
                    <td>{row.parent}</td>
                    <td>{usd(row.amount)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={2}>Regional total</td>
                  <td>{usd(downside(0).total)}</td>
                </tr>
              </tfoot>
            </table>
          ) : (
            <p>{source.content}</p>
          )}
        </div>
      </div>
    </>
  )
}
