import { reviewFulfillment } from "../../../packages/orchestration/src/fulfillment-discovery"
import { FulfillmentFacts } from "../../../packages/shared-types/src/fulfillment-discovery"
import { investigate } from "../frontier"

const demo = FulfillmentFacts.parse({
  source: "Commercial heat pumps", currency: "USD", asOf: "2026-03-09T09:00:00Z",
  lots: [
    { id: "Reno", sku: "HP9", site: "Reno", units: 6, held: 1, unitCostCents: 320000, readyDay: 0 },
    { id: "Salem", sku: "HP9", site: "Salem", units: 8, held: 1, unitCostCents: 340000, readyDay: 0 },
  ],
  lanes: [
    { id: "R1", from: "Reno", to: "Boise", days: 1, unitCostCents: 12000, capacity: 5 },
    { id: "S1", from: "Salem", to: "Boise", days: 2, unitCostCents: 25000, capacity: 3 },
    { id: "S2", from: "Salem", to: "Seattle", days: 1, unitCostCents: 10000, capacity: 4 },
  ],
  requests: [
    { id: "Atlas", sku: "HP9", destination: "Boise", units: 8, unitPriceCents: 640000, dueDay: 2, splitAllowed: true },
    { id: "Delta", sku: "HP9", destination: "Seattle", units: 4, unitPriceCents: 500000, dueDay: 1, splitAllowed: false },
  ],
})

const blocked = FulfillmentFacts.parse(demo)
blocked.requests[0].splitAllowed = false
blocked.lanes[1].capacity = 2

const $ = id => document.getElementById(id)
const usd = cents => "$" + Math.floor(cents / 100).toLocaleString("en-US") +
  (cents % 100 ? "." + String(cents % 100).padStart(2, "0") : "")
const units = n => n + (n === 1 ? " unit" : " units")
const sum = (rows, value) => rows.reduce((total, row) => total + value(row), 0)
let snapshot
let current
let replay
let concealed

// IDs are restricted by FulfillmentFacts. Free-text source labels use textContent.
const groups = [
  ["requests", "Orders", r => [r.id, r.sku + " · " + r.destination], [
    ["units", "Units"], ["unitPriceCents", "Sale $"], ["dueDay", "Due day"], ["splitAllowed", "Split"],
  ]],
  ["lots", "Stock", r => [r.id, r.sku + (r.site === r.id ? "" : " · " + r.site)], [
    ["units", "Units"], ["unitCostCents", "Cost $"], ["held", "Reserve"], ["readyDay", "Ready day"],
  ]],
  ["lanes", "Freight", r => [r.from + " → " + r.to, r.id], [
    ["capacity", "Capacity"], ["unitCostCents", "Cost $"], ["days", "Days"],
  ]],
]

function records(group, title, label, columns) {
  return `<section class="group"><h3>${title}</h3>
    <div class="fields ${group}">
      <b class="sub"></b>${columns.map(([, name]) => `<b class="sub">${name}</b>`).join("")}
      ${snapshot[group].map((row, index) => {
        const [id, description] = label(row)
        return `<div class="name">${id}<small>${description}</small></div>` +
          columns.map(([key, name]) => {
            const data = `data-path="${group}.${index}.${key}" aria-label="${title} ${row.id} · ${name}"`
            const field = input => `<label class="field"><span>${name}</span>${input}</label>`
            if (key === "splitAllowed") return field(`<input type="checkbox" role="switch" ${data} ${row[key] ? "checked" : ""}>`)
            const money = key.endsWith("Cents")
            const min = key === "units" || key === "capacity" ? 1 : 0
            return field(`<input type="number" required ${data} min="${min}" max="${money ? 100000 : 30}"
              inputmode="${money ? "decimal" : "numeric"}" step="${money ? "0.01" : "1"}"
              value="${money ? row[key] / 100 : row[key]}">`)
          }).join("")
      }).join("")}
    </div></section>`
}

