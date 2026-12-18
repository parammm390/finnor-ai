"use client"

import { decodeJwt } from "jose"
import { createContext, useContext, useMemo, useRef, useState, type Dispatch, type ReactNode, type RefObject, type SetStateAction } from "react"
import type { BrowserSession } from "@/lib/auth/browser-session"
import { useCentropyAuth } from "../lib/centropy-auth"
import { usePrivateRequestScope } from "../lib/use-private-request-scope"
import type { ConversationDraft } from "../thread/Composer"
import type { ModelSelection } from "../thread/model-catalog"

export interface SubmittedDraft {
  submitted: ConversationDraft
  origin: string
  threadId: string
  instructionId: string
  capturedAt: string
  timezone: string
  text: string
  channel: "text" | "voice"
  selection: string
  model: ModelSelection
}

type WorkspaceDrafts = {
  sent: RefObject<Map<string, SubmittedDraft>>
  drafts: Map<string, ConversationDraft>
  setDrafts: Dispatch<SetStateAction<Map<string, ConversationDraft>>>
  draftOrigin: RefObject<Map<string, string>>
}

const Drafts = createContext<WorkspaceDrafts | null>(null)

function draftSessionKey(session: BrowserSession | null) {
  if (!session) return null
  try {
    const claims = decodeJwt(session.access_token)
    const id = process.env.NEXT_PUBLIC_FINNOR_AUTH_PROVIDER === "workos" ? claims.sid : claims.session_id
    return typeof claims.iss === "string" && claims.iss && typeof id === "string" && id
      ? JSON.stringify([session.user.id, claims.iss, id]) : null
  } catch {
    return null
  }
}

export function WorkspaceDraftProvider({ children }: { children: ReactNode }) {
  const auth = useCentropyAuth()
  const scope = usePrivateRequestScope("centropy-drafts")
  const login = useMemo(() => draftSessionKey(auth.session), [auth.session])
  const keepDrafts = scope.available && auth.role === "owner" && !auth.authError && !auth.roleError
  return <DraftState key={keepDrafts && login ? login : scope.key}>{children}</DraftState>
}

function DraftState({ children }: { children: ReactNode }) {
  const [drafts, setDrafts] = useState<Map<string, ConversationDraft>>(() => new Map())
  const draftOrigin = useRef(new Map<string, string>())
  const sent = useRef(new Map<string, SubmittedDraft>())
  const value = useMemo(() => ({ drafts, setDrafts, draftOrigin, sent }), [drafts])
  return <Drafts.Provider value={value}>{children}</Drafts.Provider>
}

export function useWorkspaceDrafts() {
  const drafts = useContext(Drafts)
  if (!drafts) throw new Error("Workspace draft storage requires the Centropy host")
  return drafts
}
