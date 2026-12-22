"use client"

import { createContext, useContext, useId, useState } from "react"

export type FieldSchema = { type?: string | string[]; const?: unknown; enum?: unknown[]; properties?: Record<string, FieldSchema>; required?: string[]; items?: FieldSchema; additionalProperties?: boolean | FieldSchema; anyOf?: FieldSchema[]; oneOf?: FieldSchema[]; allOf?: FieldSchema[]; default?: unknown; format?: string; pattern?: string; minLength?: number; maxLength?: number; minimum?: number; maximum?: number; exclusiveMinimum?: number; minItems?: number; maxItems?: number }
export const humanLabel = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(/[_-]/g, " ").replace(/\bId\b/gi, "reference")
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
const NamedFacts = createContext<{ values: Record<string, string>; set: (name: string, value: string) => void } | null>(null)

export function schemaDefaults(schema: FieldSchema, supplied: Record<string, unknown> = {}): unknown {
  if (schema.const !== undefined) return schema.const
  if (schema.default !== undefined) return schema.default
  if (schema.type === "object") return Object.fromEntries(Object.entries(schema.properties ?? {}).flatMap(([key, child]) => {
    if (supplied[key] !== undefined) return [[key, supplied[key]]]
    if (child.const !== undefined || child.default !== undefined || schema.required?.includes(key)) {
      const value = schemaDefaults(child, supplied)
      return value === undefined ? [] : [[key, value]]
    }
    return []
  }))
  if (schema.type === "array") return []
  if (schema.type === "boolean") return false
  return undefined
}

function branchFits(schema: FieldSchema, value: unknown): boolean {
  if (schema.const !== undefined) return value === schema.const
  if (value === null || schema.type === "null") return value === null && schema.type === "null"
  if (schema.type === "array") return Array.isArray(value)
  if (schema.type === "integer") return typeof value === "number"
  if (schema.type === "object" || schema.properties) {
    if (typeof value !== "object" || Array.isArray(value)) return false
    const fields = schema.properties ?? {}
    if (schema.additionalProperties === false && Object.keys(value).some(key => !Object.hasOwn(fields, key))) return false
    return Object.entries(fields).every(([key, field]) => field.const === undefined || record(value)[key] === field.const)
  }
  return !schema.type || schema.type === typeof value
}

function formatLabel(choice: FieldSchema, index: number) {
  if (choice.type === "null") return "No value"
  const fields = choice.properties ?? {}
  const tag = Object.values(fields).find(field => field.const !== undefined)?.const
  const onlyField = Object.keys(fields).length === 1 ? Object.keys(fields)[0] : undefined
  return humanLabel(String(tag ?? onlyField ?? choice.type ?? `Format ${index + 1}`))
}

// HTML uses Unicode sets for pattern. Escape literal slashes and trailing
// hyphens in generated character classes while preserving ranges such as A-Z.
function htmlPattern(pattern?: string) {
  return pattern?.replace(/(?<!\\)(\/|-(?=\]))/g, "\\$1")
}

