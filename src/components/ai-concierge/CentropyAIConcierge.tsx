"use client"

import { FormEvent, KeyboardEvent, useEffect, useRef, useState } from "react"
import { Send } from "lucide-react"
import { Modal } from "../marketing/Modal"
import s from "./Concierge.module.css"
import { siteConfig } from "@/config/site"
import { DEPLOYMENT_START_USD } from "@/content/commercial-truth"

type ChatRole = "assistant" | "user"
type ConciergePlan = "Certified PE chain" | "Firm deployment" | "Multi-fund deployment" | "Not enough detail"

type CollectedFields = {
  name: string
  company: string
  website: string
  role: string
  email: string
  pain: string
  operatingScope: string
  currentSetup: string
  desiredSystem: string
  suggestedPlan: ConciergePlan
}

type FieldKey = keyof CollectedFields

type LeadSummary = {
  company: string
  website: string
  role: string
  mainPain: string
  suggestedPlan: ConciergePlan
  nextStep: "Book an operating review"
}

type ConciergeApiReply = {
  reply?: string
  suggestedPlan?: ConciergePlan
  leadSummary?: LeadSummary
  cta?: {
    label: "Book an operating review"
    url: string
  }
}

type ChatMessage = {
  id: string
  role: ChatRole
  content: string
  leadSummary?: LeadSummary
  cta?: ConciergeApiReply["cta"]
}

const quickActions = ["What does Centropy do?", "What gets configured?", "Check my fit", "Book a demo"]

const THINKING_DELAY_MS = 150

const initialMessages: ChatMessage[] = [
  {
    id: "assistant-initial",
    role: "assistant",
    content:
      "What would you like to know about Centropy? I can explain the product or help you plan a first workflow.",
  },
]

const emptyCollectedFields: CollectedFields = {
  name: "",
  company: "",
  website: "",
  role: "",
  email: "",
  pain: "",
  operatingScope: "",
  currentSetup: "",
  desiredSystem: "",
  suggestedPlan: "Not enough detail",
}

const fitQuestionOrder = ["pain", "operatingScope", "currentSetup", "desiredSystem"] as const
type FitFieldKey = (typeof fitQuestionOrder)[number]

