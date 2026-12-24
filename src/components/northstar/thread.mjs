// Each thread owns its own numbering, even when the shared notebook drops old turns.
export function appendTurn(room, turn) {
  const turns = [...room.turns, turn];
  const offsets = { ...room.turnOffsets };
  while (turns.length > 60) {
    const { mode } = turns.shift();
    offsets[mode] = (offsets[mode] || 0) + 1;
  }
  return { ...room, turns, turnOffsets: offsets };
}

export function threadFor(room, mode) {
  return {
    turns: room.turns.filter((t) => t.mode === mode),
    offset: room.turnOffsets?.[mode] || 0,
  };
}

export function botThread(room, key) {
  return {
    turns: room.botThreads?.[key] || [],
    offset: room.botOffsets?.[key] || 0,
  };
}

export function appendBotTurn(room, key, turn) {
  const { turns, offset } = botThread(room, key);
  const all = [...turns, turn];
  return {
    ...room,
    botThreads: { ...room.botThreads, [key]: all.slice(-25) },
    botOffsets: {
      ...room.botOffsets,
      [key]: offset + Math.max(0, all.length - 25),
    },
  };
}

const ordinals = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
];

function recall(text, turns, offset, followingRecall) {
  // Match the entire request. A seller's first message or a question about
  // a specific deal record must still be handled by the evidence engine.
  const v = text
    .replace(
      /^(?:(?:can|could|would) you )?(?:tell me |show me |remind me (?:of )?|repeat |recall |quote |remember )?/,
      "",
    )
    .replace(/ (?:here|in this (?:thread|chat|conversation))$/, "")
    .replace(/\b(?:messag|mesage|msg)\b/, "message")
    .replace(/\b(?:\d{1,4}(?:th|st|nd|rd))\b/, (n) => String(parseInt(n, 10)));
  if (
    /^how many (?:messages|questions|prompts) (?:have i|did i) (?:send|sent|ask|asked|write|written)$/.test(
      v,
    )
  ) {
    const n = offset + turns.length;
    return `Before this one, you sent ${n} message${n === 1 ? "" : "s"} in this thread.`;
  }
  const noun = v.match(
    /^(?:(?:what(?:'s|s| was| is)|which was|do you remember) )?my (?:very )?(\w+) (?:message|question|prompt|text|input)$/,
  );
  const verb = v.match(
    /^what (?:did i (?:just )?(?:say|ask|write|type|send)|i (?:said|asked|wrote|typed|sent))(?: (?:you|to you))?(?: (?:at the )?([a-z0-9]+))?$/,
  );
  const first =
    /^(?:what was )?the first (?:thing|message|question) i (?:asked|wrote|sent|said|typed)(?: you)?$/.test(
      v,
    );
  const next =
    followingRecall &&
    v.match(/^(?:and |what about |how about )?(?:(?:my|the) )?(\w+)(?: one)?$/);
  const position =
    noun?.[1] ||
    next?.[1] ||
    (first ? "first" : verb ? verb[1] || "previous" : "");
  const previous = /^(?:previous|last|before|earlier|previously)$/.test(
    position,
  );
  const number = previous
    ? offset + turns.length
    : /^\d{1,4}$/.test(position)
      ? Number(position)
      : ordinals.indexOf(position) + 1;
  if (!previous && !number) return null;
  if (!turns.length && !offset)
    return "This is your first message in this thread.";
  if (number <= offset)
    return "That message is no longer in this thread’s saved history.";
  const message = turns[number - offset - 1]?.q;
  if (!message) return "I can’t find that message in this thread yet.";
  const label = previous
    ? "Your previous message"
    : ordinals[number - 1]
      ? "Your " + ordinals[number - 1] + " message"
      : "Message " + number;
  return label + " was “" + message + "”";
}

export function threadReply(text, { turns = [], offset = 0 } = {}) {
  const last = turns.at(-1);
  const reply = last?.conversation || last?.answer;
  const remembered = recall(text, turns, offset, reply?.kind === "recall");
  if (remembered) return { type: "recall", lead: remembered };
  if (
    /^(?:wth|wtf|what the (?:hell|heck|fuck)|what|huh+|why|what do you mean|what does that mean|i don'?t (?:understand|get it)|come again|explain that|can you clarify|clarify)$/.test(
      text,
    )
  ) {
    // Keep short requests for reasoning on the deal engine’s cited follow-up path.
    if (text === "why" && (last?.refs?.length || reply?.sources?.length))
      return null;
    if (reply?.kind === "social")
      return {
        type: "clarify",
        lead: /^(?:¡Hola|Olá)/.test(reply.lead)
          ? "I matched your greeting. I meant “Hi! How can I help?” We can continue in English."
          : "We can talk about this chat or look into the deal. Which did you have in mind?",
      };
    if (reply?.kind === "clarify")
      return {
        type: "suggest",
        lead: "Try asking “What was my first message?” or “What’s holding up closing?”",
      };
    if (reply?.kind === "capabilities")
      return {
        type: "clarify",
        lead: "Pick one task to start with. I can check what’s missing from the deal or help you find a record.",
      };
    if (reply?.kind === "recall")
      return {
        type: "clarify",
        lead: "I looked back at your messages in this thread, counting from the first one you sent.",
      };
    if (last && (last.refs?.length || reply?.sources?.length))
      return {
        type: "clarify",
        lead:
          "For “" +
          last.q +
          "”, which part should I explain — the evidence or the conclusion?",
      };
    return {
      type: "clarify",
      lead: "I’m not sure what you mean. Are you asking about this chat or the deal?",
    };
  }
  if (/^(?:([a-z])\1{3,}|(?:ha){2,}h?|lol+|h+m+|umm+|uh+)$/.test(text))
    return { type: "pause", lead: "I’m here. What’s on your mind?" };
  if (/^(?:ok(?:ay)?|got it|cool|alright|makes sense|sounds good)$/.test(text))
    return {
      type: "acknowledge",
      lead: "What would you like to explore next?",
    };
  return null;
}
