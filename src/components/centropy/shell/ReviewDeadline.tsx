export function ReviewDeadline({ value }: { value: string }) {
  return <time dateTime={value}>Due {new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</time>
}
