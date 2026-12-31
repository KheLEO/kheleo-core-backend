import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CACHE_KEYS } from '../src/infrastructure/cache/cache-helper';
import { RedisService } from '../src/infrastructure/cache/redis.service';
import { BracketsService } from '../src/modules/brackets/brackets.service';
import { UpdateBracketDto } from '../src/modules/brackets/dto/update-bracket.dto';
import { TEST_USER_ID } from './helpers/auth-passport.fixture';
import { BRACKET_ID, createCompetitionFixture, TOURNAMENT_ID } from './helpers/competition.fixture';

type Fixture = ReturnType<typeof createCompetitionFixture>;

const owner = { sub: TEST_USER_ID, role: 'ORGANIZER' };
const draft = { name: 'Gold', tierName: 'GOLD', minGti: 30, maxGti: 60 };

/** The tournament allows GTI 20-80 and 8 teams. The bracket allows GTI 40-65 and 8 teams. */
function createFixture(): Fixture {
  const fixture = createCompetitionFixture();
  Object.assign(fixture.state.tournaments.get(TOURNAMENT_ID)!, {
    minGti: new Prisma.Decimal(20),
    maxGti: new Prisma.Decimal(80),
    maxTeams: 8,
  });
  fixture.state.brackets.get(BRACKET_ID)!.maxTeams = 8;
  return fixture;
}

const update = (fixture: Fixture, dto: UpdateBracketDto) =>
  fixture.services.brackets.updateBracket(TOURNAMENT_ID, BRACKET_ID, dto, owner);

const confirm = (fixture: Fixture, metadata: Prisma.JsonObject) =>
  fixture.prisma.registration.create({
    data: { bracketId: BRACKET_ID, userId: randomUUID(), metadata },
  });

describe('Bracket limits against the parent tournament', () => {
  it('rejects a new bracket that is wider or larger than the tournament', async () => {
    const fixture = createFixture();
    for (const change of [{ minGti: 19 }, { maxGti: 81 }, { maxTeams: 9 }])
      await assert.rejects(
        fixture.services.brackets.createBracket(TOURNAMENT_ID, { ...draft, ...change }, owner),
        BadRequestException,
      );
    assert.equal(fixture.state.brackets.size, 1);
  });

  it('caps the default maxTeams at the tournament size', async () => {
    const fixture = createFixture();
    const created = await fixture.services.brackets.createBracket(TOURNAMENT_ID, draft, owner);
    assert.equal(created.maxTeams, 8);
  });

  it('rejects an update that leaves the tournament limits', async () => {
    const fixture = createFixture();
    for (const change of [{ minGti: 19 }, { maxGti: 81 }, { maxTeams: 9 }])
      await assert.rejects(update(fixture, change), BadRequestException);
  });

  it('still renames an older bracket that is already outside the limits', async () => {
    const fixture = createFixture();
    fixture.state.brackets.get(BRACKET_ID)!.maxTeams = 32;
    assert.equal((await update(fixture, { name: 'Renamed' })).name, 'Renamed');
  });

  it('loads the tournament once per update', async () => {
    const fixture = createFixture();
    await update(fixture, { name: 'Renamed' });
    assert.equal(fixture.state.reads.filter((read) => read.model === 'tournament').length, 1);
  });
});

describe('Bracket limits against confirmed registrations', () => {
  it('rejects maxTeams below the confirmed count and allows an exact fit', async () => {
    const fixture = createFixture();
    for (let index = 0; index < 3; index++)
      await confirm(fixture, { verifiedGtiAtRegistration: 50 });

    await assert.rejects(update(fixture, { maxTeams: 2 }), ConflictException);
    assert.equal((await update(fixture, { maxTeams: 3 })).maxTeams, 3);
  });

  it('rejects GTI bounds that exclude a confirmed solo, team or free-agent entry', async () => {
    for (const metadata of [
      { verifiedGtiAtRegistration: 45 },
      { verifiedGtiAtRegistration: 60, teamGti: 45 },
      { averageGti: 45 },
    ]) {
      const fixture = createFixture();
      await confirm(fixture, metadata);
      await assert.rejects(update(fixture, { minGti: 46 }), ConflictException);
      await assert.rejects(update(fixture, { maxGti: 44 }), ConflictException);
      assert.equal(Number((await update(fixture, { minGti: 45 })).minGti), 45);
    }
  });

  it('ignores cancelled registrations', async () => {
    const fixture = createFixture();
    const row = await confirm(fixture, { verifiedGtiAtRegistration: 45 });
    fixture.state.registrations.get(row.id)!.status = 'CANCELLED';
    assert.equal(Number((await update(fixture, { minGti: 50 })).minGti), 50);
  });
});

describe('Bracket cache versions', () => {
  it('bumps tournament and organizer versions on create, update and delete', async () => {
    const fixture = createFixture();
    const bumped: string[] = [];
    const redis = {
      isCacheEnabled: true,
      get: async () => null,
      set: async () => undefined,
      del: async () => undefined,
      incr: async (key: string) => bumped.push(key),
    } as unknown as RedisService;
    const service = new BracketsService(fixture.prisma, redis);
    const expected = [
      CACHE_KEYS.tournamentsVersion(),
      CACHE_KEYS.organizerVersion(TEST_USER_ID),
      CACHE_KEYS.organizerVersion('GLOBAL'),
    ];

    const created = await service.createBracket(TOURNAMENT_ID, draft, owner);
    assert.deepEqual(bumped.splice(0), expected);
    await service.updateBracket(TOURNAMENT_ID, created.id, { name: 'Renamed' }, owner);
    assert.deepEqual(bumped.splice(0), expected);
    await service.deleteBracket(TOURNAMENT_ID, created.id, owner);
    assert.deepEqual(bumped.splice(0), expected);
  });

  it('does not bump versions when the change is rejected', async () => {
    const fixture = createFixture();
    const bumped: string[] = [];
    const redis = {
      isCacheEnabled: true,
      get: async () => null,
      set: async () => undefined,
      del: async () => undefined,
      incr: async (key: string) => bumped.push(key),
    } as unknown as RedisService;
    const service = new BracketsService(fixture.prisma, redis);
    await assert.rejects(
      service.updateBracket(TOURNAMENT_ID, BRACKET_ID, { maxTeams: 9 }, owner),
      BadRequestException,
    );
    assert.deepEqual(bumped, []);
  });
});
