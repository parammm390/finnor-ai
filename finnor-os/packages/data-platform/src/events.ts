// Real, queryable cross-entity timeline. Every repository write in this package records
// one of these in the same transaction — see schema.ts's businessEvents comment for why
// this can't just be actionLog (requires a non-null domain_action_id) or scanFindings
// (a transient digest-once queue, not history).

import { businessEvents, type Db } from "@finnor/db";
import { CANONICAL_ENTITY_TYPES, type CanonicalEntityType } from "@finnor/shared-types";
import { sql } from "drizzle-orm";

export interface RecordEventParams {
  tenantId: string;
  entityType: string;
  entityId: string;
  eventType: string;
  payload?: Record<string, unknown>;
  source?: string;
}

export async function recordBusinessEvent(db: Db, event: RecordEventParams): Promise<void> {
  await recordBusinessEvents(db, [event]);
}

export async function recordBusinessEvents(db: Db, events: readonly RecordEventParams[]): Promise<void> {
  if (!events.length) return;
  for (const event of events) {
    if (CANONICAL_ENTITY_TYPES.includes(event.entityType as CanonicalEntityType)) {
      const resolved = await db.execute<{ tenant_id: string | null }>(sql`
        SELECT finnor_os.canonical_entity_tenant(${event.entityType}, ${event.entityId}::uuid)::text AS tenant_id
      `);
      if (resolved.rows[0]?.tenant_id !== event.tenantId) {
        throw new Error("Business event canonical entity does not belong to tenant");
      }
    }
  }
  await db.insert(businessEvents).values(events.map((event) => ({
    tenantId: event.tenantId,
    entityType: event.entityType,
    entityId: event.entityId,
    eventType: event.eventType,
    payload: event.payload ?? {},
    source: event.source ?? null,
  })));
}
