import { recordSandbaggingRejection } from '../tournaments/sandbagging-audit';
import { competitionConfig } from '../tournaments/competition-config';
import {
  Injectable,
  ConflictException,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { RedisService } from '../../infrastructure/cache/redis.service';
import { bumpVersion, CACHE_KEYS } from '../../infrastructure/cache/cache-helper';
import { RegisterBracketDto } from './dto/register-bracket.dto';
import { CreateBracketDto } from './dto/create-bracket.dto';
import { UpdateBracketDto } from './dto/update-bracket.dto';
import { BracketRegistrationResponseDto } from './dto/bracket-registration-response.dto';
import { Bracket, Prisma, Registration, RegistrationStatus } from '@prisma/client';
import { runSerializableTransaction } from '../../common/database/serializable-transaction';
import { CursorPaginationQueryDto } from '../../common/dto/cursor-pagination-query.dto';
import { PaginatedResponseDto } from '../../common/dto/paginated-response.dto';
import { AuthenticatedJwtUser } from '../../common/guards/jwt-auth.guard';
import { loadAthleteScorePolicies } from '../gti/biomechanical-policy';
import {
  assertBracketFitsTournament,
  assertBracketInvariants,
  assertTournamentOwner,
} from '../tournaments/tournament-policy';
import {
  assertCompleteVerifiedProfile,
  assertScoreFitsBracket,
  ParticipationBracket,
  ParticipationProfile,
  participationProfileSelect,
  readParticipationSnapshot,
} from '../tournaments/participation-policy';

type RosterAthlete = Pick<ParticipationProfile, 'id' | 'userId'>;

const ownedTournamentSelect = {
  organizerId: true,
  teamSize: true,
  prizePool: true,
  minGti: true,
  maxGti: true,
  maxTeams: true,
} satisfies Prisma.TournamentSelect;
type OwnedTournament = Prisma.TournamentGetPayload<{ select: typeof ownedTournamentSelect }>;

interface BracketLimits {
  readonly minGti: number;
  readonly maxGti: number;
  readonly maxTeams: number;
}

/** Score the entry was accepted with: team mean, free-agent team mean, or solo GTI. */
function readRegisteredGti(metadata: Prisma.JsonValue): number | null {
  if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) return null;
  const score = metadata.teamGti ?? metadata.averageGti ?? metadata.verifiedGtiAtRegistration;
  return typeof score === 'number' ? score : null;
}

