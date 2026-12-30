import variant from "@jitl/quickjs-singlefile-browser-release-sync"
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core"
import { z } from "zod"
import { visualParameters, type VisualProgramData } from "../../../../finnor-os/packages/shared-types/src/interactive-visual"

// No QuickJS bindings to the host. The only boundary is a string in and a
// validated frame out. Never inspect arbitrary guest properties or errors.
const num = z.number().min(-100000).max(100000)
const radius = num.nonnegative()
const color = z.string().regex(/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
const stroke = num.positive().max(100)
const xy = { x: num, y: num, color }
const draw = z.discriminatedUnion("op", [
  z.object({ op: z.literal("polygon"), points: z.array(z.tuple([num, num])).min(3).max(128), color }),
  z.object({ op: z.literal("rect"), ...xy, w: num, h: num, r: radius }),
  z.object({ op: z.literal("circle"), ...xy, r: radius }),
  z.object({ op: z.literal("line"), ...xy, x2: num, y2: num, width: stroke }),
  z.object({ op: z.literal("arc"), ...xy, r: radius, start: num, end: num, width: stroke }),
  z.object({ op: z.literal("text"), ...xy, value: z.string().max(360), size: num.positive().max(500),
    align: z.enum(["left", "center", "right"]), weight: num.min(100).max(1000) }),
])

// A principal or a population can be much larger than a drawing coordinate.
const amount = z.number().min(-1e12).max(1e12)
const control = { id: z.string().min(1).max(64), label: z.string().trim().min(1).max(90) }
const controls = z.array(z.discriminatedUnion("type", [
  z.object({ type: z.literal("button"), ...control, active: z.boolean() }),
  z.object({ type: z.literal("select"), ...control, options: z.array(z.string().trim().min(1).max(90)).min(1).max(32),
    value: num.int().nonnegative() }).refine(c => c.value < c.options.length),
  z.object({ type: z.literal("slider"), ...control, min: amount, max: amount, value: amount, step: amount.positive(),
    unit: z.string().max(16).optional() })
    .refine(c => c.min < c.max && c.min <= c.value && c.value <= c.max),
])).max(72).refine(rows => new Set(rows.map(c => c.id)).size === rows.length)
const frame = z.object({
  draw: z.array(draw).max(600), controls, animate: z.boolean(),
  metrics: z.array(z.object({ label: z.string().trim().min(1).max(80),
    value: z.string().min(1).max(80), detail: z.string().max(160) })).max(6),
  explanation: z.string().max(2400),
  caption: z.object({ title: z.string().max(140), detail: z.string().max(600) }).optional(),
}).refine(f => f.draw.length > 0 || f.caption || f.controls.length > 0 || f.metrics.length > 0)

export type VisualFrame = z.infer<typeof frame>
export type WorkerResult = { frame: VisualFrame } | { failed: true }

// This entire string is interpreted inside WebAssembly. Helpers accumulate
// commands locally so we never call back across the VM boundary while drawing.
function guest({ items, program }: VisualProgramData) {
  return `(() => {
    "use strict";
    const render = function(${visualParameters.join(",")}) {
      ${program}
    };
    const s = {}, items = ${JSON.stringify(items)};
    const values = new Map();
    return raw => {
      const out = { draw: [], controls: [], animate: false, metrics: [], explanation: "" };
      const event = JSON.parse(raw);
      const read = (type, id, initial, min, max, step) => {
        const selected = event.type === type && event.id === id ? event.value : values.get(id) ?? initial;
        const count = Math.min(Math.floor((max-min)/step + 1e-9), Math.max(0, Math.round((selected-min)/step)));
        const value = Math.max(min, Math.min(max, Number((min + step * count).toPrecision(15))));
        values.set(id, value);
        return value;
      };
      event.range = (id,label,min,max,initial=min,step=1,unit="") => {
        const value = read("slider", String(id), initial, min, max, step);
        out.controls.push({type:"slider", id:String(id), label:String(label), min, max, value, step, unit:String(unit)});
        return value;
      };
      event.select = (id,label,options,initial=0) => {
        const value = read("select", String(id), initial, 0, options.length-1, 1);
        out.controls.push({type:"select", id:String(id), label:String(label), options, value});
        return value;
      };
      event.metric = (label,value,detail="") => {
        out.metrics.push({label:String(label),value:String(value),detail:String(detail)});
      };
      event.explain = text => { out.explanation += (out.explanation ? "\\n\\n" : "") + String(text) };
      const paint = op => { if (out.draw.length >= 600) throw 0; out.draw.push(op) };
      event.polygon = (points,color) => paint({op:"polygon",points,color});
      render(event, s, items,
        (x,y,w,h,color,r=0) => paint({op:"rect",x,y,w,h,color,r}),
        (x,y,r,color) => paint({op:"circle",x,y,r,color}),
        (x,y,x2,y2,color,width=2) => paint({op:"line",x,y,x2,y2,color,width}),
        (x,y,r,start,end,color,width=2) => paint({op:"arc",x,y,r,start,end,color,width}),
        (value,x,y,size,color,align="center",weight=500) => paint({op:"text",value:String(value),x,y,size,color,align,weight}),
        (id,label,active=false) => { out.controls.push({type:"button",id:String(id),label:String(label),active:!!active}) },
        (id,label,min,max,value,step=1) => { out.controls.push({type:"slider",id:String(id),label:String(label),min,max,value,step}) },
        (title,detail="") => { out.caption = {title:String(title),detail:String(detail)} },
        () => { out.animate = true }
      );
      return JSON.stringify(out);
    };
  })()`
}

async function createMachine(doc: VisualProgramData) {
  const engine = await newQuickJSWASMModuleFromVariant(variant)
  const vm = engine.newContext()
  vm.runtime.setMemoryLimit(8 * 1024 * 1024)
  vm.runtime.setMaxStackSize(256 * 1024)
  // QuickJS can poll as soon as it enters a function. A descheduled worker
  // may already be past its deadline before the first bytecode runs. Allow
  // a few polls for small frames, with a separate hard cap on interpreter
  // work and an independent wall-clock watchdog in the parent.
  let polls = 0
  let until = performance.now() + 150
  vm.runtime.setInterruptHandler(() => {
    polls++
    return polls > 512 || (polls > 4 && performance.now() > until)
  })
  const compiled = vm.evalCode(guest(doc), "visual.js", { type: "global" })
  if (compiled.error) {
    compiled.error.dispose()
    throw new Error("compile")
  }
  return (event: unknown) => {
    polls = 0
    until = performance.now() + 80
    const input = vm.newString(JSON.stringify(event))
    const result = vm.callFunction(compiled.value, vm.undefined, input)
    input.dispose()
    if (result.error) {
      result.error.dispose()
      throw new Error("render")
    }
    try {
      if (vm.typeof(result.value) !== "string") throw new Error("format")
      const raw = vm.getString(result.value)
      if (raw.length > 96000) throw new Error("size")
      return frame.parse(JSON.parse(raw))
    } finally {
      result.value.dispose()
    }
  }
}

// One private worker per mounted interactive reply. The client terminates
// the worker (including the entire WASM heap) on failure, reset or unmount.
let render: Awaited<ReturnType<typeof createMachine>> | undefined
self.onmessage = async ({ data }: MessageEvent<{ doc?: VisualProgramData; event: unknown }>) => {
  try {
    if (data.doc) render = await createMachine(data.doc)
    if (!render) throw new Error("init")
    self.postMessage({ frame: render(data.event) } satisfies WorkerResult)
  } catch {
    self.postMessage({ failed: true } satisfies WorkerResult)
  }
}
