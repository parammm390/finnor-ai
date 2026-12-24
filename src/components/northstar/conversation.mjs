import { threadReply } from "./thread.mjs";
import {
  classifyConversationTurn,
  legacyGreetingReply,
} from "./native-conversation.mjs";

const botNames = ["closing", "diligence", "dependencies", "custom mission"];
export const helpRoutes = {
  ledger: "#screen",
  records: "#world",
  closing: "#bot/0",
  diligence: "#bot/1",
  dependencies: "#bot/2",
  custom: "#bot/3",
  memo: "#packet",
  work: "#work",
  bots: "#bots",
};

// The backend matches complete utterances. Keep any extra preview phrasing anchored
// so a real request such as "Can you help me check the Atlas filing?" stays a deal query.
function intent(text, prior, room, thread) {
  if (typeof text !== "string" || text.length > 500) return null;
  const clean = text
    .normalize("NFKC")
    .replace(/[’]/g, "'")
    .trim()
    .replace(/\s+/g, " ");
  const lower = clean
    .toLowerCase()
    .replace(/[!?.…,\s]+$/g, "")
    .trim();
  const native = classifyConversationTurn(clean);
  if (native === "social" && !/^help$/i.test(lower)) return { type: "social" };
  if (
    /^(?:hi|hello|hey|yo|hiya|good (?:morning|evening|afternoon))[, ]+(?:centropy|there|finnor ai)$/.test(
      lower,
    )
  )
    return { type: "social" };
  let v = lower
    .replace(
      /^(?:(?:hey|hello|hi|yo|hiya|good morning|good evening|good afternoon|ok|okay|please|pls|centropy|finnor ai)[ ,!?.:–—-]+)+/,
      "",
    )
    .replace(/(?:[, ]+(?:please|pls|thanks)|, +centropy)$/, "")
    .trim();
  const chat = threadReply(/^[?？]+$/.test(clean) ? "what" : v, thread);
  if (chat) return chat;
  if (
    /^(?:i need help|can you help(?: me)?|help(?: me)?|how (?:do i|can i) (?:start|get started|use (?:you|this|centropy|this workspace))|where (?:do|should) i (?:begin|start)|how (?:do you|does (?:this|centropy)) work|what is centropy|what's centropy|what is this|what should i ask|what (?:questions|kinds of questions) can i ask(?: you)?|what can i (?:do|ask)(?: here| in this (?:deal|workspace|preview))?)$/.test(
      v,
    )
  )
    return { type: "capabilities" };
  if (
    /^(?:are you (?:a simulation|live|connected to (?:bedrock|aws|the backend))|is (?:this|the preview) (?:live|a simulation|real|connected to (?:bedrock|aws))|what (?:are your limits|can't you do|are your limitations)|can you (?:send (?:an? )?emails?|approve (?:this |the |a )?deal|sign off|execute (?:a )?transaction)s?)$/.test(
      v,
    )
  )
    return { type: "limits" };
  if (
    legacyGreetingReply(v) ||
    /^(?:thank you(?: so much)?|thanks(?: a lot)?|thx|hey there|hello there|hi there|hi|hello|hey|yo|who are you|how are you|are you there)$/.test(
      v,
    )
  )
    return { type: "social" };
  // Only actual help turns set this flag. Never inspect arbitrary retrieved text for instructions.
  if (
    prior?.helpTopic &&
    /^(?:what else(?: can you do)?|tell me more|go on|go deeper|be (?:more )?specific|give me (?:some )?examples|list (?:them|it)(?: all)?|all of them|what about the other bots|show me everything|more(?: detail| details)?|elaborate|explain(?: in detail)?|and what else)$/.test(
      v,
    )
  )
    return { type: "capabilities", expand: true };
  if (native === "capability_discovery") return { type: "capabilities" };
  const deal = room.name?.toLowerCase().trim();
  if (deal)
    for (const prep of [" with ", " in ", " for ", " on "])
      if (v.endsWith(prep + deal)) v = v.slice(0, -(prep + deal).length);
  v = v
    .replace(
      /^(?:can you |could you |would you )?(?:tell me|show me|explain) (?:exactly )?/,
      "",
    )
    .replace(
      /(?: (?:in|on|for|with|using|about) (?:this|my|our|the|these|this sample|this specific|the selected|the current) (?:deal|project|records|data|files|documents|workspace|preview|investigation)| here| for (?:us|me)| right now| in this chat| exactly)$/,
      "",
    )
    .replace(/^(what(?: all)?) exactly /, "$1 ");
  const about = v.match(
    /^(?:what(?:'s| is) (?:the |a )?(closing|diligence|dependencies|dependency|custom mission) bot(?: for)?|how (?:does|can) (?:the |a )?(closing|diligence|dependencies|dependency|custom mission) bot (?:work|help(?: me)?))$/,
  );
  if (about)
    return {
      type: "capabilities",
      focus: botNames.indexOf(
        (about[1] || about[2]).replace(/^dependency$/, "dependencies"),
      ),
    };
  const scoped = v.match(
    /^(?:what(?: all)? (?:can|does|do) (?:the |a |my |your )?(closing|diligence|dependencies|dependency|custom mission)(?: bot)? (?:do|handle|support)|what(?: all)? can you do (?:in|for|with) (closing|diligence|dependencies|custom mission))$/,
  );
  if (scoped)
    return {
      type: "capabilities",
      focus: botNames.indexOf(
        (scoped[1] || scoped[2]).replace(/^dependency$/, "dependencies"),
      ),
    };
  const core = v
    .replace(/^(what (?:else )?can (?:you|u) do) for me$/, "$1")
    .replace(
      /\b(?:centropy|finnor ai|this bot|this assistant|this app|the assistant)\b/,
      "you",
    )
    .replace(/^what does you /, "what do you ");
  if (
    classifyConversationTurn(core) === "capability_discovery" ||
    /^(?:what(?: all| else)? (?:can|could) (?:you|u|i|we) (?:do|handle|help(?: me| us)? with|assist(?: me| us)? with)|(?:your |all |all your )?(?:capabilities|features|functions|skills|commands)|(?:what are|list|show|describe|explain) (?:all |all of )?(?:your |centropy's |the )?(?:capabilities|features|functions|skills|commands)|(?:show me |tell me )?(?:everything|all (?:the things|that)) you can do|what (?:else )?do you (?:offer|help with)|what (?:are|is) (?:you|centropy) capable of|how can (?:you|u) (?:help|assist)(?: me| us)?|how (?:do|can) i use (?:this bot|you))$/.test(
      core,
    )
  )
    return { type: "capabilities" };
  return null;
}

function details(room, focus, expanded) {
  const hasLedger = room.sources.some((x) => x.kind === "ledger");
  const library = room.sources.some(
    (x) => x.kind !== "ledger" && !/^W\d+$/.test(x.id),
  );
  const examples = room.example === true;
  const options = {
    ledger: [
      "Customer exposure",
      "Group accounts by parent and calculate the impact of losing revenue.",
    ],
    records: [
      "Source library",
      library
        ? "Search your documents and check which version supports a finding."
        : "Add a document or customer ledger to start an investigation.",
    ],
    diligence: [
      "Diligence",
      examples
        ? "Track a seller’s delivery from receipt through review and acceptance."
        : "See which evidence requests are still open.",
    ],
    dependencies: [
      "Dependencies",
      examples
        ? "Trace how a missing consent can delay a filing."
        : "Trace which checks are waiting on other work.",
    ],
    closing: [
      "Closing",
      "See what still needs verification before the deal can close.",
    ],
    memo: [
      "Investment memo",
      "Collect cited findings in a draft for the investment committee.",
    ],
    custom: [
      "Custom mission",
      "Watch a specific deal check as the evidence changes.",
    ],
    work: [
      "Work",
      "Assign an owner to a check and review the supporting evidence.",
    ],
    bots: ["All bots", "Choose a different responsibility for this deal."],
  };
  const financial = hasLedger ? "ledger" : "records";
  const routes = expanded
    ? [
        financial,
        "diligence",
        "dependencies",
        "closing",
        "custom",
        "work",
        "memo",
        "records",
      ]
    : focus === 0
      ? ["closing", "dependencies", "work"]
      : focus === 1
        ? ["diligence", "records", "dependencies"]
        : focus === 2
          ? ["dependencies", financial, "closing"]
          : focus === 3
            ? ["custom", "work", "bots"]
            : [financial, "diligence", "dependencies", "closing", "memo"];
  return [...new Set(routes)].map((id) => ({
    id,
    title: options[id][0],
    detail: options[id][1],
  }));
}

export function conversationalReply(
  room,
  question,
  prior = {},
  focus = null,
  thread,
) {
  const match = intent(question, prior, room, thread);
  if (!match) return null;
  const name = room.name || "this deal";
  const selected = match.focus ?? focus;
  let lead,
    items = [],
    note = "";
  if (match.lead) lead = match.lead;
  else if (match.type === "social") {
    const thanks = /\b(?:thanks?|thank you|thx)\b/i.test(question);
    lead = thanks
      ? "You’re welcome."
      : /\bwho are you\b/i.test(question)
        ? "I’m Centropy, Finnor AI’s workspace for private equity teams. I can help you check the evidence behind " +
          name +
          "."
        : legacyGreetingReply(question) ||
          "I’m here. How can I help with " + name + "?";
  } else if (match.type === "limits") {
    lead =
      "This preview uses local deal records and calculations. It can simulate a review, but it can’t send messages, approve a deal or run a live model.";
  } else {
    const introductions = [
      "I can check what’s holding up closing on " +
        name +
        " and what still needs a reviewer.",
      "I can check which requests are open on " +
        name +
        " and whether the evidence has been accepted.",
      "I can trace dependencies on " +
        name +
        " and show which records are holding up the next step.",
      "I can watch a check on " +
        name +
        " and show whether the evidence meets it.",
    ];
    lead = match.expand
      ? "Here’s the full set of tools you can use on " + name + "."
      : introductions[selected] ||
        "I can help you analyze " +
          name +
          ", check the evidence and prepare an investment memo.";
    items = details(room, selected, match.expand);
    note =
      "This preview works locally. It can’t send messages or approve a deal.";
  }
  return {
    kind: match.type,
    lead,
    items,
    note,
    lines: [lead, ...items.map((i) => i.title + " — " + i.detail), note].filter(
      Boolean,
    ),
    helpTopic: match.type === "capabilities",
    sources: [],
    topics: prior?.topics || [],
    group: prior?.group,
    gap: false,
  };
}

export const modeFocus = (n) => ({ 1: 1, 3: 0, 4: 2, 5: 3 })[n] ?? null;

// Repair only the old local "no match" turns. Never change a cited finding,
// a live response, user input, evidence, memo content or the identity of a turn.
export function repairUnanswered(room) {
  const missed = (text) =>
    typeof text === "string" &&
    text.startsWith("I couldn’t verify that from ") &&
    text.endsWith("or add a source to the deal.");
  function repair(t, thread, mode) {
    const previous = thread.turns.at(-1);
    return conversationalReply(
      room,
      t.q,
      previous?.context || previous?.answer,
      mode,
      thread,
    );
  }
  const histories = new Map();
  const turns = (room.turns || []).map((t) => {
    if (!histories.has(t.mode))
      histories.set(t.mode, { turns: [], offset: room.turnOffsets?.[t.mode] });
    const thread = histories.get(t.mode);
    const result = fixTurn(t, thread);
    thread.turns.push(result);
    return result;
  });
  function fixTurn(t, thread) {
    if (
      t.model !== "Centropy simulation" ||
      t.conversation ||
      t.refs?.length ||
      t.used?.length ||
      t.sources?.length ||
      !missed(t.text)
    )
      return t;
    const reply = repair(t, thread, modeFocus(t.mode));
    return reply
      ? {
          ...t,
          conversation: reply,
          text: reply.lines.join("\n\n"),
          context: { ...t.context, helpTopic: reply.helpTopic },
        }
      : t;
  }
  const botThreads = {};
  for (const [key, items] of Object.entries(room.botThreads || {})) {
    const thread = { turns: [], offset: room.botOffsets?.[key] };
    const mode = Number(key.split("-")[0]);
    for (const t of items) {
      const missedReply =
        t.answer?.gap &&
        !t.answer.sources?.length &&
        t.answer.lines?.length === 1 &&
        missed(t.answer.lines[0]);
      const answer = missedReply && repair(t, thread, mode);
      thread.turns.push(answer ? { ...t, answer } : t);
    }
    botThreads[key] = thread.turns;
  }
  return { ...room, turns, botThreads };
}
