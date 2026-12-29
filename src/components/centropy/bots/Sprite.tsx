import type { BotCasing } from "./bot-profiles"

// The silhouette is the bot's casing. Eyes carry expression independently of
// hue so that a failed assignment still reads without color.
export function Sprite({ shape, mood = "quiet" }: { shape: BotCasing | "hub"; mood?: string }) {
  const face = mood === "completed" || mood === "done" || mood === "happy" ? "smile"
    : mood === "failed" ? "cross" : mood === "waiting" ? "line" : "dot"
  return <svg aria-hidden viewBox="0 0 100 100" fill="currentColor" focusable="false">
    {shape === "hub" ? <circle cx="50" cy="50" r="47" />
      : shape === "keel" ? <path d="M38 14Q50 -5 62 14L97 76Q104 94 84 94H16Q-4 94 3 76Z"/>
      : shape === "dial" ? <g>{Array.from({ length: 9 }, (_, i) =>
          <rect key={i} x="41" y="1" height="35" width="18" rx="6" transform={"rotate(" + i * 40 + " 50 50)"} />)}
          <circle cx="50" cy="50" r="38" /></g>
      : shape === "sill" ? <rect x="1" y="22" width="98" height="56" rx="28" />
      : shape === "relay" ? <rect x="9" y="7" width="82" height="86" rx="19" />
      : shape === "orbit" ? <path d="M31 13C38 0 62 0 69 13L94 39Q104 50 94 61L69 87C62 100 38 100 31 87L6 61Q-4 50 6 39Z" />
      : <g>{[26,74].flatMap(x => [26,74].map(y => <circle key={x+"."+y} cx={x} cy={y} r="24.7" />))}<circle cx="50" cy="50" r="28" /></g>}
    <g data-eyes="" fill="#161619">
      {[36,64].map(x => <g key={x} transform={"translate(" + x + " " + (shape === "keel" ? 64 : 49) + ")"}>
        {face === "dot" ? <ellipse rx="6" ry="7.2" /> : <path fill="none" stroke="#161619" strokeWidth="5.6" strokeLinecap="round"
          d={face === "smile" ? "M-7 2 Q0 -11 7 2" : face === "cross" ? "M-5 -5 L5 5M-5 5L5 -5" : "M-6 0H6"} />}
      </g>)}
      {shape === "hub" && face === "dot" && <circle cx="50" cy="50" r="2.3" />}
    </g>
  </svg>
}
