// Units are per 100 of target reference value. All rates are in basis points.
// No implied refinancing, tax shield, interim distributions or extra capital.
export type Terms = {
  price: number; debt: number; financingBps: number; upfront: number; operatingBps: number
  compressionBps: number; extensionMonths: number; carryBps: number; exitPayment: number
}
export const referenceTerms: Terms = Object.freeze({
  price: 100, debt: 0, financingBps: 0, upfront: 0, operatingBps: 0,
  compressionBps: 0, extensionMonths: 0, carryBps: 0, exitPayment: 0,
})

export function sensitivity(input: {
  terms: Terms; years: number; referenceBps: number; competingBps: number
}) {
  const { terms: t, years, referenceBps, competingBps } = input
  const inRange = (n: number, min: number, max: number) => Number.isFinite(n) && n >= min && n <= max
  if (!inRange(years, 0, 50) || !inRange(referenceBps, -10000, 1_000_000) ||
      !inRange(competingBps, -10000, 1_000_000) || !inRange(t.price, .01, 10000) ||
      !inRange(t.debt, 0, t.price) || !inRange(t.upfront, 0, 10000) || t.price <= t.debt ||
      !inRange(t.financingBps, 0, 10000) || !inRange(t.operatingBps, -10000, 100000) ||
      !inRange(t.compressionBps, 0, 10000) || !Number.isInteger(t.extensionMonths) ||
      !inRange(t.extensionMonths, 0, 120) || !inRange(t.carryBps, -10000, 10000) ||
      !inRange(t.exitPayment, 0, 10000)) return null
  const equity = t.price - t.debt + t.upfront
  const term = years + t.extensionMonths / 12
  const terminalDebt = t.debt * (1 + t.financingBps / 10000) ** term
  const gross = 100 * (1 + referenceBps/10000) * (1 + t.operatingBps/10000) *
    (1 - t.compressionBps/10000) * (1 + t.carryBps/10000) ** (t.extensionMonths/12)
  const afterDebt = gross - terminalDebt - t.exitPayment
  // The competing allocation matures at the original horizon. Assume the
  // proceeds are held flat during any extension. The buyer has recourse
  // limited to paid-in equity. Report the unmet claims separately.
  const multiple = 1 + competingBps/10000
  const residual = Math.max(0, afterDebt)
  const parityPrice = multiple > 0 ? residual / multiple + t.debt - t.upfront : null
  const incremental = residual - equity * multiple
  // Independently invert the equity hurdle before presenting a bid ceiling.
  if (parityPrice !== null && Math.abs((parityPrice - t.price)*multiple - incremental) > 1e-7) return null
  return { equity, terminalDebt, claimsShortfall: Math.max(0,-afterDebt), residual, incremental,
    parityPrice: parityPrice !== null && parityPrice > t.debt ? parityPrice : null,
    equityReturnBps: (residual / equity - 1) * 10000 }
}
