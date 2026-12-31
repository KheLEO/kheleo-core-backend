-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tournament_vitals_bracket_id_idx" ON "tournament_vitals" ("bracket_id") WHERE "bracket_id" IS NOT NULL;
