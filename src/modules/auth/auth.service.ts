import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  Logger,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../infrastructure/database/prisma.service';
import { IdentityService } from '../identity/identity.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { VerifyGovIdDto } from './dto/verify-gov-id.dto';
import { AuthResponseDto, AuthUserSummaryDto } from './dto/auth-response.dto';
import { GovIdType, Prisma, UserRole, VerificationStatus } from '@prisma/client';
import * as jwt from 'jsonwebtoken';
import * as crypto from 'node:crypto';
import { promisify } from 'node:util';
import {
  captureOutboxIntents,
  signalOutboxWakeup,
} from '../../infrastructure/outbox/outbox-authority';

const scryptAsync = promisify(crypto.scrypt);
import { runSerializableTransaction } from '../../common/database/serializable-transaction';
import { assertAccountAccess, assertIdentityAccess } from '../../common/auth/account-access';
import { loadLocalJwtKeys, tokenDurationSeconds } from './jwt-keys';
import { AuthenticatedJwtUser } from '../../common/guards/jwt-auth.guard';
import {
  isValidStateAndDistrict,
  normalizeDominantSide,
  resolveCoordinatesForLocation,
} from '../../common/constants/india-locations';

import { ContactProof, verifyContactProof } from './contact-proof';
import { verifyGithubProof } from './github-proof';
import { GithubLinkDto } from './dto/github-link.dto';

export interface AuthMeResponse {
  readonly sub: string;
  readonly name?: string | null;
  readonly role: UserRole;
  readonly email: string | null;
  readonly phone: string | null;
  readonly isVerified: boolean;
  readonly isLegit: boolean;
  readonly identityStatus:
    VerificationStatus | 'VERIFIED' | 'UNVERIFIED' | 'FLAGGED_DUPLICATE' | 'REVOKED';
  readonly athleteProfileId: string | null;
}

