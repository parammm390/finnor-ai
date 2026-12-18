"use client"

import { useEffect, useId, useState } from "react"
import {
  BarChart3,
  BriefcaseBusiness,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  FileSpreadsheet,
  FileText,
  Folder,
  Globe2,
  House,
  Layers,
  Maximize2,
  Moon,
  PanelLeft,
  PieChart,
  Play,
  Sun,
} from "lucide-react"
import { BotAvatar } from "../centropy/bots/BotAvatar"
import { bots } from "../centropy/bots/bot-profiles"
import { CentropyMark } from "../rebuild/CentropyMark"
import { Modal } from "./Modal"
import { DemoLink } from "./DemoLink"
import common from "./PrivateEquityPublicPage.module.css"
import s from "./DealPreview.module.css"

const cases = [
  {
    title: "Revenue analysis",
    icon: BarChart3,
    question: "How has Northstar’s revenue changed over the last year?",
    answer: (
      <>
        Revenue grew <strong>18.1% year over year</strong>, from $40.8M to $48.2M. Existing customers
        accounted for $5.1M of the $7.4M increase.
      </>
    ),
    trail: "Compared the last two reporting periods",
    follow: "What drove the rest of the growth?",
    reply: "New customers added $2.3M. The two groups together account for the full $7.4M increase.",
    sources: [
      [
        "Financials.xlsx",
        "Income statement · Row 8",
        "Revenue for the 12 months ended December was $48.2M, up from $40.8M a year earlier. EBITDA rose from $8.0M to $9.6M.",
      ],
      [
        "Revenue bridge.pdf",
        "Customer bridge · Page 4",
        "Opening revenue of $40.8M, plus $5.1M net expansion from existing accounts and $2.3M from new customers, gives $48.2M.",
      ],
    ],
    lesson: "Trace an answer to the figures behind it.",
    note: "Centropy compares two reporting periods. Open the workbook or the customer bridge to check the calculation.",
  },
  {
    title: "Customer concentration",
    icon: PieChart,
    question: "Do the customer report and the ledger agree?",
    answer: (
      <>
        The top ten accounts represent <strong>32% of revenue</strong> in the report and <strong>35%</strong>{" "}
        in the ledger. The difference is still open.
      </>
    ),
    trail: "Checked both year-end records",
    follow: "What should we request?",
    reply:
      "Ask for the customer ID mapping and a year-end export using the same account groups. Keep both figures visible until they reconcile.",
    sources: [
      [
        "Cohorts.xlsx",
        "Annual customer report · v7",
        "The ten largest customers represent 32% of total revenue. The customer grouping rules are missing.",
      ],
      [
        "Ledger.xlsx",
        "General ledger · v18",
        "The year-end ledger puts 35% of revenue in its ten largest accounts. The account mapping is pending.",
      ],
    ],
    lesson: "Keep disagreements visible.",
    note: "Two records tell different stories. The deal team needs to reconcile customer IDs before relying on the number.",
  },
  {
    title: "IC preparation",
    icon: FileText,
    question: "What still needs a decision before committee?",
    answer: (
      <>
        The growth figures are supported. <strong>Customer concentration</strong> still needs a reviewer. I’d
        keep the downside case open in the memo.
      </>
    ),
    trail: "Matched the draft to its source files",
    follow: "Has the committee voted?",
    reply: "No vote or final decision is recorded. Only authorized committee members can make that decision.",
    sources: [
      [
        "IC memo.pdf",
        "Draft · Page 2",
        "Revenue of $48.2M is supported by the income statement. The concentration range remains an open diligence item.",
      ],
      [
        "Review log.xlsx",
        "Committee questions · Row 3",
        "The deal lead needs to explain how losing a top account would affect the downside case. No vote has been recorded.",
      ],
    ],
    lesson: "Prepare the decision for review.",
    note: "The draft preserves the open question. Your investment committee controls the vote and any conditions it sets.",
  },
  {
    title: "Closing readiness",
    icon: BriefcaseBusiness,
    question: "Can the team close Project Northstar?",
    answer: (
      <>
        Two of four checks are complete. <strong>Lender consent and committee approval</strong> are still
        outstanding. The deal remains on hold.
      </>
    ),
    trail: "Reviewed four closing conditions",
    follow: "Who owns the open items?",
    reply:
      "Counsel needs to attach the signed consent. The deal lead needs to bring the open question back to committee for a recorded decision.",
    sources: [
      [
        "Conditions.xlsx",
        "Closing tracker · v3",
        "The financial statements and corporate records have been received. The signed lender consent and final approval are outstanding.",
      ],
      [
        "Consent.pdf",
        "Counsel draft · Page 1",
        "Unsigned draft. The consent condition requires the executed copy.",
      ],
    ],
    lesson: "Follow the remaining work to close.",
    note: "The Closing bot checks what’s still missing and who owes it. An unsigned draft leaves the condition open.",
  },
] as const