function start(facts, trial = null) {
  snapshot = facts
  replay = trial
  concealed = Boolean(trial)
  const illustrative = facts === demo || facts === blocked
  $("mode").textContent = trial ? "Synthetic trial · Offline" : illustrative ? "Illustrative case · Offline" : "Local file · Offline"
  $("source").textContent = trial ? trial.label : facts.source
  $("snapshot").textContent = new Date(facts.asOf).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC",
  }) + " UTC"
  $("snapshot").dateTime = facts.asOf
  $("tip").textContent = trial ? "Which orders would you fill? Look for a plan that fits the cash limit and meets every delivery date."
    : facts === demo
    ? "Try switching off Split for Atlas. See what happens when the buyer requires one shipment."
    : facts === blocked ? "Atlas starts with a blocked order. Select Test changes to find out which terms matter."
      : "Enter your spending limit. Switch on Split only where a buyer accepts multiple shipments."
  $("cash").value = trial ? String(trial.cashCents / 100) : illustrative ? "44000" : "0"
  $("trial").hidden = !trial
  $("receipt").textContent = trial ? `Trial ${trial.id} · Seed ${trial.seed}` : ""
  $("records").innerHTML = groups.map(args => records(...args)).join("")
  update()
}

const samples = __LAB_CASES__
$("replay").hidden = !samples.length
samples.forEach((sample, i) => {
  const button = document.createElement("button")
  const label = "Case " + String(i + 1).padStart(2, "0")
  button.textContent = label
  button.onclick = () => {
    start(FulfillmentFacts.parse(sample.facts), { ...sample, label })
    $("cash").focus({ preventScroll: true })
    document.querySelector("main").scrollIntoView()
  }
  $("cases").append(button)
})
$("restore").onclick = () => start(snapshot, replay)

// Parse the characters as whole cents to avoid rounding values such as $1.15.
function numeric(input, dollars) {
  const [whole, part = ""] = input.value.split(".")
  const valid = input.validity.valid && (dollars ? /^\d+(\.\d{1,2})?$/ : /^\d+$/).test(input.value)
  input.setAttribute("aria-invalid", String(!valid))
  if (!valid) return null
  return dollars ? Number(whole) * 100 + Number(part.padEnd(2, "0")) : Number(whole)
}

function update() {
  const facts = FulfillmentFacts.parse(snapshot)
  const cash = numeric($("cash"), true)
  let error = cash === null ? "Enter a spending limit from $0 to $999,999,999 with up to two decimal places." : ""
  for (const input of $("records").querySelectorAll("input")) {
    const [group, index, key] = input.dataset.path.split(".")
    const value = input.type === "checkbox" ? input.checked : numeric(input, key.endsWith("Cents"))
    if (value === null) error ||= `${input.getAttribute("aria-label")} must be ${input.min} to ${input.max}${key.endsWith("Cents") ? " with up to two decimal places" : " in whole numbers"}.`
    else facts[group][index][key] = value
  }
  for (const [i, lot] of facts.lots.entries()) {
    if (lot.held <= lot.units) continue
    document.querySelector(`[data-path="lots.${i}.held"]`).setAttribute("aria-invalid", "true")
    error ||= `The reserve in ${lot.id} exceeds stock.`
  }
  $("invalid").textContent = error
  current = error ? null : { facts, cash }
  $("alternative").replaceChildren()
  $("investigate").disabled = Boolean(error) || concealed
  document.querySelector(".terms").hidden = concealed
  $("reference").textContent = ""
  if (error) {
    $("headline").textContent = "Search paused. " + error
    $("decision").replaceChildren()
    $("quick").textContent = "Check your inputs"
    observer.disconnect()
    return
  }
  const edited = replay && (cash !== replay.cashCents || JSON.stringify(facts) !== JSON.stringify(snapshot))
  if (concealed) {
    observer.disconnect()
    $("quick").textContent = "Review this case ↓"
    $("decision").replaceChildren()
    $("headline").innerHTML = `<div class="tag">Synthetic trial</div><h2>${replay.label}</h2>
      <p>${edited ? "Compare your edited scenario with the original trial." : "Inspect the inputs first. The plan and original benchmark are hidden."}</p>
      <button id="reveal">Reveal result</button>`
    $("reveal").onclick = () => {
      concealed = false
      update()
      $("results").scrollIntoView({ block: "start" })
    }
    return
  }
  const review = reviewFulfillment(facts, cash)
  render(facts, review)
  if (replay) {
    const same = review.contributionCents === replay.target
    const comparison = edited ? "Inputs changed. This benchmark applies only to the original case."
      : !review.exhaustive ? (same ? "The search matched it but hit its limit before proving it." : "The search stopped short of this result.")
      : same ? "The search matched it and proved no better plan fits." : "The search and the recorded result differ."
    $("reference").textContent = `Recorded optimum for the original inputs · ${usd(replay.target)}. ${comparison}`
  }
}

