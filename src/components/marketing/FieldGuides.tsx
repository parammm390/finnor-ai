"use client"

import { useState } from "react"
import { ArrowLeft, ArrowRight } from "lucide-react"
import { guidePath } from "@/content/deal-guides"
import { FinnorBrand } from "./FinnorBrand"
import s from "./FieldGuides.module.css"

const volumes = [
  {
    key: "memo",
    title: "The IC memo",
    copy: "See how Northstar’s deal team explains 18.1% revenue growth and flags a risk the committee still needs to resolve.",
  },
  {
    key: "diligence",
    title: "Diligence requests",
    copy: "Two reports put customer concentration at 32% and 35%. See who owns the discrepancy and what would settle it.",
  },
  {
    key: "portfolio",
    title: "Portfolio reporting",
    copy: "Trace a $30,000 gap between the board pack and the ledger. See which credit explains part of it and what remains open.",
  },
] as const

function Engraving({ index }: { index: number }) {
  return (
    <svg
      className={s.lines}
      aria-hidden="true"
      viewBox="0 0 360 160"
      fill="none"
      stroke="currentColor"
      strokeWidth=".85"
    >
      {Array.from({ length: 47 }, (_, i) => {
        if (index === 1) return <ellipse key={i} cx={118 + 3 * i} cy={129 - i} rx={82 + i} ry={57 + i} />
        if (index === 2) return <path key={i} d={`M-3 ${40 + 2 * i} Q160 ${220 - i * 5} 363 ${12 + i * 3}`} />
        return (
          <path
            key={i}
            d={`M-4 ${55 + i * 2.3} C75 ${35 + i * 3.5} 128 ${223 - 4 * i} 208 ${93 + i * 1.2} S320 ${12 + 2.5 * i} 364 ${27 + i * 3}`}
          />
        )
      })}
    </svg>
  )
}

export function FieldGuides() {
  const [current, select] = useState(0)
  const guide = volumes[current]
  const cycle = (step: number) => select((i) => (i + step + volumes.length) % volumes.length)
  return (
    <section className={s.shelf} aria-label="Finnor AI field guides">
      <div className={s.copy}>
        <div className={s.caption}>Finnor AI field guides</div>
        <div aria-live="polite" aria-atomic="true">
          <h2>{guide.title}</h2>
          <p>{guide.copy}</p>
        </div>
        <a href={guidePath(guide.key)} className={s.open}>
          Open guide <ArrowRight size={17} />
        </a>
        <a className={s.all} href="/resources">
          All resources
        </a>
      </div>
      <div className={s.display}>
        <div className={s.stack}>
          {volumes.map(({ key, title }, i) => (
            <a
              key={key}
              href={guidePath(key)}
              aria-label={"Read " + title}
              className={s.book}
              data-cover={key}
              data-layer={(i - current + volumes.length) % volumes.length}
            >
              <span className={s.imprint}>
                <FinnorBrand />
                <span>Field guide 0{i + 1}</span>
              </span>
              <span className={s.title}>{title}</span>
              <Engraving index={i} />
            </a>
          ))}
        </div>
        <div className={s.controls}>
          <button aria-label="Previous guide" onClick={() => cycle(-1)}>
            <ArrowLeft size={17} />
          </button>
          <span>
            {current + 1} / {volumes.length}
          </span>
          <button aria-label="Next guide" onClick={() => cycle(1)}>
            <ArrowRight size={17} />
          </button>
        </div>
      </div>
    </section>
  )
}
