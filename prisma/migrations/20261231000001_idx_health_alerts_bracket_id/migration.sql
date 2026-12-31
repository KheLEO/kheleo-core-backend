-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "health_alerts_bracket_id_created_at_idx" ON "health_alerts" ("bracket_id", "created_at" DESC) WHERE "bracket_id" IS NOT NULL;
