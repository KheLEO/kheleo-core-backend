-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "athlete_profiles_gti_idx" ON "athlete_profiles" ("gti" DESC);