function Field({ schema, value, set, name, required, depth, baseId }: { schema: FieldSchema; value: unknown; set: (value: unknown) => void; name: string; required: boolean; depth: number; baseId: string }) {
  const namedFacts = useContext(NamedFacts)
  // A blank amount or an empty record cannot identify the chosen format.
  // Preserve the selection separately so it never supplies a value.
  const [format, setFormat] = useState("")
  const [localName, setLocalName] = useState("")
  const factName = namedFacts ? namedFacts.values[name] ?? "" : localName
  const setFactName = (value: string) => namedFacts ? namedFacts.set(name, value) : setLocalName(value)
  const id = `${baseId}-${name.replaceAll(/[^a-zA-Z0-9_-]/g, "-")}`
  const title = humanLabel(name.split(".").at(-1) ?? name)
  if (depth > 12) return <p role="alert">This field is deeper than the supported form limit.</p>
  if (!schema.type && !schema.properties && !schema.additionalProperties && !schema.enum && !schema.oneOf && !schema.anyOf && schema.const === undefined) {
    const kind = value === undefined ? format : value === null ? "null" : Array.isArray(value) ? "array" : typeof value
    const types: Record<string, FieldSchema> = { string: { type: "string" }, number: { type: "number" }, boolean: { type: "boolean" }, object: { type: "object", additionalProperties: true }, array: { type: "array", items: {} } }
    function chooseKind(next: string) {
      setFormat(next)
      set(next === "" ? undefined : next === "null" ? null : schemaDefaults(types[next]))
    }
    return <fieldset className="ct-record-field">
      <legend>{title}{required ? " *" : ""}</legend>
      <label htmlFor={id}>Fact type</label>
      <select data-workspace-field={`${name}:type`} id={id} required={required} value={kind} onChange={event => chooseKind(event.target.value)}>
        <option value="">Choose fact type</option>
        <option value="string">Text</option>
        <option value="number">Number</option>
        <option value="boolean">Yes or no</option>
        <option value="object">Named facts</option>
        <option value="array">List</option>
        <option value="null">No value</option>
      </select>
      {types[kind] && <Field key={kind} schema={types[kind]} name={`${name}.value`} value={value}
        set={next => { if (next === undefined) setFormat(kind); set(next) }} required depth={depth + 1} baseId={baseId} />}
    </fieldset>
  }
  if (schema.const !== undefined) return <div className="ct-record-field__fixed"><span>{title}</span><strong>{String(schema.const)}</strong></div>
  const alternatives = schema.oneOf ?? schema.anyOf
  if (alternatives?.length) {
    const selected = format === "" ? -1 : Number(format)
    const active = value === undefined ? selected
      : alternatives[selected] && branchFits(alternatives[selected], value) ? selected
        : alternatives.findIndex(choice => branchFits(choice, value))
    const choice = alternatives[active]
    function selectFormat(raw: string) {
      const index = raw === "" ? -1 : Number(raw)
      setFormat(raw)
      const next = alternatives?.[index]
      set(!next ? undefined : next.type === "null" ? null : schemaDefaults(next))
    }
    return <fieldset className="ct-record-field">
      <legend>{title}{required ? " *" : ""}</legend>
      <label htmlFor={id}>Value format</label>
      <select data-workspace-field={`${name}:format`} id={id} required={required} value={choice ? String(active) : ""}
        onChange={event => selectFormat(event.target.value)}>
        <option value="">Choose a value format</option>
        {alternatives.map((item, index) => <option key={index} value={index}>{formatLabel(item, index)}</option>)}
      </select>
      {choice && choice.type !== "null" && <Field key={active} schema={choice} name={`${name}.value`}
        value={value} set={next => { if (next === undefined) setFormat(String(active)); set(next) }} required depth={depth + 1} baseId={baseId} />}
    </fieldset>
  }
  if (schema.type === "object" || schema.properties || schema.additionalProperties) {
    const object = record(value), fields = Object.entries(schema.properties ?? {})
    const enabled = required || value !== undefined
    const key = factName.trim()
    const problem = !key ? null
      : ["__proto__", "constructor", "prototype"].includes(key) ? "This name is reserved."
      : Object.hasOwn(object, key) || Object.hasOwn(schema.properties ?? {}, key) ? "That name is already in use. Edit the existing field."
      : Object.keys(object).length >= 100 ? "This record has reached its limit of 100 fields."
      : null
    return <fieldset className="ct-record-field"><legend>{title}{required ? " *" : ""}</legend>{!required ? <label className="ct-record-field__include"><input data-workspace-field={`${name}:include`} type="checkbox" checked={enabled} onChange={(e) => set(e.target.checked ? schemaDefaults(schema) ?? {} : undefined)} /> Include {title}</label> : null}{enabled ? <>
      {fields.map(([key, child]) => <Field key={key} schema={child} value={object[key]} set={(next) => { const updated = { ...object }; if (next === undefined) delete updated[key]; else updated[key] = next; set(updated) }} name={`${name}.${key}`} required={Boolean(schema.required?.includes(key))} depth={depth + 1} baseId={baseId} />)}
      {schema.additionalProperties && <div className="ct-record-map">
        {Object.entries(object).filter(([field]) => !Object.hasOwn(schema.properties ?? {}, field)).map(([field, entry]) => <div key={field}>
          <Field schema={typeof schema.additionalProperties === "object" ? schema.additionalProperties : {}} name={`${name}.${field}`}
            value={entry} set={next => set({ ...object, [field]: next })} required depth={depth + 1} baseId={baseId} />
          <button type="button" onClick={() => { const updated = { ...object }; delete updated[field]; set(updated) }}>Remove {field}</button>
        </div>)}
        <label htmlFor={`${id}-key`}>Add a named fact</label>
        <input data-workspace-field={`${name}:new-key`} id={`${id}-key`} maxLength={80} placeholder="Fact name" value={factName}
          aria-invalid={Boolean(problem)} aria-describedby={problem ? `${id}-problem` : undefined}
          onChange={event => setFactName(event.target.value)} onKeyDown={event => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return
            event.preventDefault()
            if (!key || problem) return
            const initial = typeof schema.additionalProperties === "object" ? schemaDefaults(schema.additionalProperties) : undefined
            set({ ...object, [key]: initial })
            setFactName("")
          }} />
        {problem && <small id={`${id}-problem`} role="alert">{problem}</small>}
        <small>Press Enter to add. The owning service validates each named fact.</small>
      </div>}
    </> : null}</fieldset>
  }
  if (schema.type === "array") {
    const items = Array.isArray(value) ? value : [], max = Math.min(schema.maxItems ?? 50, 100)
    return <fieldset className="ct-record-field"><legend>{title}{required ? " *" : ""}</legend>{items.map((item, index) => <div className="ct-record-array" key={index}><Field schema={schema.items ?? { type: "string" }} name={`${name}.${index + 1}`} value={item} set={(next) => set(items.map((v, i) => i === index ? next : v))} required depth={depth + 1} baseId={baseId} /><button type="button" onClick={() => set(items.filter((_, i) => i !== index))}>Remove item {index + 1}</button></div>)}<button type="button" disabled={items.length >= max} onClick={() => set([...items, schemaDefaults(schema.items ?? { type: "string" }) ?? ""])}>Add {humanLabel(name.split(".").at(-1) ?? "item")}</button>{schema.minItems && items.length < schema.minItems ? <p>At least {schema.minItems} item{schema.minItems === 1 ? "" : "s"} required.</p> : null}</fieldset>
  }
  if (schema.type === "boolean") return <label className="ct-record-field__include"><input data-workspace-field={name} id={id} type="checkbox" checked={value === true} onChange={(e) => set(e.target.checked)} /> {title}{required ? " *" : ""}</label>
  if (schema.enum) return <label className="ct-record-field__scalar" htmlFor={id}>{title}{required ? " *" : ""}<select data-workspace-field={name} id={id} value={value === undefined ? "" : String(value)} required={required} onChange={(e) => set(e.target.value === "" ? undefined : schema.enum!.find((item) => String(item) === e.target.value))}><option value="">Choose {title}</option>{schema.enum.map((item) => <option key={String(item)} value={String(item)}>{humanLabel(String(item))}</option>)}</select></label>
  const numeric = schema.type === "integer" || schema.type === "number"
  const long = !numeric && (schema.maxLength ?? 200) > 1000 && schema.format !== "date-time"
  const attrs = { id, "data-workspace-field": name, required, value: typeof value === "string" || typeof value === "number" ? String(value) : "", maxLength: schema.maxLength, minLength: schema.minLength, onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(e.target.value === "" ? undefined : numeric ? Number(e.target.value) : e.target.value) }
  return <label className="ct-record-field__scalar" htmlFor={id}>{title}{required ? " *" : ""}{long ? <textarea {...attrs} rows={3} /> : <input {...attrs} type={numeric ? "number" : schema.format === "email" ? "email" : schema.format === "uri" ? "url" : "text"} step={schema.type === "integer" ? 1 : "any"} min={schema.minimum ?? (schema.exclusiveMinimum !== undefined ? schema.exclusiveMinimum + (schema.type === "integer" ? 1 : Number.EPSILON) : undefined)} max={schema.maximum} pattern={!numeric ? schema.format === "uuid" ? "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" : htmlPattern(schema.pattern) : undefined} placeholder={schema.format === "date-time" ? "2026-09-28T09:00:00Z" : undefined} />}{schema.format === "date-time" ? <small>Include the timezone. This is the effective time you are recording.</small> : null}</label>
}

