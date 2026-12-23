"use client"

import { useState } from "react"
import { Pause, Play } from "lucide-react"
import { Lake } from "./Lake"
import s from "./PrivateEquityPublicPage.module.css"

export function Vista() {
  const [paused, setPaused] = useState(false)
  const Icon = paused ? Play : Pause
  return (
    <>
      <Lake paused={paused} />
      <button type="button" className={s.mist} aria-label={paused ? "Resume mist" : "Pause mist"} onClick={() => setPaused(!paused)}>
        <Icon size={14} fill="currentColor" />
      </button>
    </>
  )
}