export function CentropyAIConcierge({ open: isOpen, onClose }: { open: boolean; onClose: () => void }) {
  const [messages, setMessages] = useState<ChatMessage[]>(initialMessages)
  const [collectedFields, setCollectedFields] = useState<CollectedFields>(emptyCollectedFields)
  const [activeField, setActiveField] = useState<FieldKey | null>(null)
  const [isFitFlow, setIsFitFlow] = useState(false)
  const [input, setInput] = useState("")
  const [isLoading, setIsLoading] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!isOpen) return

    const frame = requestAnimationFrame(() => {
      const box = scrollRef.current
      if (box) box.scrollTop = box.scrollHeight
    })

    return () => cancelAnimationFrame(frame)
  }, [isOpen, messages, isLoading])

  async function submitMessage(rawText: string) {
    const text = rawText.trim()
    if (!text || isLoading) return

    const userMessage: ChatMessage = {
      id: createMessageId("user"),
      role: "user",
      content: text,
    }
    const fieldsAfterUser = collectFieldsFromUserText(text, collectedFields, activeField)
    const nextMessages = [...messages, userMessage]

    setMessages(nextMessages)
    setCollectedFields(fieldsAfterUser)
    setInput("")

    if (isBookIntent(text)) {
      setIsLoading(true)
      await waitForThinkingDelay()
      addAssistantMessage(buildBookReply())
      setActiveField(null)
      setIsFitFlow(false)
      setIsLoading(false)
      return
    }

    if (isFitFlow) {
      const nextFitQuestion = getNextFitQuestion(fieldsAfterUser)

      if (nextFitQuestion) {
        setIsLoading(true)
        await waitForThinkingDelay()
        setActiveField(nextFitQuestion.field)
        addAssistantMessage({ content: nextFitQuestion.question })
        setIsLoading(false)
        return
      }

      const finalFields = applySuggestedPlan(fieldsAfterUser)
      setIsLoading(true)
      await waitForThinkingDelay()
      setCollectedFields(finalFields)
      setActiveField(null)
      setIsFitFlow(false)
      addAssistantMessage(buildFitRecommendation(finalFields))
      setIsLoading(false)
      return
    }

    setIsLoading(true)

    try {
      const response = await fetch("/api/ai-concierge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: nextMessages.slice(-12).map(({ role, content }) => ({ role, content })),
          collectedFields: fieldsAfterUser,
        }),
      })
      const payload = (await response.json()) as ConciergeApiReply & {
        error?: string
      }

      if (!response.ok) {
        throw new Error(payload.error || "The concierge could not respond right now.")
      }

      const fieldsAfterReply = payload.suggestedPlan
        ? { ...fieldsAfterUser, suggestedPlan: payload.suggestedPlan }
        : fieldsAfterUser
      setCollectedFields(fieldsAfterReply)
      const nextActiveField = inferAskedField(payload.reply || "", fieldsAfterReply)
      setActiveField(nextActiveField)
      setMessages((current) => [
        ...current,
        {
          id: createMessageId("assistant"),
          role: "assistant",
          content:
            payload.reply ||
            "I can help map where the workflow is leaking. Tell me the most expensive gap you see today.",
          leadSummary: payload.leadSummary,
          cta: payload.cta,
        },
      ])
    } catch {
      setMessages((current) => [
        ...current,
        {
          id: createMessageId("assistant"),
          role: "assistant",
          content:
            "I couldn’t reach the concierge. You can use the questions above or book a conversation with Finnor.",
          cta: {
            label: "Book an operating review",
            url: siteConfig.calendlyLink,
          },
        },
      ])
    } finally {
      setIsLoading(false)
    }
  }

  async function handleQuickAction(action: string) {
    if (isLoading) return

    const userMessage: ChatMessage = {
      id: createMessageId("user"),
      role: "user",
      content: action,
    }

    setMessages((current) => [...current, userMessage])
    setInput("")
    setIsLoading(true)

    if (action === "What does Centropy do?") {
      await waitForThinkingDelay()
      addAssistantMessage({
        content:
          "Centropy helps private equity teams check deal documents, investigate changes to a model, and prepare committee materials. Bots can follow up on missing evidence and flag unresolved conditions for the people responsible.",
      })
      setActiveField(null)
      setIsFitFlow(false)
      setIsLoading(false)
      return
    }

    if (action === "What gets configured?") {
      await waitForThinkingDelay()
      addAssistantMessage({
        content:
          "Your firm chooses the sources, the people allowed to see them, and the actions that need approval. We test those rules on a real workflow before rollout.",
      })
      setActiveField(null)
      setIsFitFlow(false)
      setIsLoading(false)
      return
    }

    if (action === "Check my fit") {
      const nextQuestion = getNextFitQuestion(collectedFields)
      await waitForThinkingDelay()
      setIsFitFlow(true)
      setActiveField(nextQuestion?.field || null)
      addAssistantMessage({
        content:
          nextQuestion?.question ||
          "We have enough detail for a conversation. Bring one example of the work your team handles today.",
        leadSummary: nextQuestion ? undefined : buildLeadSummary(applySuggestedPlan(collectedFields)),
        cta: nextQuestion ? undefined : workflowReviewCta(),
      })
      setIsLoading(false)
      return
    }

    if (action === "Book a demo") {
      await waitForThinkingDelay()
      addAssistantMessage(buildBookReply())
      setActiveField(null)
      setIsFitFlow(false)
    }
    setIsLoading(false)
  }

  function addAssistantMessage({
    content,
    leadSummary,
    cta,
  }: {
    content: string
    leadSummary?: LeadSummary
    cta?: ConciergeApiReply["cta"]
  }) {
    setMessages((current) => [
      ...current,
      {
        id: createMessageId("assistant"),
        role: "assistant",
        content,
        leadSummary,
        cta,
      },
    ])
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void submitMessage(input)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault()
      void submitMessage(input)
    }
  }

  return (
    <Modal title="Ask Centropy" open={isOpen} onClose={onClose}>
      <div className={s.chat}>
        <div className={s.quick}>
          {quickActions.map((action) => (
            <button key={action} disabled={isLoading} onClick={() => void handleQuickAction(action)}>
              {action}
            </button>
          ))}
        </div>
        <div ref={scrollRef} className={s.log} role="log" aria-label="Conversation">
          {messages.map(({ id, content, role, leadSummary, cta }) => (
            <div key={id} className={s.message} data-role={role}>
              <p>{content}</p>
              {leadSummary && (
                <dl>
                  {Object.entries(leadSummary).map(([field, value]) => (
                    <div key={field}>
                      <dt>
                        {
                          (
                            {
                              company: "Company",
                              website: "Website",
                              role: "Role",
                              mainPain: "Challenge",
                              suggestedPlan: "Scope",
                              nextStep: "Next step",
                            } as Record<string, string>
                          )[field]
                        }
                      </dt>
                      <dd>{value || "Not provided"}</dd>
                    </div>
                  ))}
                </dl>
              )}
              {cta && (
                <a href={cta.url} target="_blank" rel="noopener noreferrer">
                  Book a demo
                </a>
              )}
            </div>
          ))}
          {isLoading && <p role="status">Working…</p>}
        </div>
        <form onSubmit={handleSubmit}>
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            aria-label="Message to Centropy"
            rows={2}
            maxLength={700}
            placeholder="Ask about the product or deployment…"
          />
          <button type="submit" aria-label="Send message" disabled={!input.trim() || isLoading}>
            <Send size={16} />
          </button>
        </form>
        <small>Use general business questions. Keep confidential deal details private.</small>
      </div>
    </Modal>
  )
}

