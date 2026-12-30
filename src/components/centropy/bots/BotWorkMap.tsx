import { ChevronRight, X } from "lucide-react"
import { useState, type CSSProperties } from "react"
import { investigationTitle } from "../thread/thread-contract"
import type { SwarmProps } from "./BotSwarm"
import { BotAvatar } from "./BotAvatar"
import { botFinishes, botScale, type BotProfile } from "./bot-profiles"
import type { SwarmGroup, SwarmTask } from "./swarm-model"

function AssignmentBranch({ tasks, onOpen }: Pick<SwarmProps, "onOpen"> & { tasks: SwarmTask[] }) {
  const [expanded, expand] = useState(false)
  const thread = tasks[0].thread
  return <li>
    <button type="button" className="ct-branch-work" onClick={() => onOpen(thread.id, thread, tasks[0].assignment.workId)}>
      <strong>{investigationTitle(thread.title) || thread.activeDeal?.label || "Untitled conversation"}</strong>
      <small>{thread.activeDeal?.label || (tasks.length === 1 ? "1 assignment" : tasks.length + " assignments")}</small>
    </button>
    <div>
      {(expanded ? tasks : tasks.slice(0, 3)).map(({ assignment, specialist }) => {
        const title = assignment.capability.replace(/^(query|action|check|wait):/, "").replaceAll("_", " ")
        return <button type="button" key={assignment.id} className="ct-branch-worker" data-state={assignment.state}
          title={specialist + " · " + title} onClick={() => onOpen(thread.id, thread, assignment.workId)}>
          <span><strong>{specialist}</strong><small>{title}</small></span>
          <small>{assignment.state}</small><ChevronRight size={14} />
        </button>
      })}
      {tasks.length > 3 && <button type="button" className="ct-inline" onClick={() => expand(!expanded)}>
        {expanded ? <><X size={12} /> Collapse</> : "Show " + (tasks.length - 3) + " more"}
      </button>}
    </div>
  </li>
}

export function BotWorkMap({ groups, selected, choose, appearance, onOpen }: Pick<SwarmProps, "appearance" | "onOpen"> & {
  groups: SwarmGroup[]
  selected?: BotProfile
  choose: (slug: string) => void
}) {
  return <ul className="ct-work-map" aria-label="Assignment map">
    {groups.map(({ profile, tasks }) => {
      const look = appearance.appearance(profile)
      const branches = new Map<string, SwarmTask[]>()
      for (const task of tasks) {
        if (!branches.has(task.thread.id)) branches.set(task.thread.id, [])
        branches.get(task.thread.id)!.push(task)
      }
      return <li key={profile.slug} style={{ "--ct-bot-tint": botFinishes[look.finish], "--scale": botScale(profile) } as CSSProperties}>
        <button type="button" aria-pressed={profile === selected} onClick={() => choose(profile.slug)}>
          <span className="ct-fleet__portrait"><BotAvatar mode="tile" paused={appearance.paused} profile={profile} appearance={look} /></span>
          <strong>{profile.name}</strong>
        </button>
        <ul>{[...branches].map(([id, group]) => <AssignmentBranch key={id} tasks={group} onOpen={onOpen} />)}</ul>
      </li>
    })}
  </ul>
}
