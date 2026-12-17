# Supabase GitHub sign-in

`POST /api/v1/auth/github` accepts only `identityAccessToken` and requires a fresh Idempotency-Key. The service validates the token against the configured Supabase `/auth/v1/user` endpoint, then requires a confirmed email and a GitHub identity in the server-returned provider data. Caller-supplied email, role and identity claims are rejected by the DTO boundary.

A new subject is provisioned as ATHLETE, with government identity still UNVERIFIED and a randomly generated, hashed inaccessible credential so the legacy first-password binding path cannot claim the account. Subsequent sign-ins reuse the same subject/passport. Email collisions with a different local account require explicit maintainer linking instead of an automatic merge. Deactivated, recovery-blocked, revoked/duplicate identities and privileged roles cannot gain access through this route. Existing public staff accounts retain their role and their existing authorization requirements.

The frontend exchanges the OAuth code server-side using PKCE, then trades the Supabase proof for KheLEO's existing access/refresh session. The browser receives only the normal HttpOnly application session cookie; provider tokens must not be logged, returned to client JavaScript or placed in URLs. No database migration or government-ID verification bypass is introduced.

Configuration uses the existing SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY variables. Configure the GitHub client ID/secret in Supabase, not in this repository. The GitHub app callback goes to Supabase; Supabase's app redirect goes to the deployed frontend's `/api/session/github/callback` route.

Validation: `pnpm exec ts-node test/github-auth.spec.ts` covers provider rejection, verified contact, role restrictions, collisions, concurrent first sign-in, account/identity revocation and input validation. The full `pnpm test` command includes these tests. A live provider sign-in remains a separate deployment gate and must not be inferred from fixtures.

During the 2026-12-17 recovery, both Render services were moved from an exhausted Upstash command allowance to authenticated private Render Free Key Value. Supabase PostgreSQL records were not moved. The free Key Value instance has no disk persistence; sessions/jobs can be lost on restart, and old Upstash jobs were not migrated. Persistent queue hosting is required before relying on this environment for operational competitions.