function getNextFitQuestion(fields: CollectedFields) {
  for (const field of fitQuestionOrder) {
    if (fields[field]) continue

    return {
      field,
      question: fitQuestions[field],
    }
  }

  return null
}

function waitForThinkingDelay() {
  return new Promise((resolve) => window.setTimeout(resolve, THINKING_DELAY_MS))
}

const fitQuestions: Record<FitFieldKey, string> = {
  pain: "Where does your team get stuck most often? Think about diligence, underwriting, committee preparation, or closing.",
  operatingScope: "How many funds, deal teams, or portfolio-operations teams share this process?",
  currentSetup: "Which systems and teams hold the records you use today?",
  desiredSystem: "Do you want to inspect records in Company Brain, assign follow-up work, or both?",
}

function collectFieldsFromUserText(
  text: string,
  fields: CollectedFields,
  activeField: FieldKey | null,
): CollectedFields {
  const next = { ...fields }
  const cleaned = cleanFieldValue(text)
  const lower = cleaned.toLowerCase()
  const email = cleaned.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]
  const website = cleaned.match(/(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s,]*/i)?.[0]

  if (email && !next.email) next.email = email
  if (website && !next.website && !email) next.website = normalizeWebsite(website)

  if (activeField && activeField !== "suggestedPlan" && cleaned) {
    if (activeField === "pain") next.pain = normalizePain(cleaned)
    else if (activeField === "operatingScope") next.operatingScope = normalizeOperatingScope(cleaned)
    else if (activeField === "currentSetup") next.currentSetup = normalizeCurrentSetup(cleaned)
    else if (activeField === "desiredSystem") next.desiredSystem = normalizeDesiredSystem(cleaned)
    else if (activeField === "company") next.company = cleaned
    else if (activeField === "website") next.website = normalizeWebsite(cleaned)
    else if (activeField === "role") next.role = cleaned
    else if (activeField === "email") next.email = cleaned
    else if (activeField === "name") next.name = cleaned
  }

  if (!next.pain) {
    const pain = inferPain(lower)
    if (pain) next.pain = pain
  }

  if (!next.operatingScope) {
    const operatingScope = inferOperatingScope(lower)
    if (operatingScope) next.operatingScope = operatingScope
  }

  if (!next.currentSetup) {
    const setup = inferCurrentSetup(lower)
    if (setup) next.currentSetup = setup
  }

  if (!next.desiredSystem) {
    const desired = inferDesiredSystem(lower)
    if (desired) next.desiredSystem = desired
  }

  if (!next.role) {
    const role = inferRole(cleaned)
    if (role) next.role = role
  }

  return applySuggestedPlan(next)
}