$("blocked").onclick = () => {
  start(blocked)
  $("alternative").textContent = "Demo loaded. Atlas requires one shipment and S1 can carry two units. Select Test changes to explore options."
  $("investigate").focus()
}

$("investigate").onclick = async () => {
  const input = current
  if (!input) return
  const target = $("alternative")
  $("investigate").disabled = true
  target.textContent = "Comparing possible terms…"
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  if (input !== current) return
  const result = investigate(input.facts, input.cash)
  const { best, permitsComparison, tested, possible, unfinished } = result
  $("investigate").disabled = false
  if (!permitsComparison) {
    target.textContent = "The current search hit its limit. We need a confirmed starting value to measure a gain."
  } else {
    target.replaceChildren()
    if (best) {
      const changes = document.createElement("ul")
      for (const description of best.changes) {
        const li = document.createElement("li")
        li.textContent = description
        changes.append(li)
      }
      const plan = document.createElement("details")
      plan.innerHTML = "<summary>View hypothetical shipments</summary>"
      for (const row of best.plan) {
        const line = document.createElement("p")
        line.textContent = `${row.requestId} · ${units(row.units)} from ${row.lotId} via ${row.laneId}`
        plan.append(line)
      }
      target.innerHTML = `<strong>+${usd(best.gainCents)} before fees</strong>
        <p>Extra contribution over the current best plan at the same prices.
          ${best.onlyTogether ? "These changes work together. Neither helps alone." : ""}</p>`
      target.append(changes)
      const fee = document.createElement("p")
      fee.textContent = `Maximum total upfront fee for this plan is ${usd(best.maxFeeCents)} to stay within cash and still improve the result.`
      target.append(fee, plan)
    } else {
      target.textContent = !possible ? "All buyers already allow splits or need only one unit, and every route is at the lab limit."
        : tested === unfinished ? "No comparison finished within the search limit."
          : "No extra contribution found in the completed comparisons."
    }
    const scope = document.createElement("small")
    scope.textContent = `Tested ${tested} of ${possible} scenarios${unfinished ? " · " + unfinished + " unfinished" : ""}.`
    target.append(scope)
  }
  target.scrollIntoView({ block: "nearest" })
}

function render(facts, review) {
  const { plan, revenueCents, costCents, contributionCents, singleSourceCents, exhaustive, status } = review
  const confirmed = singleSourceCents !== null
  const gain = confirmed ? contributionCents - singleSourceCents : null
  const chosen = new Set(plan.map(row => row.requestId))
  const verdict = status === "no_gain" ? "No positive contribution" : status === "incomplete"
    ? "No plan found yet" : `${chosen.size} of ${facts.requests.length} orders in this plan`
  const amount = status === "incomplete" ? "Undetermined" : usd(contributionCents)
  $("quick").innerHTML = `<b>${amount} projected</b> Review ↓`
  $("headline").innerHTML = `
    <div class="row"><span class="tag">Projected contribution</span>
    <span class="badge">${exhaustive ? "Search complete" : "Limit reached"}</span></div>
    <div class="amount">${amount}</div>
    <p>${verdict}. ${exhaustive ? "Compared with leaving all orders unfilled." : "Other options remain unchecked."}</p>
    <div class="compare">
      <div>Best with one shipment per order<b>${confirmed ? usd(singleSourceCents) : "Unconfirmed"}</b></div>
      <div>Extra from allowing splits<b>${confirmed ? (gain ? "+" : "") + usd(gain) : "Unconfirmed"}</b></div>
    </div>`
  const shipments = plan.map(row => {
    const lot = facts.lots.find(l => l.id === row.lotId)
    const lane = facts.lanes.find(l => l.id === row.laneId)
    return { ...row, arrival: lot.readyDay + lane.days, stock: lot.unitCostCents * row.units, freight: lane.unitCostCents * row.units }
  })
  const detail = facts.requests.map(request => {
    const rows = shipments.filter(s => s.requestId === request.id)
    return `<div class="order">
      <div class="row"><b>${request.id} · ${request.destination}</b><span>${!rows.length ? "Unfilled" : usd(request.unitPriceCents * request.units - sum(rows, r => r.stock + r.freight))}</span></div>
      ${rows.map(row => `<p>${units(row.units)} from ${row.lotId} via ${row.laneId} · arrival day ${row.arrival}, due day ${request.dueDay}</p>`).join("") ||
        `<p>${explain(facts, request, review)}</p>`}
    </div>`
  }).join("")
  $("decision").innerHTML = `
    <div class="summary">
      <div>Sales<strong>${usd(revenueCents)}</strong></div>
      <div>Stock<strong>${usd(sum(shipments, r => r.stock))}</strong></div>
      <div>Freight<strong>${usd(sum(shipments, r => r.freight))}</strong></div>
      <div>Unspent<strong>${usd(review.spendLimitCents - costCents)}</strong></div>
    </div>
    <div class="breakdown">
      <div class="row"><h2>From stock to buyer</h2><small>${review.searchSteps.toLocaleString("en-US")} search steps</small></div>
      <div id="diagram" aria-hidden="true">
        <div>${facts.lots.map(l => node(l.id, sum(plan.filter(s => s.lotId === l.id), s => s.units), l.units - l.held, "used")).join("")}</div>
        <svg id="lines"></svg>
        <div>${facts.requests.map(r => node(r.id, chosen.has(r.id) ? r.units : 0, r.units, "filled")).join("")}</div>
      </div>
      ${detail}
    </div>`
  draw(plan)
}

