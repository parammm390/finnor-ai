"use client"
import { useState } from "react"
import { BotAvatar } from "../centropy/bots/BotAvatar"
import { bots } from "../centropy/bots/bot-profiles"
import { ChevronRight, Pause, Play } from "lucide-react"
import s from "./PrivateEquityPublicPage.module.css"

const examples: Record<string, string> = {
  closing:
    "Two conditions remain open. Counsel needs the signed lender consent and the deal lead needs the committee’s decision.",
  diligence:
    "The ledger and the customer report disagree. Ask the finance team for the account mapping used in the year-end report.",
  dependencies:
    "The lender’s approval depends on a revised schedule. Counsel owns the request and can check the signed copy against the closing terms.",
  custom:
    "Compare the latest income statement with the approved model. Flag differences for review and leave the approved version unchanged.",
}
export function BotLink() {
  return (
    <a className={s.featureLink} href="#bots">
      <div className={s.portrait}>
        <BotAvatar profile={bots[0]} mode="icon" />
      </div>
      <div>
        Meet Centropy Bots<span>Explore the lineup</span>
      </div>
      <ChevronRight size={17} />
    </a>
  )
}

export function Bots() {
  const [index, select] = useState(0)
  const [paused, setPaused] = useState(false)
  const selected = bots[index]
  return (
    <section id="bots" className={s.section}>
      <div className={s.headingRow}>
        <h2>
          Meet Centropy Bots.
          <br />
          <span>Give each one a job on the deal.</span>
        </h2>
        <button className={s.pause} onClick={() => setPaused(!paused)}>
          {paused ? <Play size={14} /> : <Pause size={14} />}
          {paused ? "Resume motion" : "Pause motion"}
        </button>
      </div>
      <div className={s.bots}>
        {bots.map((bot, i) => (
          <button
            key={bot.slug}
            aria-pressed={i === index}
            onClick={() => select(i)}
            aria-controls="bot-example"
          >
            <div className={s.portrait}>
              <BotAvatar mode="tile" profile={bot} paused={paused} />
            </div>
            <strong>{bot.name}</strong>
            <p>{bot.responsibility}</p>
          </button>
        ))}
      </div>
      <div className={s.botExample} id="bot-example" aria-live="polite">
        <div>
          <small>Example assignment</small>
          <p>{selected.example}</p>
        </div>
        <div>
          <small>Project Northstar · {selected.name}</small>
          <p>{examples[selected.slug]}</p>
          <a className={s.exampleLink} href={"/northstar#bot/" + index}>Try {selected.name} on Northstar →</a>
        </div>
      </div>
    </section>
  )
}