const series = [
  { name: "Revenue", data: [40.8, 41.3, 41.0, 42.4, 42.1, 43.6, 44.2, 43.9, 45.3, 45.8, 45.5, 47.1, 48.2] },
  { name: "EBITDA", data: [8, 8.25, 8.05, 8.16, 8.4, 8.49, 8.77, 8.6, 8.55, 8.81, 9.3, 9.1, 9.6] },
]
// Illustrative trailing twelve-month totals for the previous December and each month of the year.
const periods = [
  "Dec ’24",
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec ’25",
]
type ChartSelection = { metric: number; choose: (metric: number) => void }
function FinancialChart({ metric, choose }: ChartSelection) {
  const id = useId()
  const [hover, point] = useState<number | null>(null)
  const { name, data } = series[metric]
  const values = data
  const first = values[0],
    last = values[values.length - 1],
    active = hover ?? values.length - 1
  const pts = values.map((v, i) => [
    12 + (i * 308) / (values.length - 1),
    104 - ((v - first) / (last - first)) * 88,
  ])
  const line = pts
    .map(([x, y], i) => {
      if (!i) return "M" + x + "," + y
      const [px, py] = pts[i - 1]
      const inset = (x - px) * 0.31
      return "C" + (px + inset) + "," + py + " " + (x - inset) + "," + y + " " + x + "," + y
    })
    .join(" ")
  const growth = (values[active] / first - 1) * 100
  return (
    <>
      <div className={s.metrics} role="group" aria-label="Financial metric">
        {series.map((v, i) => (
          <button
            key={v.name}
            aria-pressed={metric === i}
            onClick={() => {
              choose(i)
              point(null)
            }}
          >
            {v.name}
          </button>
        ))}
      </div>
      <div className={s.amount}>
        <strong>${values[active].toFixed(1)}M</strong>
        <span>
          {growth > 0 ? "+" : ""}
          {growth.toFixed(1)}% {active === values.length - 1 ? "YoY" : "vs Dec ’24"}
        </span>
      </div>
      <div
        className={s.plot}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          point(
            Math.max(
              0,
              Math.min(
                values.length - 1,
                Math.round(((((e.clientX - rect.left) / rect.width) * 332 - 12) / 308) * (values.length - 1)),
              ),
            ),
          )
        }}
        onPointerLeave={() => point(null)}
      >
        <svg
          viewBox="0 0 332 124"
          role="img"
          aria-label={
            name + " grew from $" + first.toFixed(1) + "M to $" + last.toFixed(1) + "M over the year"
          }
        >
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".23" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[16, 48, 80, 112].map((y) => (
            <path key={y} d={"M3 " + y + "H329"} stroke="var(--border)" strokeDasharray="3 4" />
          ))}
          <path d={line + "V120H12Z"} fill={"url(#" + id + ")"} />
          <path
            d={line}
            stroke="currentColor"
            fill="none"
            strokeWidth="2.5"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          <path
            d={"M" + pts[active][0] + " " + pts[active][1] + "V114"}
            stroke="currentColor"
            opacity=".55"
            strokeDasharray="3 3"
          />
          <circle cx={pts[active][0]} cy={pts[active][1]} r="9" fill="currentColor" opacity=".18" />
          <circle
            cx={pts[active][0]}
            cy={pts[active][1]}
            r="5"
            fill="currentColor"
            stroke="var(--paper)"
            strokeWidth="2"
          />
        </svg>
        <div className={s.axis}>
          {[0, 3, 6, 9, 12].map((i) => (
            <span key={i}>{periods[i]}</span>
          ))}
        </div>
        <input
          aria-label={"Inspect monthly " + name}
          type="range"
          min={0}
          max={values.length - 1}
          value={active}
          aria-valuetext={periods[active] + " $" + values[active].toFixed(1) + "M"}
          onChange={(e) => point(+e.target.value)}
          onBlur={() => point(null)}
        />
      </div>
      <div className={s.chartNote}>Trailing 12 months · {periods[active]}</div>
    </>
  )
}

