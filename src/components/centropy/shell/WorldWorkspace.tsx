"use client"

import { WorldExplorer } from "../world/WorldExplorer"
import { CentropyWorkspace } from "./CentropyWorkspace"

export function WorldWorkspace() {
  return <CentropyWorkspace renderers={{ WorldExplorer }} />
}
