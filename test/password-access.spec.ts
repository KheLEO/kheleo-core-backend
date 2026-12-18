import 'reflect-metadata';
import { afterEach, describe, it, mock } from 'node:test';
import * as assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { UserRole } from '@prisma/client';
import {
  createAuthFixture,
  createAuthPassportApp,
  TEST_SECRET,
  TEST_DOCUMENT,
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
