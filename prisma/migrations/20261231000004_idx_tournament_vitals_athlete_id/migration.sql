-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tournament_vitals_athlete_id_idx" ON "tournament_vitals" ("athlete_id");
