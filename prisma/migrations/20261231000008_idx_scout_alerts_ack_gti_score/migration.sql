-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "scout_alerts_is_acknowledged_gti_score_idx" ON "scout_alerts" ("is_acknowledged", "gti_score" DESC);
