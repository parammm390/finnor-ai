import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { AssistantReplyText } from "./AgentMotion"

it.each([true, false])("renders emphasis safely in a reply with arriving=%s", arriving => {
  const answer = "**Step 1:** 2 × 3\n**Result:** 6 <img src=x>"
  expect(renderToStaticMarkup(<AssistantReplyText text={answer} arriving={arriving} />))
    .toBe("<p><strong>Step 1:</strong> 2 × 3\n<strong>Result:</strong> 6 &lt;img src=x&gt;</p>")
})

it("preserves exponentiation in a supplied calculation", () => {
  expect(renderToStaticMarkup(<AssistantReplyText text="2**3 + 4**5" arriving={false} />))
    .toBe("<p>2**3 + 4**5</p>")
})