function inferAskedField(reply: string, fields: CollectedFields): FieldKey | null {
  const lower = reply.toLowerCase()
  const candidates: Array<[FieldKey, string[]]> = [
    ["pain", ["trying to fix", "main leak", "biggest leak", "first gap", "workflow challenge"]],
    [
      "operatingScope",
      ["how many funds", "how many deal teams", "how many investment teams", "portfolio-operations teams"],
    ],
    [
      "currentSetup",
      ["source systems", "deal system", "data room", "underwriting model", "investment committee"],
    ],
    ["desiredSystem", ["company brain", "governed work", "decision lineage", "execution proof"]],
    ["company", ["company name", "company name", "organization name"]],
    ["website", ["website"]],
    ["role", ["your role", "what is your role"]],
    ["email", ["email"]],
    ["name", ["your name", "who should"]],
  ]

  for (const [field, phrases] of candidates) {
    if (fields[field]) continue
    if (phrases.some((phrase) => lower.includes(phrase))) return field
  }

  return null
}

function applySuggestedPlan(fields: CollectedFields): CollectedFields {
  return {
    ...fields,
    suggestedPlan: recommendPlan(fields),
  }
}

function recommendPlan(fields: CollectedFields): ConciergePlan {
  const signal = [fields.pain, fields.operatingScope, fields.currentSetup, fields.desiredSystem]
    .join(" ")
    .toLowerCase()

  const scopeCount = Number(fields.operatingScope.match(/\d+/)?.[0] || 0)

  if (scopeCount > 1 || /\b(multiple funds|multi-fund|multiple deal teams|portfolio-wide)\b/.test(signal))
    return "Multi-fund deployment"
  if (
    /\b(integration|integrations|deal system|data room|underwriting|workspace|workspaces|agents?|authority|approvals?|multiple workflows|firm-wide)\b/.test(
      signal,
    )
  )
    return "Firm deployment"
  if (fields.pain && fields.currentSetup) return "Certified PE chain"

  return fields.suggestedPlan || "Not enough detail"
}

function buildFitRecommendation(fields: CollectedFields) {
  const plan = fields.suggestedPlan
  const summary = buildLeadSummary(fields)
  const planLine =
    plan === "Multi-fund deployment"
      ? "Start by mapping which teams can use each fund’s data and who can authorize changes."
      : plan === "Firm deployment"
        ? "A firm deployment review would help map your systems, teams, and approval process."
        : plan === "Certified PE chain"
          ? "One workflow looks like a useful starting point. We can trace a single case from its documents to the final check."
          : "A short review with your team would help us estimate the scope."

  return {
    content: `${planLine} Production deployments start around ${DEPLOYMENT_START_USD.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 })}. The final cost depends on implementation and support.`,
    leadSummary: summary,
    cta: workflowReviewCta(),
  }
}

function buildBookReply() {
  return {
    content:
      "Choose a deal workflow you want to improve. During the demo, Finnor will walk through the source records, the people involved, and the approvals each step needs.",
    cta: workflowReviewCta(),
  }
}

