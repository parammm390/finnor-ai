"use client"

import dynamic from "next/dynamic"
import "./workspace.css"

const Workspace = dynamic(() => import("../../components/northstar/App"), {
  ssr: false,
  loading: () => <main role="status">Opening Project Northstar…</main>,
})

export default Workspace
