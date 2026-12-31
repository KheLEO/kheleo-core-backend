import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { validateEnvironment } from '../src/config/validate-environment';

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 3072,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function validStrictEnv(nodeEnv: 'production' | 'staging'): Record<string, unknown> {
  return {
    NODE_ENV: nodeEnv,
    IDENTITY_PEPPER: randomBytes(32).toString('hex'),
    DRILL_HMAC_SECRET: randomBytes(32).toString('hex'),
    TELEMETRY_SERVICE_HMAC_SECRET: randomBytes(32).toString('hex'),
    JWT_PRIVATE_KEY: Buffer.from(rsa.privateKey, 'utf8').toString('base64'),
    JWT_PUBLIC_KEY: Buffer.from(rsa.publicKey, 'utf8').toString('base64'),
    SUPABASE_URL: 'https://project.supabase.co',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/kheleo?schema=public',
    CORS_ORIGINS: 'https://app.example.com',
    REDIS_URL: 'rediss://default:pass@localhost:6380/0',
  };
}

describe('validateEnvironment hardening', () => {
  it('enforces strict secret and URL rules for NODE_ENV=staging', () => {
    assert.doesNotThrow(() => validateEnvironment(validStrictEnv('staging')));
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'staging' }),
      /IDENTITY_PEPPER is required in staging/,
    );
    assert.throws(
      () => validateEnvironment({ ...validStrictEnv('staging'), IDENTITY_PEPPER: 'short' }),
      /random bytes/,
    );
    assert.throws(
      () =>
        validateEnvironment({
          ...validStrictEnv('staging'),
          SUPABASE_URL: 'http://project.supabase.co',
        }),
      /HTTPS/,
    );
    assert.throws(
      () =>
        validateEnvironment({
          ...validStrictEnv('staging'),
          CORS_ORIGINS: 'http://app.example.com',
        }),
      /exact HTTPS origins/,
    );
  });

  it('rejects unknown, empty, or non-string NODE_ENV values', () => {
    for (const badEnv of ['', '   ', 'prod', 'qa', 123]) {
      assert.throws(
        () => validateEnvironment({ NODE_ENV: badEnv }),
        /NODE_ENV must be one of/,
      );
    }
    assert.doesNotThrow(() => validateEnvironment({}));
    assert.doesNotThrow(() => validateEnvironment({ NODE_ENV: 'development' }));
    assert.doesNotThrow(() => validateEnvironment({ NODE_ENV: 'test' }));
  });

  it('rejects empty, whitespace, non-integer, and out-of-range numeric variables across all envs', () => {
    for (const name of ['PORT', 'REDIS_PORT', 'REDIS_DB', 'IDENTITY_SALT_VERSION']) {
      for (const value of ['', '   ']) {
        assert.throws(
          () => validateEnvironment({ NODE_ENV: 'test', [name]: value }),
          new RegExp(`${name} must not be empty`),
        );
        assert.throws(
          () => validateEnvironment({ ...validStrictEnv('production'), [name]: value }),
          new RegExp(`${name} must not be empty`),
        );
      }
      for (const value of ['abc', '1.5', '1e2', null, true]) {
        assert.throws(
          () => validateEnvironment({ NODE_ENV: 'test', [name]: value }),
          new RegExp(`${name} must be an integer`),
        );
      }
    }
    assert.throws(() => validateEnvironment({ NODE_ENV: 'test', PORT: '0' }), /valid range/);
    assert.throws(() => validateEnvironment({ NODE_ENV: 'test', REDIS_PORT: '70000' }), /valid range/);
    assert.throws(() => validateEnvironment({ NODE_ENV: 'test', REDIS_DB: '16' }), /valid range/);
    assert.throws(() => validateEnvironment({ NODE_ENV: 'test', REDIS_DB: '-1' }), /valid range/);
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', IDENTITY_SALT_VERSION: '0' }),
      /valid range/,
    );
    assert.doesNotThrow(() =>
      validateEnvironment({
        NODE_ENV: 'test',
        PORT: '3000',
        REDIS_PORT: 6379,
        REDIS_DB: '0',
        IDENTITY_SALT_VERSION: '1',
      }),
    );
  });

  it('validates URLs structurally in non-production environments and rejects whitespace-only values', () => {
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'development', DATABASE_URL: 'not-a-url' }),
      /DATABASE_URL must be a valid URL/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', DATABASE_URL: 'mysql://localhost/db' }),
      /DATABASE_URL must use PostgreSQL/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', DIRECT_URL: 'http://localhost:5432/db' }),
      /DIRECT_URL must use PostgreSQL/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'development', SUPABASE_URL: 'ftp://example.test' }),
      /SUPABASE_URL must use HTTP or HTTPS/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', CORS_ORIGINS: 'http://localhost:3000/' }),
      /exact HTTP or HTTPS origins/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', REDIS_URL: 'http://localhost:6379' }),
      /REDIS_URL must use Redis TCP/,
    );
    assert.throws(
      () => validateEnvironment({ NODE_ENV: 'test', SUPABASE_JWT_SECRET: '   ' }),
      /SUPABASE_JWT_SECRET must be a non-empty string/,
    );
    assert.doesNotThrow(() =>
      validateEnvironment({
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://synthetic:synthetic@127.0.0.1:1/kheleo',
        SUPABASE_URL: 'http://localhost:54321',
        CORS_ORIGINS: 'http://localhost:3000,https://app.example.com',
        REDIS_URL: '',
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: '1',
        SUPABASE_JWT_SECRET: '',
      }),
    );
  });

  it('requires missing required URLs and Redis TLS in strict environments', () => {
    for (const key of ['DATABASE_URL', 'SUPABASE_URL', 'CORS_ORIGINS'] as const) {
      const env = validStrictEnv('production');
      delete env[key];
      assert.throws(() => validateEnvironment(env), new RegExp(`${key} is required in production`));
    }
    assert.throws(
      () =>
        validateEnvironment({
          ...validStrictEnv('production'),
          REDIS_URL: 'redis://default:pass@localhost:6379/0',
        }),
      /must use TLS/,
    );
    assert.doesNotThrow(() =>
      validateEnvironment({
        ...validStrictEnv('production'),
        REDIS_URL: 'redis://default:pass@localhost:6379/0',
        REDIS_TLS: 'true',
      }),
    );
  });

  it('validates SUPABASE_JWT_SECRET length when configured in strict environments', () => {
    assert.throws(
      () =>
        validateEnvironment({
          ...validStrictEnv('production'),
          SUPABASE_JWT_SECRET: 'too-short-secret',
        }),
      /SUPABASE_JWT_SECRET must be at least 32 characters/,
    );
    assert.throws(
      () =>
        validateEnvironment({
          ...validStrictEnv('staging'),
          SUPABASE_JWT_SECRET: 'too-short-secret',
        }),
      /SUPABASE_JWT_SECRET must be at least 32 characters in staging/,
    );
    assert.doesNotThrow(() =>
      validateEnvironment({
        ...validStrictEnv('production'),
        SUPABASE_JWT_SECRET: randomBytes(32).toString('hex'),
      }),
    );
    assert.doesNotThrow(() =>
      validateEnvironment({
        ...validStrictEnv('production'),
        SUPABASE_JWT_SECRET: '',
      }),
    );
  });
});
