import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GovIdType, Prisma, SportType, UserRole, VerificationStatus } from '@prisma/client';
import { PrismaService } from '../src/infrastructure/database/prisma.service';
import { UsersService } from '../src/modules/users/users.service';
import { IdentityService } from '../src/modules/identity/identity.service';
import { PassportService } from '../src/modules/passport/passport.service';

describe('Lean Prisma selects and P2002 race handling (#10)', () => {
  it('uses minimal select in UsersService.update and maps P2002 races to ConflictException', async () => {
    const now = new Date();
    const baseUser = {
      id: 'user-1',
      name: 'Athlete One',
      phone: '+919000000001',
      email: 'one@example.com',
      role: UserRole.ATHLETE,
      isActive: true,
      createdAt: now,
      updatedAt: now,
      identityRecord: null,
    };
    const seenSelects: Array<unknown> = [];
    let updateError: unknown = null;

    const prisma = {
      user: {
        findUnique: async (args: { where: { id?: string; phone?: string; email?: string }; select?: unknown }) => {
          if (args.where.id) return baseUser;
          seenSelects.push(args.select);
          return null;
        },
        update: async () => {
          if (updateError) throw updateError;
          return baseUser;
        },
      },
    } as unknown as PrismaService;

    const users = new UsersService(prisma);
    await users.update(baseUser.id, { phone: '+919000000002', email: 'two@example.com' });
    assert.deepEqual(seenSelects, [{ id: true }, { id: true }]);

    updateError = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.3',
      meta: { target: ['phone'] },
    });
    await assert.rejects(
      users.update(baseUser.id, { phone: '+919000000002' }),
      (error: unknown) =>
        error instanceof ConflictException && /Phone number/.test(error.message),
    );

    updateError = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.3',
      meta: { target: ['email'] },
    });
    await assert.rejects(
      users.update(baseUser.id, { email: 'two@example.com' }),
      (error: unknown) => error instanceof ConflictException && /Email/.test(error.message),
    );

    updateError = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.3',
    });
    await assert.rejects(users.update(baseUser.id, { name: 'Other' }), ConflictException);

    const boom = new Error('db offline');
    updateError = boom;
    await assert.rejects(users.update(baseUser.id, { name: 'Other' }), (error) => error === boom);
  });

  it('uses minimal select in UsersService.deactivate transaction lookup', async () => {
    const now = new Date();
    const baseUser = {
      id: 'user-2',
      name: 'Athlete Two',
      phone: null,
      email: 'two@example.com',
      role: UserRole.ATHLETE,
      isActive: true,
      createdAt: now,
      updatedAt: now,
      identityRecord: null,
    };
    let capturedSelect: unknown;
    const tx = {
      user: {
        findUnique: async (args: { select?: unknown }) => {
          capturedSelect = args.select;
          return { role: baseUser.role, isActive: baseUser.isActive };
        },
        update: async () => ({ ...baseUser, isActive: false }),
        count: async () => 1,
      },
      refreshToken: { updateMany: async () => ({ count: 0 }) },
    };
    const prisma = {
      user: { findUnique: async () => baseUser },
      $transaction: async <T>(fn: (transaction: typeof tx) => Promise<T>): Promise<T> => fn(tx),
      outboxEvent: { findMany: async () => [] },
    } as unknown as PrismaService;

    const users = new UsersService(prisma);
    await users.deactivate(baseUser.id);
    assert.deepEqual(capturedSelect, { role: true, isActive: true });
  });

  it('uses minimal select in IdentityService.verifyAndBindGovernmentId without passwordHash', async () => {
    let capturedSelect: unknown;
    const config = {
      get: (key: string, fallback?: unknown): unknown => {
        if (key === 'auth.identityPepper') return 'test-pepper';
        if (key === 'auth.identitySaltVersion') return 1;
        if (key === 'app.nodeEnv') return 'test';
        return fallback;
      },
    } as unknown as ConfigService;
    const prisma = {
      user: {
        findUnique: async (args: { select?: unknown }) => {
          capturedSelect = args.select;
          return {
            id: 'user-3',
            role: UserRole.ATHLETE,
            isActive: true,
            phone: null,
            email: 'three@example.com',
          };
        },
      },
      identityVerification: {
        findFirst: async () => null,
        findUnique: async () => null,
        create: async (args: { data: Record<string, unknown> }) => ({
          id: 'id-3',
          ...args.data,
          reLinkedCount: 0,
          historicalUserIds: [],
          status: VerificationStatus.VERIFIED,
        }),
      },
    } as unknown as PrismaService;

    const identity = new IdentityService(prisma, config);
    await identity.verifyAndBindGovernmentId('user-3', '123456789012', GovIdType.AADHAAR);
    assert.deepEqual(capturedSelect, {
      id: true,
      role: true,
      isActive: true,
      phone: true,
      email: true,
    });
  });

  it('uses minimal select in PassportService.addOrUpdateSportRecord', async () => {
    let capturedSelect: unknown;
    const tx = {
      sportPassportRecord: {
        upsert: async (args: { create: Record<string, unknown> }) => ({
          id: 'rec-1',
          totalMatches: 0,
          winCount: 0,
          winStreak: 0,
          updatedAt: new Date(),
          ...args.create,
        }),
      },
      athleteProfile: { update: async () => ({}) },
    };
    const prisma = {
      athleteProfile: {
        findUnique: async (args: { select?: unknown }) => {
          capturedSelect = args.select;
          return { id: 'profile-1', primarySport: SportType.CRICKET, secondarySports: [] };
        },
      },
      $transaction: async <T>(fn: (transaction: typeof tx) => Promise<T>): Promise<T> => fn(tx),
    } as unknown as PrismaService;

    const passports = new PassportService(prisma);
    await passports.addOrUpdateSportRecord('user-1', {
      sport: SportType.CRICKET,
      primaryRole: 'BATSMAN',
    });
    assert.deepEqual(capturedSelect, {
      id: true,
      primarySport: true,
      secondarySports: true,
    });
  });
});
