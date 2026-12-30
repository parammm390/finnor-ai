"use client"

import { ArrowLeft, ArrowRight, Check, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { dealChecks, dealMissionGap, type DealMissionCheck } from "../../../../finnor-os/packages/shared-types/src/deal-mission"
import type { BotDefinition, SavedBot } from "../../../../finnor-os/packages/shared-types/src/employee-bots"
import { BotAvatar } from "./BotAvatar"
import { botCasings, botFinishes, botProfiles, botScale, botSizes, bots, savedProfile, type BotFinish, type BotProfile } from "./bot-profiles"
import type { BotFleet } from "./use-bot-fleet"

export type EditorChoice = { profile?: BotProfile; duplicate?: boolean }

// Start from the template, then suggest a different silhouette and finish for
// repeat responsibilities. A suggestion only becomes permanent on save.
function suggest(profile: BotProfile, existing: BotProfile[]) {
  const { casing, finish } = profile.appearance
  const size = botScale(profile) > 1 ? "large" : botScale(profile) < 1 ? "small" : "medium"
  const finishes = Object.keys(botFinishes) as BotFinish[]
  const taken = new Set(existing.map(bot => [bot.appearance.casing, bot.appearance.finish, bot.saved?.size].join("/")))
  if (!existing.some(bot => bot.appearance.casing === casing && bot.appearance.finish === finish)) return { casing, finish, size } as const
  const offset = botCasings.indexOf(casing)
  for (let n = 1; n <= botCasings.length * finishes.length * botSizes.length; n++) {
    const look = {
      casing: botCasings[(offset + n) % botCasings.length],
      finish: finishes[(finishes.indexOf(finish) + n + Math.floor(n / botCasings.length)) % finishes.length],
      size: botSizes[(botSizes.indexOf(size) + n + Math.floor(n / (botCasings.length * finishes.length))) % botSizes.length],
    }
    if (!taken.has([look.casing, look.finish, look.size].join("/"))) return look
  }
  return { casing, finish, size } as const
}

function initial(profile: BotProfile, fleet: BotFleet, duplicate?: boolean): BotDefinition {
  const { saved, packId } = profile
  const custom = packId === "general_operator_objective"
  return {
    name: duplicate ? (profile.name.slice(0, 73) + " copy") : saved?.name ?? (custom ? "" : profile.name),
    packId, brief: saved?.brief ?? (custom ? "" : profile.example),
    check: saved?.check ?? (custom ? "closing_readiness" : null),
    ...(saved ? { casing: saved.casing, finish: saved.finish, size: saved.size } : suggest(profile, fleet.profiles)),
    archived: false,
  }
}

export function BotEditor({ choice, fleet, paused, onClose, onSaved }: {
  choice: EditorChoice
  fleet: BotFleet
  paused: boolean
  onClose: () => void
  onSaved: (saved: SavedBot) => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [draft, setDraft] = useState<BotDefinition | null>(() => choice.profile ? initial(choice.profile, fleet, choice.duplicate) : null)
  const previous = !choice.duplicate && choice.profile?.saved
  const [id] = useState(() => previous ? previous.id : crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [choosing, setChoosing] = useState(!choice.profile)
  useEffect(() => {
    const dialog = modal.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])
  useEffect(() => { if (!choosing) input.current?.focus() }, [choosing])

  function choose(profile: BotProfile) {
    if (draft?.packId !== profile.packId) setDraft(initial(profile, fleet))
    setChoosing(false)
  }
  async function save() {
    if (!draft || busy || !draft.name.trim() || !draft.brief.trim()) return
    setBusy(true)
    setError("")
    try {
      const record = await fleet.save({ ...draft, name: draft.name.trim(), brief: draft.brief.trim() }, id, previous ? previous.revision : 0)
      onSaved(record)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn’t save this bot.")
      setBusy(false)
    }
  }
  const preview = draft && savedProfile({ ...draft, id, revision: 1 })
  const template = draft && botProfiles[draft.packId]
  return <dialog ref={modal} aria-labelledby="ct-editor-heading" className="ct-fleet-modal ct-editor"
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}>
    <header>
      {!choosing && !choice.profile && <button type="button" aria-label="Back to templates" disabled={busy} onClick={() => setChoosing(true)}><ArrowLeft size={17} /></button>}
      <h2 id="ct-editor-heading">{previous ? "Edit bot" : choice.duplicate ? "Duplicate bot" : "New bot"}</h2>
      <button type="button" aria-label="Close bot editor" disabled={busy} onClick={onClose}><X size={18} /></button>
    </header>
    {choosing || !draft || !template || !preview ? <div className="ct-template-picker">
      <p>What should this bot take care of?</p>
      {bots.map(profile => <button type="button" key={profile.slug} onClick={() => choose(profile)}>
        <BotAvatar profile={profile} mode="tile" paused={paused} />
        <span><strong>{profile.name}</strong><small>{profile.responsibility}</small></span><ArrowRight size={16} aria-hidden />
      </button>)}
    </div> : <form onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="ct-editor__fields">
        <div className="ct-editor__preview">
          <div className="ct-editor__portrait"><div style={{ width: botScale(preview) * 80 + "%" }}>
            <BotAvatar profile={preview} mode="stage" paused={paused} />
          </div></div>
          <fieldset className="ct-editor__shapes"><legend>Shape</legend>
            {botCasings.map(casing => <button key={casing} type="button" aria-label={casing} title={casing} aria-pressed={draft.casing === casing}
              onClick={() => setDraft({ ...draft, casing })}>
              <BotAvatar profile={preview} appearance={{ casing, finish: draft.finish }} /></button>)}
          </fieldset>
          <fieldset className="ct-editor__swatches"><legend>Finish</legend>
            {Object.entries(botFinishes).map(([key, color]) => <button type="button" key={key} title={key} aria-label={key}
              aria-pressed={draft.finish === key} onClick={() => setDraft({ ...draft, finish: key as BotFinish })}>
              <i style={{ backgroundColor: color }}>{draft.finish === key && <Check size={13} strokeWidth={2.7} />}</i>
            </button>)}
          </fieldset>
          <fieldset className="ct-editor__sizes"><legend>Size</legend>{botSizes.map(size => <button type="button" key={size}
            aria-pressed={draft.size === size} onClick={() => setDraft({ ...draft, size })}>{size}</button>)}</fieldset>
        </div>
        <div className="ct-editor__copy">
          <small>{template.name}</small>
          <label>Bot name<input ref={input} required value={draft.name} maxLength={80} placeholder="Give your bot a name"
            onChange={e => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>Instructions<textarea required rows={5} value={draft.brief} maxLength={4000}
            placeholder="Describe the outcome, what to check and when to ask you for help."
            onChange={e => setDraft({ ...draft, brief: e.target.value })} /></label>
          {draft.check && <label>Deal check<select value={draft.check} onChange={e => setDraft({ ...draft, check: e.target.value as DealMissionCheck })}>
            {Object.entries(dealChecks).map(([key, check]) => <option key={key} value={key}>{check.sample}</option>)}
          </select></label>}
          <p>{draft.check && draft.brief.trim() && dealMissionGap(draft.brief, draft.check)
            ? "These instructions will open in a message. The deal check is separate and only verifies the selected condition."
            : "Your instructions open in an editable message. You can review a deal mission separately."}</p>
          {error && <p role="alert">{error}</p>}
        </div>
      </div>
      <footer>
        <span>Private to you</span>
        <button type="button" className="ct-fleet-btn" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="submit" className="ct-fleet-btn ct-fleet-btn--light" disabled={busy || !draft.name.trim() || !draft.brief.trim()}>
          {busy ? "Saving…" : previous ? "Save changes" : "Create bot"}
        </button>
      </footer>
    </form>}
  </dialog>
}
