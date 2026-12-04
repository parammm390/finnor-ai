import { z } from "zod"
import { EmployeeDeskWork } from "@/components/centropy/canvas/EmployeeDesk"

export default async function EmployeeDeskWorkPage({
  searchParams,
}: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { workId, sourceId, versionId, compare, focus } = await searchParams
  const work = z.string().uuid().safeParse(workId)
  const source = z.object({ sourceId: z.string().uuid(), versionId: z.string().uuid() }).safeParse({ sourceId, versionId })
  const returnFocus = typeof focus === "string" && /^desk-(cited|change)-[0-9a-f-]{36}$/i.test(focus) ? focus : undefined
  return <EmployeeDeskWork workId={work.success ? work.data : null}
    selection={source.success ? { ...source.data, compare: compare === "1" } : null} returnFocus={returnFocus} />
}