function Output({ index, ...selection }: { index: number } & ChartSelection) {
  if (index === 0) return <FinancialChart {...selection} />
  if (index === 1)
    return (
      <div className={s.exhibit}>
        <h3>Top 10 customers</h3>
        <p>Share of total revenue</p>
        {[32, 35].map((v, i) => (
          <div key={v}>
            <div className={s.row}>
              {cases[1].sources[i][0]}
              <b>{v}%</b>
            </div>
            <div className={s.track}>
              <i style={{ width: v + "%" }} />
            </div>
          </div>
        ))}
        <small>3 percentage points apart · Needs review</small>
      </div>
    )
  if (index === 2)
    return (
      <div className={s.exhibit}>
        <h3>Investment memo</h3>
        <p>Project Northstar · Draft</p>
        <b>Financial performance</b>
        <p>Revenue grew 18.1% to $48.2M. EBITDA reached $9.6M.</p>
        <b>Open question</b>
        <p>How would the loss of a top customer affect the downside case?</p>
      </div>
    )
  return (
    <div className={s.exhibit}>
      <h3>Closing checklist</h3>
      <p>2 of 4 checks complete</p>
      {["Financial statements", "Corporate records", "Signed lender consent", "Committee approval"].map(
        (t, i) => (
          <div className={s.check} key={t}>
            {i < 2 ? <CheckCircle2 size={17} color="var(--positive)" /> : <CircleDashed size={17} />}
            {t}
          </div>
        ),
      )}
    </div>
  )
}

function Sources({ index, open }: { index: number; open: (i: number) => void }) {
  return (
    <div className={s.sources}>
      {cases[index].sources.map(([file], i) => {
        const workbook = file.endsWith("xlsx")
        return (
          <button key={file} onClick={() => open(i)}>
            {workbook ? (
              <FileSpreadsheet size={15} color="var(--positive)" />
            ) : (
              <FileText size={15} color="var(--pdf)" />
            )}
            {file}
          </button>
        )
      })}
    </div>
  )
}

function SourceDialog({ index, file, close }: { index: number; file: number | null; close: () => void }) {
  const [name, location, excerpt] = cases[index].sources[file ?? 0]
  return (
    <Modal open={file !== null} onClose={close} title={name}>
      <div className={s.sourceSheet}>
        <span>Project Northstar · Sample source</span>
        <h3>{location}</h3>
        <p>{excerpt}</p>
        <button className={common.secondary} onClick={close}>
          Back to deal
        </button>
      </div>
    </Modal>
  )
}

