import 'reflect-metadata';
import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { AuthController } from '../src/modules/auth/auth.controller';
import { AuthService } from '../src/modules/auth/auth.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { RATE_LIMIT_KEY, RateLimitGuard, RateLimitRule } from '../src/common/guards/rate-limit.guard';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { UpdateUserDto } from '../src/modules/users/dto/update-user.dto';
import { UsersService } from '../src/modules/users/users.service';
import { createAuthFixture, TEST_PASSWORD_HASH } from './helpers/auth-passport.fixture';

const rsa = generateKeyPairSync('rsa', {
  modulusLength: 3072,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function withEnv<T>(
  patch: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(patch)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

describe('Auth hardening (#8)', () => {
  it('protects verify-government-id with JwtAuthGuard, RateLimitGuard, and alwaysEnforce rule', () => {
    const handler = AuthController.prototype.verifyGovernmentId;
    const guards = Reflect.getMetadata(GUARDS_METADATA, handler) as ReadonlyArray<unknown>;
    assert.deepEqual(guards, [JwtAuthGuard, RateLimitGuard]);

    const rule = Reflect.getMetadata(RATE_LIMIT_KEY, handler) as RateLimitRule | undefined;
    assert.deepEqual(rule, {
      keyPrefix: 'auth:verify-gov-id',
      limit: 10,
      windowSeconds: 60,
      alwaysEnforce: true,
    });
  });

  it('fails closed in production when IDENTITY_PEPPER is missing or whitespace', async () => {
    const f = createAuthFixture();
    await withEnv({ NODE_ENV: 'production', IDENTITY_PEPPER: undefined }, async () => {
      for (const pepper of ['', '   ']) {
        const config = {
          get: (key: string, fallback?: unknown): unknown => {
            if (key === 'app.nodeEnv') return 'production';
            if (key === 'auth.identityPepper') return pepper;
            if (key === 'auth.jwtPrivateKey') return rsa.privateKey;
            if (key === 'auth.jwtPublicKey') return rsa.publicKey;
            return f.config.get(key, fallback);
          },
        } as unknown as ConfigService;
        const auth = new AuthService(f.database, f.identity, config);

        await assert.rejects(
          auth.register({ email: 'prod-pepper@example.test', password: 'Password123!' }),
          /IDENTITY_PEPPER must be configured in production/,
        );

        f.state.user.passwordHash = TEST_PASSWORD_HASH;
        await assert.rejects(
          auth.login({ email: f.state.user.email!, password: 'Password123!' }),
          /IDENTITY_PEPPER must be configured in production/,
        );
      }
    });

    await withEnv({ NODE_ENV: 'test', IDENTITY_PEPPER: undefined }, async () => {
      const devFixture = createAuthFixture({
        config: { 'app.nodeEnv': 'test', 'auth.identityPepper': '' },
      });
      const registered = await devFixture.auth.register({
        email: 'dev-pepper@example.test',
        password: 'Password123!',
      });
      assert.equal(registered.user.email, 'dev-pepper@example.test');
    });
  });

  it('normalizes email case and whitespace in register(), login(), UpdateUserDto, and UsersService.update()', async () => {
    const f = createAuthFixture();
    const password = 'Password123!';

    await assert.rejects(
      f.auth.register({ email: '   ', password }),
      ConflictException,
    );

    const registered = await f.auth.register({
      email: '  NewAthlete@Example.COM  ',
      password,
    });
    assert.equal(registered.user.email, 'newathlete@example.com');

    await assert.rejects(
      f.auth.register({ email: 'NEWATHLETE@example.com', password }),
      /already exists/,
    );

    const loggedInByEmail = await f.auth.login({
      email: '  NEWATHLETE@EXAMPLE.COM  ',
      password,
    });
    assert.equal(loggedInByEmail.user.email, 'newathlete@example.com');

    const loggedInByIdentifier = await f.auth.login({
      identifier: '  NewAthlete@EXAMPLE.com  ',
      password,
    });
    assert.equal(loggedInByIdentifier.user.email, 'newathlete@example.com');

    const dto = plainToInstance(UpdateUserDto, { email: '  Updated@Example.COM  ' });
    assert.equal(dto.email, 'updated@example.com');

    const now = new Date();
    const targetUser = {
      id: 'user-target',
      name: 'Target',
      phone: null,
      email: 'target@example.com',
      role: UserRole.ATHLETE,
      isActive: true,
      createdAt: now,
      updatedAt: now,
      identityRecord: null,
    };
    const seenEmailLookups: string[] = [];
    const seenUpdates: Array<string | undefined> = [];
    const prisma = {
      user: {
        findUnique: async ({ where }: { where: { id?: string; email?: string } }) => {
          if (where.id === targetUser.id) return targetUser;
          if (where.email !== undefined) {
            seenEmailLookups.push(where.email);
            if (where.email === 'taken@example.com') {
              return { ...targetUser, id: 'user-other', email: 'taken@example.com' };
            }
          }
          return null;
        },
        update: async ({ data }: { data: { email?: string } }) => {
          seenUpdates.push(data.email);
          return { ...targetUser, email: data.email ?? targetUser.email };
        },
      },
    } as unknown as PrismaService;
    const users = new UsersService(prisma);

    const updated = await users.update(targetUser.id, { email: '  Athlete.Updated@Example.COM ' });
    assert.equal(updated.email, 'athlete.updated@example.com');
    assert.deepEqual(seenEmailLookups, ['athlete.updated@example.com']);
    assert.deepEqual(seenUpdates, ['athlete.updated@example.com']);

    await assert.rejects(
      users.update(targetUser.id, { email: '  TAKEN@EXAMPLE.COM ' }),
      ConflictException,
    );
    assert.deepEqual(seenEmailLookups, ['athlete.updated@example.com', 'taken@example.com']);
  });
});
