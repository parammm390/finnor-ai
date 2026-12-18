"use client"

import { lazy } from "react"
import { AnswerCanvas } from "../canvas/AnswerCanvas"
import { CanvasDocument } from "../canvas/CanvasDocument"
import { CentropyWorkspace } from "./CentropyWorkspace"

const CausalReplayPanel = lazy(() => import("../canvas/CausalReplayPanel").then(module => ({ default: module.CausalReplayPanel })))

export function InvestigationWorkspace() {
  return <CentropyWorkspace renderers={{ AnswerCanvas, CanvasDocument, CausalReplayPanel }} />
}
