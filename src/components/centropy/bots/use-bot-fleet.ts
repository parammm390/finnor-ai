"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { z } from "zod"
import { isBotDefinition, type BotDefinition, type SavedBot } from "../../../../finnor-os/packages/shared-types/src/employee-bots"
import { centropyGet, centropyPost, CentropyApiError } from "../lib/api"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import { savedProfile } from "./bot-profiles"

const savedBot = z.custom<SavedBot>(value => {
  if (!value || typeof value !== "object") return false
  const { id, revision, ...definition } = value as SavedBot
  return z.string().uuid().safeParse(id).success && Number.isSafeInteger(revision) && revision > 0 && isBotDefinition(definition)
})
const page = z.object({ bots: savedBot.array(), nextCursor: z.string().uuid().nullable() })
type State = { key: string; bots: SavedBot[]; error?: string }
const empty: SavedBot[] = []

export function useBotFleet(enabled: boolean) {
  const { key, allowed, isCurrent } = usePrivateRequestScope("employee-bots")
  const [state, setState] = useState<State | null>(null)
  const [refresh, setRefresh] = useState(0)
  const order = useRef(0)
  const current = enabled && allowed && state?.key === key ? state : null
  const records = current?.bots ?? empty
  const profiles = useMemo(() => records.map(savedProfile).sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }) || a.slug.localeCompare(b.slug)), [records])
  const reload = useCallback(() => setRefresh(value => value + 1), [])

  useEffect(() => {
    if (!enabled || !allowed) return
    const request = ++order.current
    const controller = new AbortController()
    async function read() {
      const bots = new Map<string, SavedBot>()
      const seen = new Set<string>()
      let cursor: string | null = null
      do {
        if (!isCurrent(key) || controller.signal.aborted) return
        const response = page.parse(await centropyGet<unknown>("bots", cursor ? { cursor } : undefined, controller.signal))
        for (const record of response.bots) bots.set(record.id, record)
        cursor = response.nextCursor
        if (cursor && seen.has(cursor)) throw Error("Bot page did not advance")
        if (cursor) seen.add(cursor)
      } while (cursor)
      if (!controller.signal.aborted && request === order.current && isCurrent(key)) setState({ key, bots: [...bots.values()] })
    }
    void Promise.resolve().then(read).catch(() => {
      if (!controller.signal.aborted && request === order.current && isCurrent(key))
        setState({ key, bots: [], error: "Your saved bots couldn’t be loaded." })
    })
    return () => controller.abort()
  }, [enabled, allowed, isCurrent, key, refresh])

  async function save(definition: BotDefinition, id: string, expectedRevision: number) {
    if (!enabled || !current || current.error || !isCurrent(key)) throw Error("Reload your bots first.")
    ++order.current
    try {
      const { bot } = z.object({ bot: savedBot }).parse(await centropyPost<unknown>("bots", { definition, id, expectedRevision }))
      if (!isCurrent(key) || bot.id !== id || bot.revision !== expectedRevision + 1) throw Error("Unconfirmed save")
      ++order.current
      setState(previous => previous?.key === key
        ? { key, bots: [...previous.bots.filter(item => item.id !== bot.id), bot] } : previous)
      return bot
    } catch (error) {
      if (error instanceof CentropyApiError && error.status === 409) {
        reload()
        throw Error("This bot has changed. Reopen it to edit the latest version.")
      }
      if (error instanceof CentropyApiError && [401, 403, 404].includes(error.status)) reload()
      throw Error("Couldn’t confirm the save. Refresh your bots before trying again.")
    }
  }
  return { key, profiles, save, reload, error: current?.error, loading: enabled && !current }
}
export type BotFleet = ReturnType<typeof useBotFleet>
