import 'reflect-metadata';
import { afterEach, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { ConfigService } from '@nestjs/config';
import {
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Prisma, UserRole, VerificationStatus } from '@prisma/client';
import { verifyGithubProof } from '../src/modules/auth/github-proof';
import { GithubLoginDto } from '../src/modules/auth/dto/github-login.dto';
import { AuthService } from '../src/modules/auth/auth.service';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { IdentityService } from '../src/modules/identity/identity.service';

const subject = '10000000-0000-4000-8000-000000000001';
const email = 'athlete@example.test';
const config = new ConfigService({
  auth: {
    identityPepper: 'synthetic-test-pepper-for-github-auth',
    supabaseUrl: 'https://identity.example.test',
    supabasePublishableKey: 'public-test-key',
  },
});
const proofBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: subject,
  email,
  email_confirmed_at: '2026-12-17T00:00:00Z',
  app_metadata: { providers: ['github'] },
  identities: [{ provider: 'github' }],
  user_metadata: { full_name: 'Sample Athlete', role: 'SUPER_ADMIN' },
  ...overrides,
});
const responseFor = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });
type OAuthUser = Prisma.UserGetPayload<{
  include: {
    athleteProfile: { select: { id: true } };
    identityRecord: { select: { status: true } };
  };
}>;
function sampleUser(overrides: Partial<OAuthUser> = {}): OAuthUser {
  return {
    id: subject,
    email,
    name: 'Sample Athlete',
    phone: null,
    passwordHash: 'existing-password-hash',
    role: UserRole.ATHLETE,
    isActive: true,
    isRecoveryBlocked: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    athleteProfile: null,
    identityRecord: null,
    ...overrides,
  };
}
function fixture(existing?: OAuthUser) {
  const users = new Map<string, OAuthUser>(existing ? [[existing.id, existing]] : []);
  const created: OAuthUser[] = [];
  const refreshes: unknown[] = [];
  const database = {
    user: {
      findUnique: async ({
        where,
      }: {
        where: { id?: string; email?: string };
      }): Promise<OAuthUser | null> =>
        where.id
          ? (users.get(where.id) ?? null)
          : ([...users.values()].find((user) => user.email === where.email) ?? null),
      create: async ({
        data,
      }: {
        data: Pick<OAuthUser, 'id' | 'email' | 'name' | 'role' | 'isActive' | 'passwordHash'>;
      }): Promise<OAuthUser> => {
        if (users.has(data.id))
          throw new Prisma.PrismaClientKnownRequestError('duplicate', {
            code: 'P2002',
            clientVersion: 'test',
          });
        const user = sampleUser(data);
        users.set(user.id, user);
        created.push(user);
        return user;
      },
    },
    refreshToken: {
      create: async (input: unknown): Promise<unknown> => {
        refreshes.push(input);
        return input;
      },
    },
  };
  const service = new AuthService(
    database as unknown as PrismaService,
    {} as IdentityService,
    config,
  );
  return { service, users, created, refreshes };
}
afterEach(() => mock.restoreAll());

describe('GitHub proof verification and account boundaries', () => {
  it('verifies tokens with the configured Supabase server instead of trusting client identity claims', async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetcher: typeof fetch = async (url, init) => {
      requests.push({
        url: String(url),
        authorization: new Headers(init?.headers).get('Authorization'),
      });
      return responseFor(proofBody());
    };
    assert.deepEqual(await verifyGithubProof(config, 'proof-token', fetcher), {
      subject,
      email,
      name: 'Sample Athlete',
    });
    assert.deepEqual(requests, [
      { url: 'https://identity.example.test/auth/v1/user', authorization: 'Bearer proof-token' },
    ]);
  });
  for (const [name, overrides] of [
    ['unconfirmed email', { email_confirmed_at: null }],
    ['non-GitHub provider', { app_metadata: { providers: ['email'] } }],
    ['forged metadata without a GitHub identity', { identities: [] }],
    ['malformed subject', { id: 'not-a-uuid' }],
    ['missing email', { email: null }],
  ] as const) {
    it(`rejects ${name}`, async () => {
      await assert.rejects(
        verifyGithubProof(config, 'proof', async () => responseFor(proofBody(overrides))),
        UnauthorizedException,
      );
    });
  }
  it('distinguishes invalid credentials from unavailable providers', async () => {
    await assert.rejects(
      verifyGithubProof(config, 'proof', async () => responseFor({}, 401)),
      UnauthorizedException,
    );
    for (const status of [429, 500])
      await assert.rejects(
        verifyGithubProof(config, 'proof', async () => responseFor({}, status)),
        ServiceUnavailableException,
      );
    await assert.rejects(
      verifyGithubProof(config, 'proof', async () => {
        throw new Error('private network detail');
      }),
      ServiceUnavailableException,
    );
  });
  it('creates only an unverified athlete, with an unguessable credential hash, and reuses the same subject', async () => {
    mock.method(globalThis, 'fetch', async () => responseFor(proofBody()));
    const f = fixture();
    const auth = await f.service.githubLogin('proof');
    const again = await f.service.githubLogin('proof');
    assert.equal(f.created.length, 1);
    assert.equal(auth.user.id, subject);
    assert.equal(again.user.id, subject);
    assert.equal(auth.user.role, UserRole.ATHLETE);
    assert.equal(auth.user.isVerified, false);
    assert.equal(auth.user.isLegit, false);
    assert.ok(f.created[0]?.passwordHash);
    assert.equal(f.refreshes.length, 2);
  });
  it('handles simultaneous first sign-ins without duplicating the user', async () => {
    mock.method(globalThis, 'fetch', async () => responseFor(proofBody()));
    const f = fixture();
    const responses = await Promise.all([
      f.service.githubLogin('proof'),
      f.service.githubLogin('proof'),
    ]);
    assert.equal(f.created.length, 1);
    assert.ok(responses.every((result) => result.user.id === subject));
  });
  it('does not merge an email collision into an existing different passport', async () => {
    mock.method(globalThis, 'fetch', async () => responseFor(proofBody()));
    const f = fixture(sampleUser({ id: '20000000-0000-4000-8000-000000000002' }));
    await assert.rejects(f.service.githubLogin('proof'), ConflictException);
    assert.equal(f.created.length, 0);
    assert.equal(f.refreshes.length, 0);
  });
  for (const [name, changes] of [
    ['deactivated account', { isActive: false }],
    ['blocked recovery', { isRecoveryBlocked: true }],
    ['revoked identity', { identityRecord: { status: VerificationStatus.REVOKED } }],
    ['privileged role', { role: UserRole.SUPER_ADMIN }],
    ['changed email', { email: 'different@example.test' }],
  ] satisfies ReadonlyArray<readonly [string, Partial<OAuthUser>]>) {
    it(`preserves protection for ${name}`, async () => {
      mock.method(globalThis, 'fetch', async () => responseFor(proofBody()));
      const f = fixture(sampleUser(changes));
      await assert.rejects(f.service.githubLogin('proof'), ForbiddenException);
      assert.equal(f.refreshes.length, 0);
    });
  }
  it('rejects caller-controlled roles or email fields at the API DTO boundary', async () => {
    const pipe = new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    await assert.rejects(
      pipe.transform(
        { identityAccessToken: 'proof', role: 'SUPER_ADMIN', email: 'victim@example.test' },
        { type: 'body', metatype: GithubLoginDto },
      ),
    );
  });
});
