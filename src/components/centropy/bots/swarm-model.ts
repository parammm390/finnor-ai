import { botKey, type BotProfile } from "./bot-profiles"
import type { WorkforceAssignmentProjection, WorkforceStatusProjection } from "../pe/contracts"
import type { ConversationThreadSummary } from "../thread/thread-contract"

export type SwarmTask = {
  assignment: WorkforceAssignmentProjection
  specialist: string
  thread: ConversationThreadSummary
}

export type SwarmGroup = {
  profile: BotProfile
  threads: ConversationThreadSummary[]
  tasks: SwarmTask[]
}

export function inFlight({ assignment }: SwarmTask) {
  return ["queued", "claimed", "running"].includes(assignment.state)
}

// A bot owns conversations. Only the exact Work reference on a visible
// conversation can connect a workforce assignment to that bot.
export function projectSwarm(profiles: BotProfile[], threads: readonly ConversationThreadSummary[], status: WorkforceStatusProjection | null) {
  const groups: SwarmGroup[] = profiles.map(profile => ({ profile, threads: [], tasks: [] }))
  const byBot = new Map(groups.map(group => [botKey(group.profile), group]))
  const links = new Map<string, { group: SwarmGroup; thread: ConversationThreadSummary } | null>()
  for (const thread of threads) {
    const group = thread.botPackId && byBot.get(thread.botId ?? thread.botPackId)
    if (!group || group.profile.packId !== thread.botPackId) continue
    group.threads.push(thread)
    if (!thread.activeWorkId) continue
    const key = thread.activeWorkId
    if (!links.has(key)) links.set(key, { group, thread })
    else if (links.get(key)?.thread.id !== thread.id) links.set(key, null)
  }
  if (!status || status.status === "unavailable") return groups
  const specialists = new Map(status.workers.map(worker => [worker.id, worker.name]))
  // History can retain "running" when its parent Work is already blocked
  // or closed. Only currentAssignments excludes those parent records.
  const current = new Set(status.currentAssignments.map(item => item.id))
  const unique = new Map<string, WorkforceAssignmentProjection>()
  for (const assignment of [
    ...status.assignments, ...status.currentAssignments,
    ...(status.completedAssignments ?? []), ...(status.blockedOrFailedAssignments ?? []),
  ]) {
    const previous = unique.get(assignment.id)
    if (!previous || previous.updatedAt <= assignment.updatedAt) unique.set(assignment.id, assignment)
  }
  for (const assignment of unique.values()) {
    const link = links.get(assignment.workId)
    if (!link) continue
    if (!current.has(assignment.id) && ["running", "queued", "claimed", "waiting"].includes(assignment.state)) continue
    const specialist = specialists.get(assignment.agentProfileId) || "Specialist"
    link.group.tasks.push({ assignment, specialist, thread: link.thread })
  }
  for (const { tasks } of groups) {
    tasks.sort((a, b) => Number(inFlight(b)) - Number(inFlight(a)) || b.assignment.updatedAt.localeCompare(a.assignment.updatedAt))
  }
  return groups
}