function explain(facts, order, review) {
  if (!review.exhaustive) return "The search stopped early. This order may still fit."
  const options = facts.lots.filter(lot => lot.sku === order.sku && lot.units > lot.held).flatMap(lot =>
    facts.lanes.filter(lane => lane.from === lot.site && lane.to === order.destination && lot.readyDay + lane.days <= order.dueDay)
      .map(lane => ({ lot, lane, cost: lot.unitCostCents + lane.unitCostCents })))
  if (!options.length) return "No matching stock and route can arrive in time."
  const stock = sum([...new Set(options.map(o => o.lot))], lot => lot.units - lot.held)
  const capacity = sum([...new Set(options.map(o => o.lane))], lane => lane.capacity)
  if (Math.min(stock, capacity) < order.units)
    return `At most ${units(Math.min(stock, capacity))} can arrive in time. The order needs ${order.units}.`
  if (!order.splitAllowed && !options.some(({ lot, lane }) => Math.min(lot.units - lot.held, lane.capacity) >= order.units))
    return `No single shipment can deliver all ${order.units} units on time. Splitting is off.`
  const rate = Math.min(...options.map(o => o.cost))
  if (rate >= order.unitPriceCents) return "Even the cheapest route leaves no margin."
  if (rate * order.units > review.spendLimitCents)
    return `Even at the cheapest rate, this order needs at least ${usd(rate * order.units)} upfront.`
  return "Including this order could not improve the total under these limits."
}

function node(id, used, total, label) {
  return `<div class="node${used ? "" : " unused"}" data-id="${id}">${id}<small>${used} / ${total} ${label}</small></div>`
}

const observer = new ResizeObserver(() => redraw())
let redraw = () => {}
function draw(plan) {
  const lines = $("lines")
  const center = el => {
    const { top, height } = el.getBoundingClientRect()
    return top + height / 2 - lines.getBoundingClientRect().top
  }
  redraw = () => {
    const w = lines.getBoundingClientRect().width
    lines.innerHTML = plan.map(s => {
      const from = center(lines.previousElementSibling.querySelector(`[data-id="${s.lotId}"]`))
      const to = center(lines.nextElementSibling.querySelector(`[data-id="${s.requestId}"]`))
      return `<path d="M0 ${from} C ${w * .48} ${from}, ${w * .52} ${to}, ${w} ${to}" stroke-width="${Math.min(s.units * 2.6, 22)}"/>`
    }).join("")
  }
  observer.disconnect()
  observer.observe(lines)
  redraw()
}

document.querySelector(".inputs").addEventListener("input", update)
$("reset").onclick = () => start(demo)
$("open").onclick = () => {
  $("file").value = ""
  $("error").textContent = ""
  $("load").showModal()
}
$("close").onclick = () => $("load").close()
$("example").textContent = JSON.stringify(demo, null, 2)
$("file").onchange = async () => {
  const file = $("file").files[0]
  if (!file) return
  if (file.size > 65536) {
    $("error").textContent = "Choose a JSON file up to 64 KB."
    return
  }
  try {
    const parsed = FulfillmentFacts.safeParse(JSON.parse(await file.text()))
    if (!$("load").open || $("file").files[0] !== file) return
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      $("error").textContent = "Check " + (issue.path.join(".") || "the snapshot") + ". " + issue.message
      return
    }
    start(parsed.data)
    $("load").close()
    $("cash").focus()
  } catch {
    $("error").textContent = "Unable to read the file. Check that it contains valid JSON."
  }
}
start(demo)