export function DealPreview({ disclosure }: { disclosure: string }) {
  const [index, setIndex] = useState(0)
  const [source, setSource] = useState<number | null>(null)
  const [metric, choose] = useState(0)
  const [expanded, setExpanded] = useState(false)
  const [night, setNight] = useState(false)
  const [showSide, setShowSide] = useState(true)
  const [follow, setFollow] = useState(false)
  const entry = cases[index]
  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get("view")
    if (view === "committee") setIndex(2)
    if (view === "customers") setIndex(1)
  }, [])
  function change(i: number) {
    setIndex(i)
    setFollow(false)
    setSource(null)
  }
  return (
    <section id="northstar" className={s.stage} aria-label="Interactive sample deal">
      <div className={s.visual} data-night={night}>
        <div className={s.shell}>
          <div className={s.top}>
            <span className={s.lights} aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <button
              className={s.collapse}
              aria-label="Show investigations"
              aria-expanded={showSide}
              onClick={() => setShowSide(!showSide)}
            >
              <PanelLeft size={16} />
            </button>
            <div className={s.breadcrumb}>
              <CentropyMark />
              <strong>Centropy</strong>
              <span>/</span>Project Northstar
            </div>
            <span className={s.sample}>Sample deal</span>
            <button aria-label={night ? "Light preview" : "Dark preview"} onClick={() => setNight(!night)}>
              {night ? <Sun size={16} /> : <Moon size={16} />}
            </button>
          </div>
          <div className={s.workspace} data-sidebar={showSide}>
            <aside className={s.sidebar}>
              <a href="#northstar" onClick={() => change(0)}>
                <House />
                Home
              </a>
              <a href="#bots">
                <Layers />
                Bots
              </a>
              <button onClick={() => change(3)}>
                <BriefcaseBusiness />
                Work
              </button>
              <a href="/product#records">
                <Globe2 />
                Company Brain
              </a>
              <p>Investigations</p>
              {cases.map(({ title, icon: Icon }, i) => (
                <button key={title} aria-pressed={index === i} onClick={() => change(i)}>
                  <Icon />
                  {title}
                </button>
              ))}
              <p>Assigned bots</p>
              {bots.slice(0, 2).map((bot, i) => (
                <button key={bot.slug} onClick={() => change(i === 0 ? 3 : 1)}>
                  <BotAvatar profile={bot} />
                  {bot.name}
                </button>
              ))}
            </aside>
            <article className={s.thread} key={index}>
              <div className={s.threadTitle}>
                <Folder size={16} />
                <label>
                  {entry.title}
                  <ChevronDown size={14} />
                  <select
                    aria-label="Select investigation"
                    value={index}
                    onChange={(e) => change(+e.target.value)}
                  >
                    {cases.map(({ title }, i) => (
                      <option key={title} value={i}>
                        {title}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className={s.question}>{entry.question}</div>
              <div className={s.sender}>
                <span className={s.orb} />
                Centropy
              </div>
              <div className={s.trail}>
                <Check size={14} />
                {entry.trail}
              </div>
              <p className={s.answer}>{entry.answer}</p>
              <Sources index={index} open={setSource} />
              {follow ? (
                <p className={s.reply} role="status">
                  {entry.reply}
                </p>
              ) : (
                <button className={s.follow} onClick={() => setFollow(true)}>
                  {entry.follow}
                  <ChevronRight size={14} />
                </button>
              )}
            </article>
          </div>
        </div>
        <div className={s.paper}>
          <div className={s.paperHeader}>
            <span>
              <entry.icon size={16} />
            </span>{" "}
            {entry.title}
            <button onClick={() => setExpanded(true)} aria-label="Expand analysis">
              <Maximize2 size={15} />
            </button>
          </div>
          <div className={s.sheetContents} key={index}>
            <Output index={index} metric={metric} choose={choose} />
          </div>
          <button className={s.paperFile} onClick={() => setSource(0)}>
            <FileText size={15} />
            {entry.sources[0][0]}
            <ChevronRight size={14} />
          </button>
        </div>
        <Modal title={entry.title} open={expanded} onClose={() => setExpanded(false)}>
          <div className={s.fullReport}>
            <Output index={index} metric={metric} choose={choose} />
            <p>{entry.answer}</p>
            <Sources index={index} open={setSource} />
          </div>
        </Modal>
        <SourceDialog index={index} file={source} close={() => setSource(null)} />
      </div>
      <div className={s.caption}>
        <div role="group" aria-label="Example investigations">
          {cases.map(({ title }, i) => (
            <button
              key={title}
              onClick={() => {
                change(i)
                document.getElementById("northstar")?.scrollIntoView({ block: "start" })
              }}
              aria-pressed={index === i}
            >
              {title}
            </button>
          ))}
        </div>
        <p>
          <span>{disclosure}</span>
          <span aria-hidden="true"> · </span>No production or investment-performance claim
        </p>
      </div>
    </section>
  )
}

export function ProductTour() {
  const [open, setOpen] = useState(false)
  const [metric, choose] = useState(0)
  const [step, setStep] = useState(0)
  const [source, setSource] = useState<number | null>(null)
  const entry = cases[step]
  return (
    <>
      <button
        type="button"
        className={common.secondary}
        onClick={() => {
          choose(0)
          setStep(0)
          setOpen(true)
        }}
      >
        <Play size={13} fill="currentColor" />
        Take a tour
      </button>
      <Modal open={open} title="Project Northstar · Sample deal" onClose={() => setOpen(false)}>
        <div className={s.tour}>
          <div aria-live="polite">
            <h2>{entry.lesson}</h2>
            <p>{entry.note}</p>
          </div>
          <section key={step}>
            <Output index={step} metric={metric} choose={choose} />
            <Sources index={step} open={setSource} />
          </section>
          <footer>
            <button disabled={!step} onClick={() => setStep(step - 1)}>
              Back
            </button>
            <span>
              {step + 1} of {cases.length}
            </span>
            {step === cases.length - 1 ? (
              <DemoLink />
            ) : (
              <button className={common.primary} onClick={() => setStep(step + 1)}>
                Next
              </button>
            )}
          </footer>
          <SourceDialog index={step} file={source} close={() => setSource(null)} />
        </div>
      </Modal>
    </>
  )
}