@Injectable()
export class BracketsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async registerForBracket(
    tournamentId: string,
    bracketId: string,
    userId: string,
    dto: RegisterBracketDto,
  ): Promise<BracketRegistrationResponseDto> {
    const outcome = await runSerializableTransaction(this.prisma, async (transaction) => {
      const { profile, bracket, athleteGti } = await readParticipationSnapshot(
        transaction,
        tournamentId,
        bracketId,
        userId,
      );
      const team = dto.teamId
        ? await this.validateTeam(transaction, dto.teamId, userId, profile, bracket)
        : undefined;
      const teamGti = team?.meanGti;
      const own = await transaction.registration.findUnique({
        where: { bracketId_userId: { bracketId, userId } },
      });
      const confirmed = dto.teamId
        ? await transaction.registration.findFirst({
            where: { bracketId, teamId: dto.teamId, status: RegistrationStatus.CONFIRMED },
          })
        : own?.status === RegistrationStatus.CONFIRMED && !own.teamId
          ? own
          : null;
      if (confirmed) {
        return {
          createdOrUpdated: false,
          organizerId: bracket.tournament?.organizerId,
          response: this.mapToResponse(
            confirmed,
            tournamentId,
            profile.id,
            bracket.tierName,
            athleteGti,
          ),
        };
      }
      await this.assertNotRegistered(
        transaction,
        bracketId,
        userId,
        team?.athletes ?? [{ id: profile.id, userId }],
      );
      // Reuse the caller's inactive row first: (bracketId, userId) is unique.
      const existing =
        own ??
        (dto.teamId
          ? await transaction.registration.findFirst({ where: { bracketId, teamId: dto.teamId } })
          : null);
      const count = await transaction.registration.count({
        where: { bracketId, status: RegistrationStatus.CONFIRMED },
      });
      if (count >= bracket.maxTeams)
        throw new ConflictException(
          'Registration closed: This tournament bracket has reached maximum capacity.',
        );
      const data = {
        bracketId,
        userId,
        teamId: dto.teamId ?? null,
        status: RegistrationStatus.CONFIRMED,
        feePaid: 0,
        metadata: {
          verifiedGtiAtRegistration: athleteGti,
          ...(teamGti !== undefined ? { teamGti } : {}),
          tierName: bracket.tierName,
          gatekeeperStatus: 'PASSED',
          registeredAt: new Date().toISOString(),
        },
      };
      const registration = existing
        ? await transaction.registration.update({ where: { id: existing.id }, data })
        : await transaction.registration.create({ data });
      return {
        createdOrUpdated: true,
        organizerId: bracket.tournament?.organizerId,
        response: this.mapToResponse(
          registration,
          tournamentId,
          profile.id,
          bracket.tierName,
          athleteGti,
        ),
      };
    }).catch(async (error: unknown) => {
      await recordSandbaggingRejection(this.prisma, error, tournamentId, bracketId, userId);
      throw error;
    });
    if (outcome.createdOrUpdated) {
      if (outcome.organizerId) {
        await bumpVersion(this.redis, CACHE_KEYS.organizerVersion(outcome.organizerId));
      }
      await bumpVersion(this.redis, CACHE_KEYS.organizerVersion('GLOBAL'));
    }
    return outcome.response;
  }

  private async validateTeam(
    transaction: Prisma.TransactionClient,
    teamId: string,
    userId: string,
    caller: ParticipationProfile,
    bracket: ParticipationBracket,
  ): Promise<{ meanGti: number; athletes: RosterAthlete[] }> {
    const team = await transaction.team.findUnique({
      where: { id: teamId },
      select: {
        id: true,
        tournamentId: true,
        bracketId: true,
        captainId: true,
        members: {
          take: 31,
          select: {
            userId: true,
            athleteId: true,
            isCaptain: true,
            user: { select: { athleteProfile: { select: participationProfileSelect } } },
            athlete: { select: participationProfileSelect },
          },
        },
      },
    });
    if (!team || team.tournamentId !== bracket.tournamentId)
      throw new BadRequestException('Team does not belong to this tournament');
    const captain =
      team.captainId === userId ||
      team.members.some(
        (member) =>
          member.isCaptain && (member.userId === userId || member.athleteId === caller.id),
      );
    if (!captain) throw new ForbiddenException('Only the team captain may register this team');
    if (team.bracketId && team.bracketId !== bracket.id)
      throw new ConflictException('Team is already assigned to another bracket');
    if (team.members.length !== bracket.tournament.teamSize)
      throw new BadRequestException('Team roster must match the tournament teamSize');
    const profiles = team.members.map((member) => {
      const profile = member.user?.athleteProfile ?? member.athlete;
      assertCompleteVerifiedProfile(profile);
      return profile;
    });
    if (new Set(profiles.map((profile) => profile.userId)).size !== profiles.length)
      throw new BadRequestException('Team roster contains duplicate athletes');
    const policies = await loadAthleteScorePolicies(
      transaction,
      profiles.map((profile) => profile.userId),
    );
    const meanGti = profiles
      .reduce(
        (sum, profile) => sum.add(policies.get(profile.userId)?.gti ?? profile.currentGti),
        new Prisma.Decimal(0),
      )
      .div(profiles.length)
      .toNumber();
    await assertScoreFitsBracket(transaction, bracket, meanGti, 'Team');
    await transaction.team.update({
      where: { id: team.id },
      data: { bracketId: bracket.id, averageGti: meanGti, compositeGti: meanGti },
    });
    return { meanGti, athletes: profiles.map(({ id, userId }) => ({ id, userId })) };
  }

  /** An athlete may hold one confirmed place per bracket, either solo or through a team. */
  private async assertNotRegistered(
    transaction: Prisma.TransactionClient,
    bracketId: string,
    callerId: string,
    athletes: readonly RosterAthlete[],
  ): Promise<void> {
    const userIds = [...new Set([callerId, ...athletes.map((athlete) => athlete.userId)])];
    const athleteIds = athletes.map((athlete) => athlete.id);
    const conflict = await transaction.registration.findFirst({
      where: {
        bracketId,
        status: RegistrationStatus.CONFIRMED,
        OR: [
          { userId: { in: userIds } },
          {
            team: {
              members: {
                some: { OR: [{ userId: { in: userIds } }, { athleteId: { in: athleteIds } }] },
              },
            },
          },
        ],
      },
      select: { id: true },
    });
    if (conflict)
      throw new ConflictException(
        'You or a member of this team already has a confirmed registration in this bracket',
      );
  }

  async findByTournament(
    tournamentId: string,
    query: CursorPaginationQueryDto,
  ): Promise<PaginatedResponseDto<Bracket>> {
    const limit = query.limit ?? 20;
    const brackets = await this.prisma.bracket.findMany({
      where: { tournamentId, ...(query.cursor_id ? { id: { gt: query.cursor_id } } : {}) },
      orderBy: { id: 'asc' },
      take: limit + 1,
    });
    return PaginatedResponseDto.create(brackets, limit, (bracket) => bracket.id);
  }

  async createBracket(
    tournamentId: string,
    dto: CreateBracketDto,
    actor: AuthenticatedJwtUser,
  ): Promise<Bracket> {
    const { created, organizerId } = await runSerializableTransaction(
      this.prisma,
      async (transaction) => {
        const tournament = await this.assertOwnership(transaction, tournamentId, actor);
        const bounds = {
          minGti: dto.minGti,
          maxGti: dto.maxGti,
          entryFee: dto.entryFee ?? 0,
          // The default must not exceed a tournament that is smaller than 16 teams.
          maxTeams: dto.maxTeams ?? Math.min(16, tournament.maxTeams),
        };
        assertBracketInvariants(bounds);
        assertBracketFitsTournament(bounds, this.tournamentLimits(tournament));
        const created = await transaction.bracket.create({
          data: {
            tournamentId,
            config: competitionConfig(
              dto.config,
              tournament.teamSize,
              Number(tournament.prizePool),
            ),
            name: dto.name,
            tierName: dto.tierName,
            ...bounds,
            bracketType: dto.bracketType,
          },
        });
        return { created, organizerId: tournament.organizerId };
      },
    );
    await this.invalidateBracketCaches(organizerId);
    return created;
  }

  async updateBracket(
    tournamentId: string,
    bracketId: string,
    dto: UpdateBracketDto,
    actor: AuthenticatedJwtUser,
  ): Promise<Bracket> {
    const { updated, organizerId } = await runSerializableTransaction(
      this.prisma,
      async (transaction) => {
        const tournament = await this.assertOwnership(transaction, tournamentId, actor);
        const existing = await transaction.bracket.findUnique({ where: { id: bracketId } });
        if (!existing || existing.tournamentId !== tournamentId)
          throw new NotFoundException('Bracket does not exist in this tournament');
        const current = {
          minGti: Number(existing.minGti),
          maxGti: Number(existing.maxGti),
          maxTeams: existing.maxTeams,
        };
        const data = {
          config: competitionConfig(
            dto.config ?? existing.config,
            tournament.teamSize,
            Number(tournament.prizePool),
          ),
          name: dto.name ?? existing.name,
          tierName: dto.tierName ?? existing.tierName,
          minGti: dto.minGti ?? current.minGti,
          maxGti: dto.maxGti ?? current.maxGti,
          entryFee: dto.entryFee ?? Number(existing.entryFee),
          maxTeams: dto.maxTeams ?? current.maxTeams,
          bracketType: dto.bracketType ?? existing.bracketType,
        };
        assertBracketInvariants(data);
        // Only check limits that change, so older brackets can still be renamed.
        if (
          data.minGti !== current.minGti ||
          data.maxGti !== current.maxGti ||
          data.maxTeams !== current.maxTeams
        ) {
          assertBracketFitsTournament(data, this.tournamentLimits(tournament));
          await this.assertKeepsConfirmedRegistrations(transaction, bracketId, current, data);
        }
        const updated = await transaction.bracket.update({ where: { id: bracketId }, data });
        return { updated, organizerId: tournament.organizerId };
      },
    );
    await this.invalidateBracketCaches(organizerId);
    return updated;
  }

  /** Refuses limits that would leave an already confirmed entry outside the bracket. */
  private async assertKeepsConfirmedRegistrations(
    transaction: Prisma.TransactionClient,
    bracketId: string,
    current: BracketLimits,
    next: BracketLimits,
  ): Promise<void> {
    const narrowed = next.minGti > current.minGti || next.maxGti < current.maxGti;
    if (!narrowed && next.maxTeams >= current.maxTeams) return;
    const confirmed = await transaction.registration.findMany({
      where: { bracketId, status: RegistrationStatus.CONFIRMED },
      select: { metadata: true },
    });
    if (next.maxTeams < current.maxTeams && confirmed.length > next.maxTeams)
      throw new ConflictException(
        `maxTeams cannot be lower than the ${confirmed.length} confirmed registrations`,
      );
    if (!narrowed) return;
    const outside = confirmed.some(({ metadata }) => {
      const score = readRegisteredGti(metadata);
      return score !== null && (score < next.minGti || score > next.maxGti);
    });
    if (outside)
      throw new ConflictException('GTI bounds would exclude an already confirmed registration');
  }

  async deleteBracket(
    tournamentId: string,
    bracketId: string,
    actor: AuthenticatedJwtUser,
  ): Promise<Bracket> {
    const { deleted, organizerId } = await runSerializableTransaction(
      this.prisma,
      async (transaction) => {
        const tournament = await this.assertOwnership(transaction, tournamentId, actor);
        const bracket = await transaction.bracket.findUnique({ where: { id: bracketId } });
        if (!bracket || bracket.tournamentId !== tournamentId)
          throw new NotFoundException('Bracket does not exist in this tournament');
        const deleted = await transaction.bracket.delete({ where: { id: bracketId } });
        return { deleted, organizerId: tournament.organizerId };
      },
    );
    await this.invalidateBracketCaches(organizerId);
    return deleted;
  }

  private async invalidateBracketCaches(organizerId: string): Promise<void> {
    await bumpVersion(this.redis, CACHE_KEYS.tournamentsVersion());
    await bumpVersion(this.redis, CACHE_KEYS.organizerVersion(organizerId));
    await bumpVersion(this.redis, CACHE_KEYS.organizerVersion('GLOBAL'));
  }

  private tournamentLimits(tournament: OwnedTournament): BracketLimits {
    return {
      minGti: Number(tournament.minGti),
      maxGti: Number(tournament.maxGti),
      maxTeams: tournament.maxTeams,
    };
  }

  private async assertOwnership(
    transaction: Prisma.TransactionClient,
    tournamentId: string,
    actor: AuthenticatedJwtUser,
  ): Promise<OwnedTournament> {
    const tournament = await transaction.tournament.findUnique({
      where: { id: tournamentId },
      select: ownedTournamentSelect,
    });
    if (!tournament) throw new NotFoundException('Tournament not found');
    assertTournamentOwner(tournament.organizerId, actor);
    return tournament;
  }

  private mapToResponse(
    reg: Registration,
    tournamentId: string,
    athleteId: string,
    tierName: string,
    athleteGti: number,
  ): BracketRegistrationResponseDto {
    return {
      registrationId: reg.id,
      bracketId: reg.bracketId,
      tournamentId,
      athleteId,
      tierName,
      athleteGti,
      status: reg.status,
      feePaid: Number(reg.feePaid),
      registeredAt: reg.registeredAt.toISOString(),
      teamId: reg.teamId,
    };
  }
}
