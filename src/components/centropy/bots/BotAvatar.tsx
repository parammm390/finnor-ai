"use client"

import { useLayoutEffect, useRef } from "react"
import { Bot } from "lucide-react"
import type { BotAppearance, BotProfile } from "./bot-profiles"
import { mountBotPortrait, type PortraitMode } from "./bot-motion"

export function BotAvatar({ profile, appearance = profile.appearance, mode = "icon", paused = false }: {
  profile: BotProfile
  appearance?: BotAppearance
  mode?: PortraitMode
  paused?: boolean
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const portrait = useRef<ReturnType<typeof mountBotPortrait>>(undefined)

  useLayoutEffect(() => {
    if (!canvas.current) return
    const mounted = mountBotPortrait(canvas.current, mode)
    portrait.current = mounted
    return () => { mounted?.dispose(); portrait.current = undefined }
  }, [mode])

  useLayoutEffect(() => {
    portrait.current?.update(profile, appearance, paused)
  }, [profile, appearance, mode, paused])

  const face = <><Bot className="ct-bot-avatar__fallback" aria-hidden /><canvas ref={canvas} aria-hidden /></>
  return mode === "stage"
    ? <button type="button" className="ct-bot-avatar" data-avatar="stage" aria-label={`${profile.name} portrait. Drag or press arrow keys to look around.`}>{face}</button>
    : <span className="ct-bot-avatar" data-avatar={mode} aria-hidden>{face}</span>
}
