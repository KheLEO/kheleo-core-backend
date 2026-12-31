-- Single statement per file so prisma migrate deploy runs CONCURRENTLY outside a transaction block.
DROP INDEX CONCURRENTLY IF EXISTS "idempotency_records_key_expires_at_idx";
