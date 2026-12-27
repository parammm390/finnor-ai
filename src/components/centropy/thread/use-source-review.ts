import { useEffect, useRef } from "react"
import type { SourceReview } from "./source-intent"

export type ReviewProps = { review?: SourceReview | null; onAccepted?: (input: string) => void }

// Populate once, without resubmitting on navigation or replacing a pending run.
export function useSourceReview(review: SourceReview | null | undefined, locked: boolean,
  setInput: (input: string) => void, fieldId: string) {
  const seen = useRef<SourceReview | null>(null)
  useEffect(() => {
    if (!review || locked || seen.current === review) return
    seen.current = review
    setInput(review.input)
    document.getElementById(fieldId)?.focus()
  }, [review, locked, setInput, fieldId])
}