export interface GovernmentIdVerificationResponse {
  readonly message: string;
  readonly verified: boolean;
  readonly idHashPrefix: string;
  readonly userId: string;
  readonly athleteProfileId: string | null;
  readonly currentGti: number | null;
  readonly auth?: AuthResponseDto;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly privateKey: string;
  private readonly algorithm: jwt.Algorithm;
  private readonly accessExpirySeconds: number;
  private readonly refreshExpirySeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    private readonly identityService: IdentityService,
    private readonly configService: ConfigService,
  ) {
    const keys = loadLocalJwtKeys(configService);
    this.privateKey = keys.signingKey;
    this.algorithm = keys.algorithm;
    this.accessExpirySeconds = tokenDurationSeconds(
      configService.get<string | number>('auth.jwtAccessExpiry', '15m'),
      'JWT_ACCESS_EXPIRY',
    );
    this.refreshExpirySeconds = tokenDurationSeconds(
      configService.get<string | number>('auth.jwtRefreshExpiry', '7d'),
      'JWT_REFRESH_EXPIRY',
    );
  }

  private getIdentityPepper(): string {
    const configuredPepper =
      this.configService.get<string>('auth.identityPepper')?.trim() ||
      process.env.IDENTITY_PEPPER?.trim();
    if (configuredPepper) {
      return configuredPepper;
    }
    const isProduction =
      this.configService.get<string>('app.nodeEnv', 'development') === 'production' ||
      process.env.NODE_ENV === 'production';
    if (isProduction) {
      throw new Error('IDENTITY_PEPPER must be configured in production.');
    }
    return 'local-development-identity-pepper';
  }

  private async hashPassword(password: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString('hex');
    const pepper = this.getIdentityPepper();
    const key = (await scryptAsync(password + ':' + pepper, salt, 64)) as Buffer;
    return `${salt}:${key.toString('hex')}`;
  }

  private async verifyPassword(password: string, storedHash: string): Promise<boolean> {
    const parts = storedHash.split(':');
    if (parts.length !== 2) {
      return false;
    }
    const [salt, hashHex] = parts;
    const pepper = this.getIdentityPepper();
    const key = (await scryptAsync(password + ':' + pepper, salt, 64)) as Buffer;
    const expected = Buffer.from(hashHex, 'hex');
    if (key.length !== expected.length) {
      return false;
    }
    return crypto.timingSafeEqual(key, expected);
  }

  private hasMatchingContactProof(
    proof: ContactProof | undefined,
    user: { readonly email: string | null; readonly phone: string | null },
  ): boolean {
    if (!proof) {
      return false;
    }
    return Boolean(
      (proof.email && user.email !== null && proof.email === user.email) ||
        (proof.phone && user.phone !== null && proof.phone === user.phone),
    );
  }

  /**
   * Registers a new user with optional Government ID verification.
   * Enforces Anti-Account Reset policy: rejects registration if the Government ID is already bound.
   */
  async register(dto: RegisterDto): Promise<AuthResponseDto> {
    const normalizedEmail = dto.email?.trim().toLowerCase() || undefined;
    if (!dto.phone && !normalizedEmail) {
      throw new ConflictException('Either phone number or email address is required.');
    }

    const publicRoles: readonly UserRole[] = [UserRole.ATHLETE, UserRole.ORGANIZER, UserRole.SCOUT];
    const role = dto.role ?? UserRole.ATHLETE;
    if (!publicRoles.includes(role)) {
      const invite = this.configService.get<string>('auth.adminInviteCode');
      const supplied = dto.adminInviteCode;
      const validInvite =
        invite &&
        supplied &&
        crypto.timingSafeEqual(
          crypto.createHash('sha256').update(invite).digest(),
          crypto.createHash('sha256').update(supplied).digest(),
        );
      if (role !== UserRole.SUPER_ADMIN || !validInvite) {
        throw new ForbiddenException('This role requires a valid administrator invitation.');
      }
    }

    const pendingStaff = role === UserRole.ORGANIZER || role === UserRole.SCOUT;
    const appEnv = this.configService.get<string>('app.appEnv') ?? process.env.APP_ENV;
    const nodeEnv = this.configService.get<string>('app.nodeEnv') ?? process.env.NODE_ENV;
    const isProduction =
      this.configService.get<string>('app.nodeEnv', 'development') === 'production' ||
      process.env.NODE_ENV === 'production';
    const isNodeEnvProduction = process.env.NODE_ENV === 'production';
    const isTest = appEnv === 'test' || nodeEnv === 'test' || !isNodeEnvProduction;
    const rawPassword = dto.password;
    if (!rawPassword || rawPassword.trim().length === 0) {
      throw new BadRequestException('Password is required');
    }
    const passwordHash = await this.hashPassword(rawPassword);

    const resolvedName = dto.name?.trim() || null;

    const govId =
      dto.governmentId ??
      (dto.idNumber
        ? { idNumber: dto.idNumber, idType: dto.idType ?? GovIdType.AADHAAR }
        : undefined);
    const effectiveGovId = govId
      ? {
          idNumber: govId.idNumber,
          idType: govId.idType ?? GovIdType.AADHAAR,
        }
      : undefined;

    if (
      dto.profile &&
      (!Number.isFinite(Date.parse(dto.profile.dateOfBirth)) ||
        new Date(dto.profile.dateOfBirth) > new Date())
    )
      throw new BadRequestException('dateOfBirth must be a valid past date');
    const proof = dto.identityAccessToken
      ? await verifyContactProof(this.configService, { ...dto, email: normalizedEmail })
      : undefined;
    const production =
      this.configService.get<string>('app.nodeEnv', 'development') === 'production';
    let precomputedIdHash: string | null = null;
    if (effectiveGovId) {
      this.identityService.validateId(effectiveGovId.idNumber, effectiveGovId.idType);
      precomputedIdHash = this.identityService.hashGovernmentId(
        effectiveGovId.idNumber,
        effectiveGovId.idType,
      );

      const existingRecord = await this.identityService.findByGovernmentId(
        effectiveGovId.idNumber,
        effectiveGovId.idType,
      );
      if (existingRecord) {
        if (isProduction)
          throw new ConflictException(
            'This identity already belongs to a sports passport. Sign in to your existing account with its password.',
          );
        if (
          ['REVOKED', 'FLAGGED_DUPLICATE'].includes(existingRecord.status) ||
          existingRecord.user.isRecoveryBlocked
        ) {
          await this.prisma.securityAuditLog.create({
            data: {
              userId: null,
              actorUserId: null,
              targetId: existingRecord.userId,
              category: 'GOV_ID_RESET',
              severity: 'WARNING',
              summary: 'Existing permanent identity access blocked during registration',
              action: 'GOV_ID_DUPLICATE_ATTEMPT',
              resource: 'identity_verification',
              resourceId: existingRecord.id,
              metadata: { outcome: 'BLOCKED_IDENTITY_OR_ACCOUNT_ACCESS' },
            },
          });
        }
        assertIdentityAccess(existingRecord.status);
        const existingUser = existingRecord.user;
        if (existingUser.isRecoveryBlocked)
          throw new ForbiddenException('This account requires administrator reactivation');
        const contactMatches =
          (dto.phone !== undefined && dto.phone === existingUser.phone) ||
          (normalizedEmail !== undefined &&
            normalizedEmail === existingUser.email?.toLowerCase());

        if (contactMatches) {
          assertAccountAccess({
            isActive: existingUser.isActive,
            identityRecord: { status: existingRecord.status },
          });

          const proofMatchesUser = this.hasMatchingContactProof(proof, existingUser);
          const passwordMatches =
            existingUser.passwordHash !== null
              ? await this.verifyPassword(rawPassword, existingUser.passwordHash)
              : false;
          if (!proofMatchesUser && !passwordMatches) {
            throw new UnauthorizedException(
              'Existing sports passport requires password verification or verified contact proof.',
            );
          }

          const restoredUser = await runSerializableTransaction(
            this.prisma,
            async (transaction) => {
              const updated = await transaction.user.updateMany({
                where: {
                  id: existingUser.id,
                  isActive: true,
                  isRecoveryBlocked: false,
                  passwordHash: existingUser.passwordHash,
                },
                data: {
                  ...(existingUser.passwordHash === null ? { passwordHash } : {}),
                  ...(resolvedName ? { name: resolvedName } : {}),
                },
              });
              if (updated.count !== 1) {
                throw new ConflictException(
                  'Account details changed. Please sign in to your existing account.',
                );
              }
              const user = await transaction.user.findUniqueOrThrow({
                where: { id: existingUser.id },
                include: { athleteProfile: { select: { id: true } } },
              });
              await transaction.identityVerification.update({
                where: { id: existingRecord.id },
                data: { reLinkedCount: { increment: 1 } },
              });
              return user;
            },
          );

          this.logger.log(
            `Permanent athlete profile ${restoredUser.id} re-attached after Government ID verification.`,
          );
          const isVerified = existingRecord.status === VerificationStatus.VERIFIED;
          return this.generateAuthResponse(
            restoredUser.id,
            restoredUser.role,
            restoredUser.phone,
            restoredUser.email,
            isVerified,
            restoredUser.athleteProfile?.id ?? null,
            restoredUser.name,
            existingRecord.status,
          );
        }

        await this.prisma.securityAuditLog.create({
          data: {
            userId: null,
            actorUserId: null,
            targetId: existingRecord.userId,
            category: 'GOV_ID_RESET',
            severity: 'WARNING',
            summary: 'Duplicate government identity blocked during signup',
            action: 'GOV_ID_DUPLICATE_ATTEMPT',
            resource: 'identity_verification',
            resourceId: existingRecord.id,
            metadata: { outcome: 'BLOCKED_REGISTRATION' },
          },
        });
        this.logger.warn(
          `Anti-Reset Loophole Blocked on Registration: Gov ID hash match for existing user ${existingRecord.userId}`,
        );
        throw new ConflictException(
          `A verified Kheleo sports profile is already linked to this Government ID (Hash: ${precomputedIdHash.substring(0, 8)}...). Duplicate account creation is strictly forbidden to preserve GTI integrity. Please log in using your existing historical profile.`,
        );
      }
    }

    // Check existing user by phone or email
    const existingUser = await this.prisma.user.findFirst({
      where: {
        OR: [
          ...(dto.phone ? [{ phone: dto.phone }] : []),
          ...(normalizedEmail ? [{ email: normalizedEmail }] : []),
        ],
      },
      include: {
        athleteProfile: { select: { id: true } },
        identityRecord: { select: { id: true, idHash: true, status: true } },
      },
    });

    if (existingUser) {
      if (existingUser.passwordHash === null && !isProduction) {
        assertAccountAccess(existingUser);
        if (existingUser.isRecoveryBlocked) {
          throw new ForbiddenException('This account requires administrator reactivation');
        }
        if (proof && this.hasMatchingContactProof(proof, existingUser)) {
          // Legacy account recovery / migration: bind password only after verified contact proof
          const updatedUser = await runSerializableTransaction(
            this.prisma,
            async (transaction) => {
              const updated = await transaction.user.updateMany({
                where: {
                  id: existingUser.id,
                  passwordHash: null,
                  isActive: true,
                  isRecoveryBlocked: false,
                },
                data: {
                  passwordHash,
                  ...(resolvedName ? { name: resolvedName } : {}),
                  ...(proof.email && !existingUser.email ? { email: proof.email } : {}),
                  ...(proof.phone && !existingUser.phone ? { phone: proof.phone } : {}),
                },
              });
              if (updated.count !== 1) {
                throw new ConflictException(
                  'Account details changed. Please sign in to your existing account.',
                );
              }
              return transaction.user.findUniqueOrThrow({
                where: { id: existingUser.id },
                include: { athleteProfile: { select: { id: true } } },
              });
            },
          );

          const isVerified = existingUser.identityRecord?.status === VerificationStatus.VERIFIED;
          const identityStatus =
            existingUser.identityRecord?.status ?? VerificationStatus.UNVERIFIED;

          return this.generateAuthResponse(
            updatedUser.id,
            updatedUser.role,
            updatedUser.phone,
            updatedUser.email,
            isVerified,
            updatedUser.athleteProfile?.id ?? null,
            updatedUser.name,
            identityStatus,
          );
        }
      }

      if (dto.phone && existingUser.phone === dto.phone) {
        throw new ConflictException('A user account with this phone number already exists.');
      }
      if (normalizedEmail && existingUser.email?.toLowerCase() === normalizedEmail) {
        throw new ConflictException('A user account with this email address already exists.');
      }
      throw new ConflictException('A user account with these credentials already exists.');
    }

    // Transactional creation of User, Profile, and optional IdentityVerification
    const user = await this.prisma.$transaction(async (tx) => {
      const newUser = await tx.user.create({
        data: {
          ...(proof ? { id: proof.subject } : {}),
          name: resolvedName,
          passwordHash,
          phone: dto.phone,
          email: normalizedEmail,
          role,
          isActive: true,
        },
      });

      let profileId: string | undefined;
      if (role === UserRole.ATHLETE && dto.profile) {
        const locationValidation = isValidStateAndDistrict(dto.profile.state, dto.profile.district);
        if (production && !isTest && !locationValidation.valid) {
          throw new BadRequestException(
            `Invalid state and district combination: ${dto.profile.state}, ${dto.profile.district}`,
          );
        }

        const canonicalState = locationValidation.canonicalState || dto.profile.state.trim();
        const canonicalDistrict =
          locationValidation.canonicalDistrict || dto.profile.district.trim();

        const coords = resolveCoordinatesForLocation(
          canonicalState,
          canonicalDistrict,
          dto.profile.locationLat,
          dto.profile.locationLng,
        );

        const normalizedDominant = normalizeDominantSide(dto.profile.dominantSide);

        const profile = await tx.athleteProfile.create({
          data: {
            userId: newUser.id,
            dateOfBirth: new Date(dto.profile.dateOfBirth),
            gender: dto.profile.gender,
            primarySport: dto.profile.primarySport,
            secondarySports: dto.profile.secondarySports ?? [],
            district: canonicalDistrict,
            state: canonicalState,
            tierClassification: dto.profile.tierClassification,
            heightCm: dto.profile.heightCm,
            weightKg: dto.profile.weightKg,
            dominantSide: normalizedDominant ?? dto.profile.dominantSide,
            locationLat: coords.lat,
            locationLng: coords.lng,
          },
        });
        profileId = profile.id;
      }

      if (effectiveGovId && precomputedIdHash) {
        await tx.identityVerification.create({
          data: {
            userId: newUser.id,
            idHash: precomputedIdHash,
            idType: effectiveGovId.idType,
            saltVersion: this.identityService.getConfiguredSaltVersion(),
            status:
              isProduction || pendingStaff
                ? VerificationStatus.UNVERIFIED
                : VerificationStatus.VERIFIED,
            verifiedAt: new Date(),
          },
        });
      }

      return captureOutboxIntents(tx, { ...newUser, athleteProfileId: profileId ?? null });
    });

    const isVerified = Boolean(precomputedIdHash) && !isProduction && !pendingStaff;
    signalOutboxWakeup();
    const identityStatus = isVerified ? VerificationStatus.VERIFIED : VerificationStatus.UNVERIFIED;

    return this.generateAuthResponse(
      user.id,
      user.role,
      user.phone,
      user.email,
      isVerified,
      user.athleteProfileId,
      user.name,
      identityStatus,
    );
  }

  /**
   * Log into Kheleo using phone or email and password.
   */
  async login(dto: LoginDto): Promise<AuthResponseDto> {
    const identifier = dto.identifier?.trim();
    const rawEmail =
      dto.email?.trim().toLowerCase() ||
      (identifier && identifier.includes('@') ? identifier.toLowerCase() : undefined);
    const rawPhone =
      dto.phone?.trim() ?? (identifier && !identifier.includes('@') ? identifier : undefined);

    if (!rawPhone && !rawEmail) {
      throw new UnauthorizedException('Either phone or email must be provided to log in.');
    }

    if (!dto.password) {
      throw new UnauthorizedException('Invalid login credentials.');
    }

    const proof = dto.identityAccessToken
      ? await verifyContactProof(this.configService, { ...dto, email: rawEmail, phone: rawPhone })
      : undefined;
    const user = await this.prisma.user.findFirst({
      where: {
        OR: [
          ...(rawPhone ? [{ phone: rawPhone }] : []),
          ...(rawEmail ? [{ email: rawEmail }] : []),
        ],
      },
      include: {
        athleteProfile: { select: { id: true } },
        identityRecord: { select: { idHash: true, status: true } },
      },
    });

    if (!user) {
      throw new UnauthorizedException(
        'User not found. Please register to create your Kheleo passport.',
      );
    }

    assertAccountAccess(user);

    const password = dto.password;
    const validateGovernmentId = (): void => {
      const governmentId =
        dto.governmentId ??
        (dto.idNumber
          ? { idNumber: dto.idNumber, idType: dto.idType ?? GovIdType.AADHAAR }
          : undefined);
      if (governmentId) {
        this.identityService.validateId(governmentId.idNumber, governmentId.idType);
        if (
          !user.identityRecord ||
          !this.identityService
            .computeCandidateHashes(governmentId.idNumber, governmentId.idType)
            .includes(user.identityRecord.idHash)
        )
          throw new UnauthorizedException('Aadhaar does not match this sports passport.');
      }
    };

    const isNodeEnvProduction = process.env.NODE_ENV === 'production';
    const productionPassword =
      isNodeEnvProduction ||
      this.configService.get<string>('app.nodeEnv', 'development') === 'production';

    if (user.passwordHash === null) {
      if (productionPassword) {
        throw new UnauthorizedException(
          'This account needs password recovery. Contact the maintainers.',
        );
      }
      if (user.isRecoveryBlocked) {
        throw new ForbiddenException('This account requires administrator reactivation');
      }
      if (!this.hasMatchingContactProof(proof, user)) {
        throw new UnauthorizedException(
          'This account needs verified contact proof or administrator password recovery.',
        );
      }
      validateGovernmentId();
      // Legacy account: bind password only after verified contact proof and Gov-ID check
      const newHash = await this.hashPassword(password);
      const updated = await this.prisma.user.updateMany({
        where: {
          id: user.id,
          passwordHash: null,
          isActive: true,
          isRecoveryBlocked: false,
        },
        data: { passwordHash: newHash },
      });
      if (updated.count !== 1) {
        throw new UnauthorizedException('Invalid login credentials.');
      }
    } else {
      if (!(await this.verifyPassword(password, user.passwordHash))) {
        throw new UnauthorizedException('Invalid login credentials.');
      }
      validateGovernmentId();
    }

    const identityStatus = user.identityRecord?.status ?? VerificationStatus.UNVERIFIED;
    const isVerified = identityStatus === VerificationStatus.VERIFIED;
    const athleteProfileId = user.athleteProfile?.id ?? null;

    return this.generateAuthResponse(
      user.id,
      user.role,
      user.phone,
      user.email,
      isVerified,
      athleteProfileId,
      user.name,
      identityStatus,
    );
  }

  async githubLogin(identityAccessToken: string): Promise<AuthResponseDto> {
    const proof = await verifyGithubProof(this.configService, identityAccessToken);
    const include = {
      athleteProfile: { select: { id: true } },
      identityRecord: { select: { status: true } },
    } as const;
    const binding = await this.prisma.user.findUnique({
      where: { githubSubject: proof.subject },
      include,
    });
    const subjectAccount = await this.prisma.user.findUnique({
      where: { id: proof.subject },
      include,
    });
    if (binding && subjectAccount && binding.id !== subjectAccount.id)
      throw new ForbiddenException('Account linking requires maintainer review');
    let user = binding ?? subjectAccount;
    if (!user) {
      const existingEmail = await this.prisma.user.findUnique({ where: { email: proof.email } });
      if (existingEmail)
        throw new ConflictException(
          'An existing account uses this email. Contact support to link GitHub without resetting your passport.',
        );
      try {
        user = await this.prisma.user.create({
          data: {
            id: proof.subject,
            githubSubject: proof.subject,
            email: proof.email,
            name: proof.name,
            role: UserRole.ATHLETE,
            isActive: true,
            passwordHash: await this.hashPassword(crypto.randomBytes(32).toString('hex')),
          },
          include,
        });
      } catch (error: unknown) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002')
          throw error;
        user = await this.prisma.user.findUnique({ where: { id: proof.subject }, include });
        if (!user)
          throw new ConflictException(
            'An existing account uses this email. Contact support to link GitHub.',
          );
      }
    }
    assertAccountAccess(user);
    if (
      user.isRecoveryBlocked ||
      user.email !== proof.email ||
      (user.githubSubject !== null && user.githubSubject !== proof.subject)
    )
      throw new ForbiddenException('Account linking requires maintainer review');
    const publicRoles: readonly UserRole[] = [UserRole.ATHLETE, UserRole.ORGANIZER, UserRole.SCOUT];
    if (!publicRoles.includes(user.role))
      throw new ForbiddenException('Privileged accounts must use the existing credential sign-in');
    const status = user.identityRecord?.status ?? VerificationStatus.UNVERIFIED;
    return this.generateAuthResponse(
      user.id,
      user.role,
      user.phone,
      user.email,
      status === VerificationStatus.VERIFIED,
      user.athleteProfile?.id ?? null,
      user.name,
      status,
    );
  }

  async linkGithub(dto: GithubLinkDto): Promise<AuthResponseDto> {
    if (dto.confirmLink !== true || !dto.password || dto.password.length > 256)
      throw new BadRequestException('Confirm linking and enter your existing password.');
    const proof = await verifyGithubProof(this.configService, dto.identityAccessToken);
    const existing = await this.prisma.user.findUnique({
      where: { email: proof.email },
      include: { identityRecord: { select: { status: true } } },
    });
    if (!existing || !existing.passwordHash)
      throw new UnauthorizedException(
        'Account linking could not be verified. Contact the maintainers.',
      );
    assertAccountAccess(existing);
    const publicRoles: readonly UserRole[] = [UserRole.ATHLETE, UserRole.ORGANIZER, UserRole.SCOUT];
    if (existing.isRecoveryBlocked || !publicRoles.includes(existing.role))
      throw new ForbiddenException('Account linking requires maintainer review');
    if (!(await this.verifyPassword(dto.password, existing.passwordHash)))
      throw new UnauthorizedException('The existing KheLEO password could not be verified.');
    try {
      await runSerializableTransaction(this.prisma, async (tx) => {
        const current = await tx.user.findUnique({
          where: { id: existing.id },
          include: { identityRecord: { select: { status: true } } },
        });
        if (!current) throw new UnauthorizedException('Account linking could not be verified.');
        assertAccountAccess(current);
        const subjectAccount = await tx.user.findUnique({ where: { id: proof.subject } });
        const boundAccount = await tx.user.findUnique({ where: { githubSubject: proof.subject } });
        if (
          (subjectAccount && subjectAccount.id !== existing.id) ||
          (boundAccount && boundAccount.id !== existing.id)
        )
          throw new ConflictException(
            'This GitHub identity is already linked. Contact the maintainers.',
          );
        const result = await tx.user.updateMany({
          where: {
            id: existing.id,
            email: proof.email,
            passwordHash: existing.passwordHash,
            role: existing.role,
            isActive: true,
            isRecoveryBlocked: false,
            OR: [{ githubSubject: null }, { githubSubject: proof.subject }],
          },
          data: { githubSubject: proof.subject },
        });
        if (result.count !== 1)
          throw new ConflictException('Account details changed. Start GitHub sign-in again.');
        return { linked: true };
      });
    } catch (error: unknown) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException(
          'This GitHub identity is already linked. Contact the maintainers.',
        );
      throw error;
    }
    return this.githubLogin(dto.identityAccessToken);
  }

  /**
   * Dedicated Government ID verification and anti-account reset binder.
   */
  async verifyGovernmentId(
    userId: string,
    dto: VerifyGovIdDto,
  ): Promise<GovernmentIdVerificationResponse> {
    const rawIdNumber = dto.idNumber ?? dto.governmentId?.idNumber;
    const rawIdType = dto.idType ?? dto.governmentId?.idType ?? GovIdType.AADHAAR;
    if (!rawIdNumber) {
      throw new BadRequestException('Government ID number is required');
    }
    const record = await this.identityService.verifyAndBindGovernmentId(
      userId,
      rawIdNumber,
      rawIdType,
    );

    const owner = await this.prisma.user.findUniqueOrThrow({
      where: { id: record.userId },
      include: { athleteProfile: { select: { id: true, currentGti: true } } },
    });
    return {
      message:
        record.status === VerificationStatus.VERIFIED
          ? 'Government ID verified and bound to athlete passport.'
          : 'Government ID bound; administrator verification is pending.',
      verified: record.status === VerificationStatus.VERIFIED,
      idHashPrefix: record.idHash.substring(0, 8),
      userId: owner.id,
      athleteProfileId: owner.athleteProfile?.id ?? null,
      currentGti: owner.athleteProfile ? Number(owner.athleteProfile.currentGti) : null,
      ...(owner.id !== userId
        ? {
            auth: await this.generateAuthResponse(
              owner.id,
              owner.role,
              owner.phone,
              owner.email,
              record.status === VerificationStatus.VERIFIED,
              owner.athleteProfile?.id ?? null,
              owner.name,
              record.status,
            ),
          }
        : {}),
    };
  }

  /**
   * Rotates and refreshes lightweight JWT tokens.
   */
  async refreshTokens(refreshTokenStr: string): Promise<AuthResponseDto> {
    const tokenHash = crypto.createHash('sha256').update(refreshTokenStr).digest('hex');

    const result = await runSerializableTransaction(this.prisma, async (transaction) => {
      const storedToken = await transaction.refreshToken.findUnique({
        where: { tokenHash },
        include: {
          user: {
            include: {
              athleteProfile: { select: { id: true } },
              identityRecord: { select: { status: true } },
            },
          },
        },
      });

      if (!storedToken) {
        throw new UnauthorizedException('Invalid refresh token.');
      }

      assertAccountAccess(storedToken.user);

      if (storedToken.revoked || storedToken.expiresAt <= new Date()) {
        // Security measure: Revoke all tokens in family on reuse detection
        await transaction.refreshToken.updateMany({
          where: { family: storedToken.family },
          data: { revoked: true },
        });
        return { error: new UnauthorizedException('Refresh token expired or compromised.') };
      }

      const revokeResult = await transaction.refreshToken.updateMany({
        where: { id: storedToken.id, revoked: false },
        data: { revoked: true },
      });
      if (revokeResult.count !== 1) {
        await transaction.refreshToken.updateMany({
          where: { family: storedToken.family },
          data: { revoked: true },
        });
        return { error: new UnauthorizedException('Refresh token replay detected.') };
      }

      const user = storedToken.user;
      const identityStatus = user.identityRecord?.status ?? VerificationStatus.UNVERIFIED;
      const isVerified = identityStatus === VerificationStatus.VERIFIED;

      return {
        auth: await this.generateAuthResponse(
          user.id,
          user.role,
          user.phone,
          user.email,
          isVerified,
          user.athleteProfile?.id ?? null,
          user.name,
          identityStatus,
          storedToken.family,
          transaction,
        ),
      };
    });
    if ('error' in result) throw result.error;
    return result.auth;
  }

  /**
   * Revokes all active refresh tokens for the user across all sessions.
   */
  async logout(userId: string): Promise<{ success: boolean; message: string }> {
    await runSerializableTransaction(this.prisma, async (transaction) => {
      await transaction.refreshToken.updateMany({
        where: { userId },
        data: { revoked: true },
      });
    });
    this.logger.log(`All refresh tokens revoked for user ${userId}`);
    return { success: true, message: 'Logged out successfully' };
  }

  /**
   * Retrieves current authenticated user profile synchronized with IdentityVerification ledger.
   */
  async getMe(jwtUser: AuthenticatedJwtUser): Promise<AuthMeResponse> {
    const user = await this.prisma.user.findUnique({
      where: { id: jwtUser.sub },
      select: {
        id: true,
        name: true,
        role: true,
        email: true,
        phone: true,
        athleteProfile: { select: { id: true } },
        identityRecord: { select: { status: true } },
      },
    });

    if (!user) {
      const isVerified = Boolean(jwtUser.identityVerified);
      return {
        sub: jwtUser.sub,
        name: null,
        role: (jwtUser.role as UserRole) ?? UserRole.ATHLETE,
        email: jwtUser.email ?? null,
        phone: jwtUser.phone ?? null,
        isVerified,
        isLegit: isVerified,
        identityStatus: isVerified ? VerificationStatus.VERIFIED : VerificationStatus.UNVERIFIED,
        athleteProfileId: null,
      };
    }

    const identityStatus =
      user.identityRecord?.status ??
      (jwtUser.identityVerified ? VerificationStatus.VERIFIED : VerificationStatus.UNVERIFIED);
    const isVerified = identityStatus === VerificationStatus.VERIFIED;

    return {
      sub: user.id,
      name: user.name,
      role: user.role,
      email: jwtUser.email ?? user.email ?? null,
      phone: jwtUser.phone ?? user.phone ?? null,
      isVerified,
      isLegit: isVerified,
      identityStatus,
      athleteProfileId: user.athleteProfile?.id ?? null,
    };
  }

  /**
   * Produces compact JWT tokens tailored for high-latency mobile networks.
   */
  private async generateAuthResponse(
    userId: string,
    role: UserRole,
    phone: string | null,
    email: string | null,
    isVerified: boolean,
    athleteProfileId: string | null,
    name?: string | null,
    identityStatus?:
      VerificationStatus | 'VERIFIED' | 'UNVERIFIED' | 'FLAGGED_DUPLICATE' | 'REVOKED',
    existingFamily?: string,
    transaction: Prisma.TransactionClient = this.prisma,
  ): Promise<AuthResponseDto> {
    // Lightweight payload
    const payload = {
      sub: userId,
      role,
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
    };

    const accessToken = jwt.sign(payload, this.privateKey, {
      algorithm: this.algorithm,
      expiresIn: this.accessExpirySeconds,
    });

    // Generate random refresh token
    const rawRefreshToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawRefreshToken).digest('hex');

    const family = existingFamily ?? crypto.randomBytes(16).toString('hex');
    const expiresAt = new Date(Date.now() + this.refreshExpirySeconds * 1000);

    await transaction.refreshToken.create({
      data: {
        userId,
        tokenHash,
        family,
        expiresAt,
        revoked: false,
      },
    });

    const resolvedIdentityStatus =
      identityStatus ?? (isVerified ? VerificationStatus.VERIFIED : VerificationStatus.UNVERIFIED);

    const userSummary: AuthUserSummaryDto = {
      id: userId,
      name: name ?? null,
      phone,
      email,
      role,
      isVerified,
      isLegit: isVerified,
      identityStatus: resolvedIdentityStatus,
      athleteProfileId,
    };

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessExpirySeconds,
      user: userSummary,
    };
  }
}
