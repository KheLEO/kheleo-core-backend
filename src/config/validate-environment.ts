import { existsSync, readFileSync } from 'node:fs';
import { normalizePemSecret, validateRsaKeyPairPem } from '../modules/auth/jwt-keys';

const ALLOWED_NODE_ENVS = new Set(['development', 'test', 'staging', 'production']);
const STRICT_NODE_ENVS = new Set(['production', 'staging']);
const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);
const REDIS_PROTOCOLS = new Set(['redis:', 'rediss:']);

const NUMERIC_BOUNDS = [
  ['PORT', 1, 65535],
  ['REDIS_PORT', 1, 65535],
  ['REDIS_DB', 0, 15],
  ['IDENTITY_SALT_VERSION', 1, 1000],
] as const;

function parseUrl(name: string, value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }
}

function parseBoundedInt(name: string, raw: unknown, min: number, max: number): number {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < min || raw > max) {
      throw new Error(`${name} is outside its valid range`);
    }
    return raw;
  }
  if (typeof raw !== 'string') {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${name} must not be empty`);
  }
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} is outside its valid range`);
  }
  return parsed;
}

export function validateEnvironment(env: Record<string, unknown>): Record<string, unknown> {
  const rawNodeEnv = env.NODE_ENV;
  const nodeEnv = rawNodeEnv === undefined ? 'development' : rawNodeEnv;
  if (typeof nodeEnv !== 'string' || !ALLOWED_NODE_ENVS.has(nodeEnv)) {
    throw new Error('NODE_ENV must be one of: development, test, staging, production');
  }
  const isStrict = STRICT_NODE_ENVS.has(nodeEnv);

  const required = (name: string): string => {
    const value = env[name];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${name} is required in ${nodeEnv}`);
    }
    return value.trim();
  };
  const optionalString = (name: string): string | undefined => {
    const value = env[name];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`${name} must be a non-empty string when provided`);
    }
    return value.trim();
  };

  for (const [name, min, max] of NUMERIC_BOUNDS) {
    if (env[name] !== undefined) {
      parseBoundedInt(name, env[name], min, max);
    }
  }

  if (isStrict) {
    for (const name of ['IDENTITY_PEPPER', 'DRILL_HMAC_SECRET', 'TELEMETRY_SERVICE_HMAC_SECRET']) {
      if (!/^[a-f0-9]{64,}$/i.test(required(name))) {
        throw new Error(`${name} must contain at least 32 random bytes encoded as hex`);
      }
    }

    const rawPrivateKey = typeof env.JWT_PRIVATE_KEY === 'string' ? env.JWT_PRIVATE_KEY.trim() : '';
    const rawPublicKey = typeof env.JWT_PUBLIC_KEY === 'string' ? env.JWT_PUBLIC_KEY.trim() : '';
    if (Boolean(rawPrivateKey) !== Boolean(rawPublicKey)) {
      throw new Error(`Both JWT_PRIVATE_KEY and JWT_PUBLIC_KEY must be provided in ${nodeEnv}`);
    }
    if (rawPrivateKey && rawPublicKey) {
      validateRsaKeyPairPem(normalizePemSecret(rawPrivateKey), normalizePemSecret(rawPublicKey));
    } else {
      const privatePath = required('JWT_PRIVATE_KEY_PATH');
      const publicPath = required('JWT_PUBLIC_KEY_PATH');
      if (!existsSync(privatePath)) {
        throw new Error('JWT_PRIVATE_KEY_PATH must identify a readable mounted key');
      }
      if (!existsSync(publicPath)) {
        throw new Error('JWT_PUBLIC_KEY_PATH must identify a readable mounted key');
      }
      validateRsaKeyPairPem(
        normalizePemSecret(readFileSync(privatePath, 'utf8')),
        normalizePemSecret(readFileSync(publicPath, 'utf8')),
      );
    }
  }

  const databaseUrlRaw = isStrict ? required('DATABASE_URL') : optionalString('DATABASE_URL');
  const databaseUrl = databaseUrlRaw ? parseUrl('DATABASE_URL', databaseUrlRaw) : undefined;
  if (databaseUrl && !POSTGRES_PROTOCOLS.has(databaseUrl.protocol)) {
    throw new Error('DATABASE_URL must use PostgreSQL');
  }

  const directUrlRaw = optionalString('DIRECT_URL');
  if (isStrict && databaseUrl?.port === '6543') {
    if (databaseUrl.searchParams.get('pgbouncer') !== 'true') {
      throw new Error('DATABASE_URL on Supavisor port 6543 must include pgbouncer=true');
    }
    const directUrl = parseUrl('DIRECT_URL', required('DIRECT_URL'));
    if (!POSTGRES_PROTOCOLS.has(directUrl.protocol)) {
      throw new Error('DIRECT_URL must use PostgreSQL');
    }
  } else if (directUrlRaw) {
    const directUrl = parseUrl('DIRECT_URL', directUrlRaw);
    if (!POSTGRES_PROTOCOLS.has(directUrl.protocol)) {
      throw new Error('DIRECT_URL must use PostgreSQL');
    }
  }

  const supabaseUrlRaw = isStrict ? required('SUPABASE_URL') : optionalString('SUPABASE_URL');
  if (supabaseUrlRaw) {
    const supabaseUrl = parseUrl('SUPABASE_URL', supabaseUrlRaw);
    if (isStrict && supabaseUrl.protocol !== 'https:') {
      throw new Error('SUPABASE_URL must use HTTPS');
    }
    if (!isStrict && supabaseUrl.protocol !== 'https:' && supabaseUrl.protocol !== 'http:') {
      throw new Error('SUPABASE_URL must use HTTP or HTTPS');
    }
  }

  if (isStrict) {
    required('SUPABASE_PUBLISHABLE_KEY');
  } else {
    optionalString('SUPABASE_PUBLISHABLE_KEY');
  }

  const supabaseJwtSecret = optionalString('SUPABASE_JWT_SECRET');
  if (isStrict && supabaseJwtSecret !== undefined && supabaseJwtSecret.length < 32) {
    throw new Error(`SUPABASE_JWT_SECRET must be at least 32 characters in ${nodeEnv}`);
  }

  const corsOriginsRaw = isStrict ? required('CORS_ORIGINS') : optionalString('CORS_ORIGINS');
  if (corsOriginsRaw) {
    for (const origin of corsOriginsRaw.split(',').map((item) => item.trim())) {
      const url = parseUrl('CORS_ORIGINS', origin);
      if (isStrict && (url.protocol !== 'https:' || url.origin !== origin)) {
        throw new Error('CORS_ORIGINS must contain exact HTTPS origins');
      }
      if (!isStrict && (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin)) {
        throw new Error('CORS_ORIGINS must contain exact HTTP or HTTPS origins');
      }
    }
  }

  const redisUrlRaw = optionalString('REDIS_URL');
  if (redisUrlRaw) {
    const redisUrl = parseUrl('REDIS_URL', redisUrlRaw);
    if (!REDIS_PROTOCOLS.has(redisUrl.protocol)) {
      throw new Error('REDIS_URL must use Redis TCP');
    }
    if (isStrict && redisUrl.protocol !== 'rediss:' && env.REDIS_TLS !== 'true') {
      throw new Error(`REDIS_URL must use TLS (rediss://) or set REDIS_TLS=true in ${nodeEnv}`);
    }
  } else if (isStrict) {
    required('REDIS_HOST');
  } else {
    optionalString('REDIS_HOST');
  }

  return env;
}