export function StructuredFields({ schema, value, set, omit = [], namedFacts, onNamedFact }: { schema: FieldSchema; value: Record<string, unknown>; set: (value: Record<string, unknown>) => void; omit?: string[]; namedFacts?: Record<string, string>; onNamedFact?: (name: string, value: string) => void }) {
  const id = useId()
  return <NamedFacts.Provider value={namedFacts && onNamedFact ? { values: namedFacts, set: onNamedFact } : null}><div className="ct-record-fields">{Object.entries(schema.properties ?? {}).filter(([key]) => !omit.includes(key)).map(([key, child]) => <Field key={key} schema={child} name={key} value={value[key]} set={(next) => { const updated = { ...value }; if (next === undefined) delete updated[key]; else updated[key] = next; set(updated) }} required={Boolean(schema.required?.includes(key))} depth={0} baseId={id} />)}</div></NamedFacts.Provider>
}

export function RecordedFields({ value }: { value: unknown }) {
  const [limit, setLimit] = useState(20)
  if (value && typeof value === "object") {
    const entries = Object.entries(value)
    if (!entries.length) return <span>{Array.isArray(value) ? "No entries" : "No fields"}</span>
    const visible = entries.slice(0, limit)
    return <>{Array.isArray(value)
      ? <ol>{visible.map(([key, entry]) => <li key={key}><RecordedFields value={entry} /></li>)}</ol>
      : <dl className="ct-record-values">{visible.map(([key, entry]) =>
          <div key={key}><dt>{humanLabel(key)}</dt><dd><RecordedFields value={entry} /></dd></div>)}</dl>}
      {entries.length > limit && <button type="button" onClick={() => setLimit(previous => previous + 50)}>
        Show more ({entries.length - limit} remaining)
      </button>}</>
  }
  if (typeof value === "string" && /^https:\/\/[^\s]+$/.test(value)) return <a href={value} target="_blank" rel="noopener noreferrer">Open recorded link</a>
  return <span>{value === null ? "No value" : value === undefined ? "Omitted" : String(value)}</span>
}
