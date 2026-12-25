"use client"

import { CentropyWorkspace } from "./CentropyWorkspace"
import { HomeCanvas } from "./HomeCanvas"

export default function PrivateHome() {
  return <CentropyWorkspace renderers={{ HomeCanvas }} />
}
