"use client"

import { useLayoutEffect, useRef } from "react"
import { faceGeometry, printRelief, type Shell } from "./relief"

export function Sprite({ shape, color, mood, small }: { shape: Shell; color: string; mood: string; small: boolean }) {
  const shell = useRef<HTMLCanvasElement>(null)
  const hub = shape === "hub"
  useLayoutEffect(() => {
    printRelief(shell.current!, { shape }, color, hub ? 320 : small ? 88 : 192)
  }, [shape, color, small, hub])
  const face = mood === "completed" || mood === "done" || mood === "happy" ? "smile"
    : mood === "failed" ? "cross" : mood === "waiting" ? "line" : "dot"
  const { y, spread } = faceGeometry(shape)
  const r = small ? 6.9 : hub ? 5.3 : 5.8
  return <i aria-hidden className="ct-sprite">
    <canvas ref={shell}/>
    <svg viewBox="0 0 100 100" focusable="false">
      <g transform={"translate(50 " + y + ")"}>
        <g data-eyes="" fill="#14131b">
          {[-spread, spread].map(x => <g key={x} transform={"translate(" + x + " 0)"}>
            {face === "dot" ? <>
              <ellipse rx={r} ry={r * 1.32}/>
              {!small && <ellipse cx="-1.75" cy="-3.1" rx="1.35" ry="1.6" fill="#fbfdff" opacity=".85"/>}
            </> : <path fill="none" stroke="#18161d" strokeLinecap="round"
              style={{ strokeWidth: small ? 6.8 : 5.1 }}
              d={face === "smile" ? "M-6.6 1.7 Q0 -10.4 6.6 1.7" : face === "cross" ? "M-5 -5 L5 5M-5 5L5 -5" : "M-5.3 0H5.3"} />}
          </g>)}
          {hub && (face === "smile" ? <path d="M-5 4Q0 10 5 4" fill="none" stroke="#18161d" strokeLinecap="round" style={{ strokeWidth: 2.8 }}/>
            : <ellipse cx="0" cy="2" rx="2.4" ry="2.8"/>)}
        </g>
      </g>
    </svg>
  </i>
}
