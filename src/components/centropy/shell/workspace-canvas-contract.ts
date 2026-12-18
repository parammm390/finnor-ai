import type { ComponentProps, ComponentType } from "react"
import type { AnswerCanvas } from "../canvas/AnswerCanvas"
import type { CanvasDocument } from "../canvas/CanvasDocument"
import type { CausalReplayPanel } from "../canvas/CausalReplayPanel"
import type { WorldExplorer } from "../world/WorldExplorer"
import type { HomeCanvas } from "./HomeCanvas"

export type WorkspaceRenderers = {
  AnswerCanvas?: ComponentType<ComponentProps<typeof AnswerCanvas>>
  CanvasDocument?: ComponentType<ComponentProps<typeof CanvasDocument>>
  CausalReplayPanel?: ComponentType<ComponentProps<typeof CausalReplayPanel>>
  HomeCanvas?: ComponentType<ComponentProps<typeof HomeCanvas>>
  WorldExplorer?: ComponentType<ComponentProps<typeof WorldExplorer>>
}
