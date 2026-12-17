import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { isEmail, isUUID } from 'class-validator';

export interface GithubProof {
  readonly subject: string;
  readonly email: string;
  readonly name: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function verifyGithubProof(
  config: ConfigService,
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<GithubProof> {
  const base = config.get<string>('auth.supabaseUrl');
  const key = config.get<string>('auth.supabasePublishableKey');
  if (!base || !key) throw new ServiceUnavailableException('GitHub sign-in is not configured');
  let response: Response;
  try {
    response = await fetcher(`${base.replace(/\/$/, '')}/auth/v1/user`, {
      headers: { Authorization: `Bearer ${token}`, apikey: key },
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
  } catch {
    throw new ServiceUnavailableException('Identity provider is unavailable');
  }
  if (response.status === 429 || response.status >= 500)
    throw new ServiceUnavailableException('Identity provider is unavailable');
  if (!response.ok) throw new UnauthorizedException('Invalid or expired GitHub sign-in');
  let user: unknown;
  try {
    user = await response.json();
  } catch {
    throw new ServiceUnavailableException('Identity provider returned invalid data');
  }
  if (
    !record(user) ||
    typeof user.id !== 'string' ||
    !isUUID(user.id) ||
    typeof user.email !== 'string' ||
    !isEmail(user.email) ||
    user.email.length > 255 ||
    typeof user.email_confirmed_at !== 'string' ||
    !Number.isFinite(Date.parse(user.email_confirmed_at)) ||
    !record(user.app_metadata) ||
    !Array.isArray(user.app_metadata.providers) ||
    !user.app_metadata.providers.includes('github') ||
    !Array.isArray(user.identities) ||
    !user.identities.some((identity: unknown) => record(identity) && identity.provider === 'github')
  )
    throw new UnauthorizedException('A confirmed GitHub email identity is required');
  const metadata = record(user.user_metadata) ? user.user_metadata : {};
  const name = [metadata.full_name, metadata.name, metadata.user_name].find(
    (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  return { subject: user.id, email: user.email, name: (name?.trim() || 'Athlete').slice(0, 150) };
}
