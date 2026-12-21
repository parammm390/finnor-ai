import { resourceFiles } from "@/components/resources/resource-files"

export const dynamic = "force-static"
export const dynamicParams = false

const files = resourceFiles()

export function generateStaticParams() {
  return Array.from(files.keys(), file => ({ file }))
}

export async function GET(_request: Request, context: { params: Promise<{ file: string }> }) {
  const { file } = await context.params
  const csv = files.get(file)
  if (!csv) return new Response(null, { status: 404 })
  return new Response(csv, { headers: {
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": 'attachment; filename="' + file + '"',
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex",
  } })
}
