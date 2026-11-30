import type { DiligenceAssertion } from "@finnor/shared-types";
import { scaled, sumQuantities } from "../primary-diligence/reconcile";
import { canonical, reference } from "../primary-diligence/store";

function instantKey(value: string) {
  const seconds = value.replace(/\.(\d+)/, "");
  const fraction = value.match(/\.(\d+)/)?.[1]?.replace(/0+$/, "") ?? "";
  return [Date.parse(seconds), fraction];
}

function period({ semantics }: DiligenceAssertion) {
  return {
    start: instantKey(semantics.periodStart), end: instantKey(semantics.periodEnd),
    cutoff: instantKey(semantics.cutoff), calendar: semantics.calendarRef, basis: semantics.timeBasis,
  };
}

function earningsDefinition({ field, predicateKind, semantics }: DiligenceAssertion) {
  return {
    field, predicateKind, basis: semantics.basisRef, currency: semantics.currency, units: semantics.units,
    grossNetTreatment: semantics.grossNetTreatment, recognitionRule: semantics.recognitionRule,
    consolidation: semantics.consolidationRef,
  };
}

function economicScope({ subject, semantics, economicRecordIds, requiredCoverage }: DiligenceAssertion) {
  return {
    subject, entity: semantics.legalEntityId, perimeter: [...semantics.perimeter].sort(),
    accounts: [...semantics.accountOrParticipantIds].sort(), records: [...economicRecordIds].sort(),
    population: requiredCoverage.populationId, populationRevision: requiredCoverage.populationRevision,
    members: [...requiredCoverage.members].sort(), recordKinds: [...requiredCoverage.requiredRecordKinds].sort(),
    completePopulation: requiredCoverage.completePopulation, measurementDesignRef: requiredCoverage.measurementDesignRef,
  };
}

export function compareDiligenceEarnings(incumbent: DiligenceAssertion, revised: DiligenceAssertion) {
  const incumbentRef = reference("V2", incumbent.assertionId, incumbent.revision, incumbent);
  const assertionRef = reference("V2", revised.assertionId, revised.revision, revised);
  const mismatches = ([
    ["period", period], ["earnings_definition", earningsDefinition], ["economic_scope", economicScope],
  ] as const).flatMap(([name, shape]) => canonical(shape(incumbent)) === canonical(shape(revised)) ? [] : [name]);
  if (mismatches.length) return {
    incumbentRef, assertionRef, recommendation: "hold_for_comparable_earnings" as const, calculation: null,
    evidenceGap: { kind: "comparable_earnings_source_required" as const, assertionRef: incumbentRef, mismatches },
  };

  const before = scaled(incumbent.amountOrState, incumbent), after = scaled(revised.amountOrState, revised);
  return {
    incumbentRef, assertionRef, recommendation: "obtain_primary_earnings_source" as const,
    calculation: before.kind === "EXACT" && after.kind === "EXACT" ? {
      basis: "reported_not_independently_verified" as const,
      incumbent: before.quantity, revised: after.quantity, difference: sumQuantities(after.quantity, before.quantity, -1n),
    } : null,
    evidenceGap: { kind: "primary_earnings_source_required" as const, assertionRef },
  };
}
