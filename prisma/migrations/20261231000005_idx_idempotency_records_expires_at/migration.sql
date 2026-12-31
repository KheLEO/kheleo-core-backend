-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "idempotency_records_expires_at_idx" ON "idempotency_records" ("expires_at");
