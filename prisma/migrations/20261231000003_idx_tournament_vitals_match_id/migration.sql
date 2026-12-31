-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tournament_vitals_match_id_idx" ON "tournament_vitals" ("match_id") WHERE "match_id" IS NOT NULL;
