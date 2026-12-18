"use client"

import { CentropyWorkspace } from "./CentropyWorkspace"
import { HomeCanvas } from "./HomeCanvas"

export function HomeWorkspace() {
  return <CentropyWorkspace renderers={{ HomeCanvas }} />
}
