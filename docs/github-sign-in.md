> Player access now uses email/phone and an existing password. Supabase contact proof is optional for this path; supplied proofs are still validated. Public signup creates unverified athletes only. The GitHub notes below are retained for the previous recovery path.

# Supabase GitHub sign-in

`POST /api/v1/auth/github` accepts only `identityAccessToken` and requires a fresh Idempotency-Key. The service validates the token against the configured Supabase `/auth/v1/user` endpoint, then requires a confirmed email and a GitHub identity in the server-returned provider data. Caller-supplied email, role and identity claims are rejected by the DTO boundary.

A new subject is provisioned as ATHLETE, with government identity still UNVERIFIED and a randomly generated, hashed inaccessible credential so the legacy first-password binding path cannot claim the account. Subsequent sign-ins reuse the same subject/passport. Email collisions require a fresh GitHub proof, the existing KheLEO password and explicit consent before linking. Accounts without a verifiable password require maintainer recovery. Deactivated, recovery-blocked, revoked/duplicate identities and privileged roles cannot gain access through this route. Existing public staff accounts retain their role and their existing authorization requirements.

The frontend exchanges the OAuth code server-side using PKCE, then trades the Supabase proof for KheLEO's existing access/refresh session. The browser receives only the normal HttpOnly application session cookie; provider tokens must not be logged, returned to client JavaScript or placed in URLs. Migration 20261217000000_github_account_link adds a nullable unique github_subject UUID to users. Linking updates only that binding; existing account/passport IDs, password, role and government-ID status remain intact.

Configuration uses the existing SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY variables. Configure the GitHub client ID/secret in Supabase, not in this repository. The GitHub app callback goes to Supabase; Supabase's app redirect goes to the deployed frontend's `/api/session/github/callback` route.

Validation: `pnpm exec ts-node test/github-auth.spec.ts` covers provider rejection, verified contact, role restrictions, collisions, concurrent first sign-in, account/identity revocation and input validation. The full `pnpm test` command includes these tests. A live provider sign-in remains a separate deployment gate and must not be inferred from fixtures.

During the 2026-12-17 recovery, both Render services were moved from an exhausted Upstash command allowance to authenticated private Render Free Key Value. Supabase PostgreSQL records were not moved. The free Key Value instance has no disk persistence; sessions/jobs can be lost on restart, and old Upstash jobs were not migrated. Persistent queue hosting is required before relying on this environment for operational competitions.

## Existing-account linking

`POST /api/v1/auth/github/link` requires identityAccessToken, the existing password and confirmLink=true. The verified provider determines the email; callers cannot choose a target account. Null/invalid password hashes, changed account state, deactivated or recovery-blocked accounts, revoked/duplicate identities and privileged roles are rejected. A serializable transaction and unique subject index prevent reassignment of an already-bound identity. Every later GitHub sign-in rechecks the current account and identity status. The endpoint always enforces five attempts per five minutes through the existing rate limiter, even when optional rate limiting is disabled.

Deploy the backend first: its startup applies the additive migration before starting the API. The previous release can ignore the added nullable column. Do not rewrite user IDs, reset passwords or delete old accounts to resolve a collision.
