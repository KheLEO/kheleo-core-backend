import 'reflect-metadata';
import { afterEach, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { GovIdType, UserRole, VerificationStatus } from '@prisma/client';
import {
  createAuthFixture,
  createAuthPassportApp,
  TEST_SECRET,
  TEST_DOCUMENT,
  TEST_PASSWORD,
  TEST_PASSWORD_HASH,
} from './helpers/auth-passport.fixture';

const password = 'Synthetic review password 42!';
const salt = 'synthetic-salt';
const hash = `${salt}:${scryptSync(`${password}:${TEST_SECRET}`, salt, 64).toString('hex')}`;
const production = { config: { 'app.nodeEnv': 'production' } } as const;
afterEach(() => mock.restoreAll());

describe('Player password access without a technical provider account', () => {
  it('creates an unverified athlete with a hashed password and permits the next password login', async () => {
    const f = createAuthFixture(production);
    const created = await f.auth.register({
      name: 'Synthetic Player',
      email: 'new-player@example.test',
      phone: '+12025550192',
      password,
    });
    assert.equal(created.user.role, UserRole.ATHLETE);
    assert.equal(created.user.isVerified, false);
    assert.equal(created.user.isLegit, false);
    assert.notEqual(f.state.user.passwordHash, password);
    const signedIn = await f.auth.login({ email: 'new-player@example.test', password });
    assert.equal(signedIn.user.id, created.user.id);
  });
  it('accepts an existing password in production without contacting Supabase', async () => {
    const f = createAuthFixture(production);
    f.state.user.passwordHash = hash;
    const fetcher = mock.method(globalThis, 'fetch', async () => {
      throw new Error('External identity must not be needed');
    });
    const result = await f.auth.login({ email: f.state.user.email!, password });
    assert.equal(result.user.id, f.state.user.id);
    assert.equal(fetcher.mock.calls.length, 0);
  });
  it('rejects incorrect, missing and unbound legacy passwords without mutating credentials', async () => {
    const f = createAuthFixture(production);
    f.state.user.passwordHash = hash;
    await assert.rejects(f.auth.login({ email: f.state.user.email!, password: 'incorrect' }));
    await assert.rejects(f.auth.login({ email: f.state.user.email! }));
    assert.equal(f.state.user.passwordHash, hash);
    f.state.user.passwordHash = null;
    await assert.rejects(f.auth.login({ email: f.state.user.email!, password }));
    assert.equal(f.state.user.passwordHash, null);
  });
  it('does not use Aadhaar or matching contact as a production password-reset mechanism', async () => {
    const f = createAuthFixture(production);
    await assert.rejects(
      f.auth.register({
        email: f.state.user.email!,
        phone: f.state.user.phone!,
        password,
        governmentId: { idNumber: TEST_DOCUMENT, idType: 'AADHAAR' },
      }),
    );
    assert.equal(f.state.user.passwordHash, null);
    await assert.rejects(f.auth.register({ email: f.state.user.email!, password }));
    assert.equal(f.state.user.passwordHash, null);
  });
  for (const role of [UserRole.ORGANIZER, UserRole.SCOUT]) {
    it(`creates a pending ${role} account without granting verified access`, async () => {
      const f = createAuthFixture(production);
      const result = await f.auth.register({ email: 'new-staff@example.test', password, role });
      assert.equal(result.user.role, role);
      assert.equal(result.user.isVerified, false);
      assert.equal(result.user.isLegit, false);
      const signedIn = await f.auth.login({ email: 'new-staff@example.test', password });
      assert.equal(signedIn.user.isVerified, false);
      assert.equal(signedIn.user.role, role);
      if (role === UserRole.SCOUT) {
        const app = await createAuthPassportApp(f);
        try {
          const response = await app.inject({
            method: 'GET',
            url: '/api/v1/scouts/feed',
            headers: { authorization: `Bearer ${signedIn.accessToken}` },
          });
          assert.equal(response.statusCode, 403);
          assert.match(response.body, /verification is pending/);
        } finally {
          await app.close();
        }
      }
    });
  }
  it('rejects public administrator provisioning and preserves disabled account protection', async () => {
    const f = createAuthFixture(production);
    await assert.rejects(
      f.auth.register({ email: 'new@example.test', password, role: UserRole.SUPER_ADMIN }),
    );
    f.state.user.passwordHash = hash;
    f.state.user.isActive = false;
    await assert.rejects(f.auth.login({ email: f.state.user.email!, password }));
  });
});

function withNodeEnv(env: string | undefined, run: () => Promise<void>): Promise<void> {
  const previous = process.env.NODE_ENV;
  if (env === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = env;
  return run().finally(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
}

function stagingConfig(nodeEnv = 'staging'): { config: Readonly<Record<string, string>> } {
  return {
    config: {
      'app.nodeEnv': nodeEnv,
      'auth.supabaseUrl': 'https://identity.example.test',
      'auth.supabasePublishableKey': 'synthetic-key',
    },
  };
}

function mockContactResponse(body: Readonly<Record<string, unknown>>) {
  return mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  );
}

describe('Non-production password and legacy recovery hardening (#7)', () => {
  for (const env of ['staging', 'development', undefined] as const) {
    it(`rejects missing password in register() and login() when NODE_ENV=${env ?? 'unset'}`, async () => {
      await withNodeEnv(env, async () => {
        const f = createAuthFixture(stagingConfig(env ?? 'development'));
        await assert.rejects(
          f.auth.register({
            email: 'missing-pw@example.test',
            phone: '+919111111111',
          }),
          BadRequestException,
        );
        assert.equal(f.state.user.email, 'athlete@fixture.test');

        f.state.user.passwordHash = TEST_PASSWORD_HASH;
        await assert.rejects(
          f.auth.login({ email: f.state.user.email! }),
          UnauthorizedException,
        );
        await assert.rejects(
          f.auth.login({ email: f.state.user.email!, password: 'TestPassword123!' }),
          UnauthorizedException,
        );
        assert.equal(f.state.createdTokens.length, 0);

        f.state.user.passwordHash = null;
        await assert.rejects(
          f.auth.login({ email: f.state.user.email! }),
          UnauthorizedException,
        );
        assert.equal(f.state.user.passwordHash, null);
        assert.equal(f.state.createdTokens.length, 0);
      });
    });
  }

  it('rejects passwordless login on passwordHash === null in staging without verified contact proof', async () => {
    await withNodeEnv('staging', async () => {
      const f = createAuthFixture(stagingConfig());
      assert.equal(f.state.user.passwordHash, null);
      await assert.rejects(
        f.auth.login({ email: f.state.user.email!, password }),
        UnauthorizedException,
      );
      assert.equal(f.state.user.passwordHash, null);
      assert.equal(f.state.createdTokens.length, 0);
    });
  });

  it('does not bind passwordHash on login() when verified contact proof succeeds but Aadhaar does not match', async () => {
    await withNodeEnv('staging', async () => {
      const f = createAuthFixture(stagingConfig());
      mockContactResponse({
        id: f.state.user.id,
        email: f.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      await assert.rejects(
        f.auth.login({
          email: f.state.user.email!,
          password,
          identityAccessToken: 'verified-proof',
          governmentId: { idType: GovIdType.AADHAAR, idNumber: '999988887777' },
        }),
        UnauthorizedException,
      );
      assert.equal(f.state.user.passwordHash, null);
      assert.equal(f.state.createdTokens.length, 0);
    });
  });

  it('blocks login() recovery on a recovery-blocked legacy account even with verified contact proof', async () => {
    await withNodeEnv('staging', async () => {
      const f = createAuthFixture(stagingConfig());
      f.state.user.isRecoveryBlocked = true;
      mockContactResponse({
        id: f.state.user.id,
        email: f.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      await assert.rejects(
        f.auth.login({
          email: f.state.user.email!,
          password,
          identityAccessToken: 'verified-proof',
        }),
        ForbiddenException,
      );
      assert.equal(f.state.user.passwordHash, null);
      assert.equal(f.state.createdTokens.length, 0);
    });
  });

  it('does not leak deactivated account state on login() when password is omitted', async () => {
    await withNodeEnv('staging', async () => {
      const f = createAuthFixture(stagingConfig());
      f.state.user.passwordHash = TEST_PASSWORD_HASH;
      f.state.user.isActive = false;
      await assert.rejects(
        f.auth.login({ email: f.state.user.email! }),
        UnauthorizedException,
      );
      await assert.rejects(
        f.auth.login({ email: f.state.user.email!, password: TEST_PASSWORD }),
        ForbiddenException,
      );
    });
  });

  it('blocks register() legacy email/phone claiming without proof and enforces assertAccountAccess', async () => {
    await withNodeEnv('staging', async () => {
      const f = createAuthFixture(stagingConfig());
      f.state.user.identityRecord = null;

      await assert.rejects(
        f.auth.register({ email: f.state.user.email!, password }),
        ConflictException,
      );
      assert.equal(f.state.user.passwordHash, null);
      assert.equal(f.state.createdTokens.length, 0);

      for (const state of [
        'deactivated',
        'recovery-blocked',
        VerificationStatus.REVOKED,
        VerificationStatus.FLAGGED_DUPLICATE,
      ] as const) {
        const blocked = createAuthFixture(stagingConfig());
        if (state === 'deactivated') blocked.state.user.isActive = false;
        else if (state === 'recovery-blocked') blocked.state.user.isRecoveryBlocked = true;
        else blocked.state.user.identityRecord!.status = state;

        await assert.rejects(
          blocked.auth.register({ email: blocked.state.user.email!, password }),
          ForbiddenException,
        );
        assert.equal(blocked.state.user.passwordHash, null);
        assert.equal(blocked.state.createdTokens.length, 0);
      }
    });
  });

  it('allows register() legacy recovery in staging only with active account and matching verified contact proof', async () => {
    await withNodeEnv('staging', async () => {
      const deactivated = createAuthFixture(stagingConfig());
      deactivated.state.user.identityRecord = null;
      deactivated.state.user.isActive = false;
      mockContactResponse({
        id: deactivated.state.user.id,
        email: deactivated.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      await assert.rejects(
        deactivated.auth.register({
          email: deactivated.state.user.email!,
          password,
          identityAccessToken: 'verified-proof',
        }),
        ForbiddenException,
      );
      assert.equal(deactivated.state.user.passwordHash, null);
      assert.equal(deactivated.state.user.isActive, false);

      mock.restoreAll();
      const active = createAuthFixture(stagingConfig());
      active.state.user.identityRecord = null;
      active.state.user.phone = null;
      active.state.user.name = 'Legacy Athlete';
      mockContactResponse({
        id: active.state.user.id,
        email: active.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      const recovered = await active.auth.register({
        email: active.state.user.email!,
        password,
        identityAccessToken: 'verified-proof',
      });
      assert.equal(recovered.user.id, active.state.user.id);
      assert.equal(active.state.user.name, 'Legacy Athlete');
      assert.equal(active.state.user.phone, null);
      assert.ok(active.state.user.passwordHash !== null);
    });
  });

  it('protects Gov-ID re-attachment in staging against deactivated, passwordless, and mismatched-proof attempts', async () => {
    await withNodeEnv('staging', async () => {
      const govId = { idNumber: TEST_DOCUMENT, idType: GovIdType.AADHAAR };
      let identityUpdates = 0;

      const deactivated = createAuthFixture(stagingConfig());
      deactivated.state.user.isActive = false;
      deactivated.state.user.passwordHash = TEST_PASSWORD_HASH;
      mock.method(deactivated.database.identityVerification, 'update', async () => {
        identityUpdates += 1;
        return deactivated.state.user.identityRecord;
      });
      mockContactResponse({
        id: deactivated.state.user.id,
        email: deactivated.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      await assert.rejects(
        deactivated.auth.register({
          email: deactivated.state.user.email!,
          password: TEST_PASSWORD,
          identityAccessToken: 'verified-proof',
          governmentId: govId,
        }),
        ForbiddenException,
      );
      assert.equal(deactivated.state.user.isActive, false);
      assert.equal(identityUpdates, 0);

      mock.restoreAll();
      const hashed = createAuthFixture(stagingConfig());
      hashed.state.user.passwordHash = TEST_PASSWORD_HASH;
      mock.method(hashed.database.identityVerification, 'update', async () => {
        identityUpdates += 1;
        return hashed.state.user.identityRecord;
      });
      await assert.rejects(
        hashed.auth.register({
          email: hashed.state.user.email!,
          password: 'WrongPassword123!',
          governmentId: govId,
        }),
        UnauthorizedException,
      );
      assert.equal(identityUpdates, 0);

      mockContactResponse({
        id: hashed.state.user.id,
        phone: '919999999999',
        phone_confirmed_at: '2026-12-17T00:00:00Z',
      });
      await assert.rejects(
        hashed.auth.register({
          email: hashed.state.user.email!,
          phone: '+919999999999',
          password: 'WrongPassword123!',
          identityAccessToken: 'wrong-contact-proof',
          governmentId: govId,
        }),
        UnauthorizedException,
      );
      assert.equal(identityUpdates, 0);

      mock.restoreAll();
      const unbound = createAuthFixture(stagingConfig());
      mock.method(unbound.database.identityVerification, 'update', async () => {
        identityUpdates += 1;
        return unbound.state.user.identityRecord;
      });
      await assert.rejects(
        unbound.auth.register({
          email: unbound.state.user.email!,
          password,
          governmentId: govId,
        }),
        UnauthorizedException,
      );
      assert.equal(unbound.state.user.passwordHash, null);
      assert.equal(identityUpdates, 0);

      mockContactResponse({
        id: unbound.state.user.id,
        email: unbound.state.user.email,
        email_confirmed_at: '2026-12-17T00:00:00Z',
      });
      const attached = await unbound.auth.register({
        email: unbound.state.user.email!,
        password,
        identityAccessToken: 'verified-proof',
        governmentId: govId,
      });
      assert.equal(attached.user.id, unbound.state.user.id);
      assert.ok(unbound.state.user.passwordHash !== null);
      assert.equal(identityUpdates, 1);
    });
  });
});
