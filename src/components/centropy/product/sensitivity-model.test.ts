import { describe, expect, it } from "vitest"
import { checkSensitivityGrid, sensitivityOutput, sensitivityScale } from "./sensitivity-model"
import { formatSignedUnderwritingDelta, formatUnderwritingDisplayValue } from "./scenario-branch-model"

const cell = (rowIndex: number, value: string) => ({
  runId: "run" + rowIndex, rowIndex, columnIndex: 0, runStatus: "SUCCEEDED", runValidity: "VALID",
  result: { outputs: { net: { value, unit: "money", currency: "USD" } } },
})

describe("persisted sensitivity output", () => {
  it("relates signs and zero on one scale and excludes failed runs even if they carry a value", () => {
    const failed = { ...cell(3, "500000"), runStatus: "FAILED" }
    const cells = [cell(0, "-5.00"), cell(1, "0"), cell(2, "15.00"), failed]
    const scale = sensitivityScale(cells, "net")
    expect(scale?.origin).toBe(25)
    expect(scale?.bars.get("run0")).toEqual({ start: 0, width: 25, negative: true })
    expect(scale?.bars.get("run1")?.width).toBe(0)
    expect(scale?.bars.get("run2")).toEqual({ start: 25, width: 75, negative: false })
    expect(scale?.bars.has("run3")).toBe(false)
    expect(sensitivityOutput(failed, "net")).toBeNull()
    expect(sensitivityOutput({ ...cell(4, "222"), runValidity: "INVALID" }, "net")).toBeNull()
    expect(sensitivityScale(cells, "missing")).toBeNull()
  })
  // Regression property
  it("uses the origin for one-sided axes and preserves the measured endpoint", () => {
    expect(sensitivityScale([cell(0, "7"), cell(1, "8.59")], "net")).toMatchObject({ low: "0", high: "8.59", origin: 0 })
    expect(sensitivityScale([cell(0, "-7"), cell(1, "-4.2")], "net")).toMatchObject({ low: "-7", high: "0", origin: 100 })
    expect(sensitivityScale([cell(0, "0"), cell(1, "0")], "net")).toBeNull()
  })

  it("does not plot different currencies on the same scale", () => {
    const other = cell(1, "2")
    other.result.outputs.net.currency = "EUR"
    expect(sensitivityScale([cell(0, "1"), other], "net")).toBeNull()
  })
  it("rejects duplicate or out of range cells and inconsistent coverage", () => {
    const grid = { definition: { rowAxis: { values: ["4","5"] }, outputNodeIds: ["net"] }, cellCount: 2, complete: false, cells: [cell(0, "1")] }
    expect(() => checkSensitivityGrid(grid)).not.toThrow()
    expect(() => checkSensitivityGrid({ ...grid, complete: true })).toThrow()
    expect(() => checkSensitivityGrid({ ...grid, complete: true, cells: [cell(0,"1"), cell(0,"2")] })).toThrow()
    expect(() => checkSensitivityGrid({ ...grid, cells: [cell(2,"2")] })).toThrow()
  })
  it("preserves cents above the safe integer range and rounds exact decimal ties", () => {
    expect(formatUnderwritingDisplayValue("10000000000000099.98", "money").replace(/\D/g, "")).toBe("1000000000000009998")
    expect(formatSignedUnderwritingDelta("10000000000000099.98", "money").replace(/\D/g, "")).toBe("1000000000000009998")
    expect(formatSignedUnderwritingDelta("0.01005", "rate").replace(/\D/g, "")).toBe("101")
    expect(formatUnderwritingDisplayValue("1.005", "multiple").replace(/\D/g, "")).toBe("101")
  })
})