function buildLeadSummary(fields: CollectedFields): LeadSummary {
  return {
    company: fields.company,
    website: fields.website,
    role: fields.role,
    mainPain: fields.pain,
    suggestedPlan: fields.suggestedPlan,
    nextStep: "Book an operating review",
  }
}

function workflowReviewCta() {
  return {
    label: "Book an operating review" as const,
    url: siteConfig.calendlyLink,
  }
}

function isBookIntent(text: string) {
  return /\b(book|schedule|calendly|workflow review|pilot)\b/i.test(text)
}

function cleanFieldValue(value: string) {
  return value.replace(/\s+/g, " ").trim().slice(0, 220)
}

function normalizeWebsite(value: string) {
  return value.replace(/[.)]+$/, "").trim()
}

function normalizePain(value: string) {
  return cleanFieldValue(value)
}

function normalizeOperatingScope(value: string) {
  const lower = value.toLowerCase()
  if (/\bone\b/.test(lower)) return "1 team"
  if (/\btwo\b/.test(lower)) return "2 teams"
  if (/\bthree\b/.test(lower)) return "3 teams"
  if (/\bfour\b/.test(lower)) return "4 teams"
  const number = value.match(/\d+/)?.[0]
  return number ? `${number} ${number === "1" ? "team" : "teams"}` : cleanFieldValue(value)
}

function normalizeCurrentSetup(value: string) {
  return cleanFieldValue(value)
}

function normalizeDesiredSystem(value: string) {
  const lower = value.toLowerCase()
  if (lower.includes("company brain") && lower.includes("work")) return "Company Brain + governed Work"
  if (lower.includes("company brain")) return "Company Brain inspection"
  if (lower.includes("work") || lower.includes("execution")) return "Governed Work and execution proof"
  return cleanFieldValue(value)
}

function inferPain(lower: string) {
  const pains = [
    ["diligence", "diligence evidence and work"],
    ["underwriting", "underwriting lineage"],
    ["investment committee", "IC governance"],
    [" ic ", "IC governance"],
    ["closing", "closing readiness"],
    ["dependency", "critical dependencies"],
    ["portfolio", "portfolio execution"],
    ["evidence", "evidence lineage"],
    ["reporting", "portfolio reporting"],
  ]

  return pains.find(([needle]) => lower.includes(needle))?.[1] || ""
}

function inferOperatingScope(lower: string) {
  if (/\bone (?:fund|deal team|investment team|operating team)\b/.test(lower)) return "1 team"
  const match = lower.match(
    /\b(\d+)\s*(funds?|deal teams?|investment teams?|operating teams?|portfolio companies)\b/,
  )
  if (!match) return ""
  return `${match[1]} ${match[1] === "1" ? "team" : "teams"}`
}

function inferCurrentSetup(lower: string) {
  if (lower.includes("data room")) return "Virtual data room"
  if (lower.includes("dealcloud")) return "DealCloud"
  if (lower.includes("affinity")) return "Affinity"
  if (lower.includes("sharepoint")) return "SharePoint"
  if (lower.includes("excel") || lower.includes("spreadsheet")) return "Spreadsheet-led process"
  if (lower.includes("email")) return "Email-led process"
  return ""
}

function inferDesiredSystem(lower: string) {
  if (lower.includes("company brain") && lower.includes("work")) return "Company Brain + governed Work"
  if (lower.includes("company brain")) return "Company Brain inspection"
  if (lower.includes("work") || lower.includes("execution")) return "Governed Work and execution proof"
  return ""
}

function inferRole(value: string) {
  const lower = value.toLowerCase()
  const roles = [
    "managing partner",
    "operating partner",
    "investment partner",
    "partner",
    "principal",
    "vice president",
    "associate",
    "investment professional",
    "portfolio operations",
    "chief investment officer",
  ]

  return roles.find((role) => lower.includes(role)) || ""
}

function createMessageId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`
}
