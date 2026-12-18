# SMG fork of Cap

This is Solo Media Group's fork of [CapSoftware/Cap](https://github.com/CapSoftware/Cap), licensed under AGPLv3 like upstream. We run it self-hosted for internal use only. Nothing here is sold or offered as a service.

Our goal is to stay current with upstream and carry as few patches as possible. Every change is built so it can go upstream as a pull request; once upstream merges it, we drop our copy.

## Branches

Full workflow: [smg/fork-workflow.md](smg/fork-workflow.md).

| Branch | Purpose | Rules |
| --- | --- | --- |
| `main` | Exact mirror of `CapSoftware/Cap:main` | Never commit here. Fast-forwarded from upstream by the sync bot only. |
| `smg` | `main` + our patches. Railway builds and deploys Cap Web from here. Default branch. | Changes land through PRs. Updated by merging `main`, never rebased. |
| `feat/<topic>` | One upstream-able improvement | Branched from `main` (not `smg`) so the same branch can open a PR against upstream. Merged into `smg` with a merge commit, never rebased afterwards. A ruleset blocks deleting `feat/*` branches, so merging into `smg` doesn't close the upstream PR. |
| `internal/<topic>` | One SMG-only change | Branched from `smg`, squash-merged into `smg`. Not `smg/<topic>`: git cannot hold `smg/…` next to a branch named `smg`. |

Flow for every improvement:

1. Branch `feat/<topic>` from an up-to-date `main`.
2. Put new behavior behind an environment variable or a self-hosting check, so upstream's hosted product is unaffected by default.
3. Open a PR into `smg` (merge commit) so we can use it before upstream reviews it.
4. Open the PR against `CapSoftware/Cap:main` from the same branch, following their conventions (Biome formatting, tests next to the change).
5. Address review with new commits. Merge `main` into it only when the maintainer reviews or comments on the PR, or GitHub reports a conflict (decided 2026-12-01, see "When we drop the fork"). When upstream merges it, the next sync brings the same commits and our copy disappears with no extra work.

## Weekly sync

The "SMG Cap Bot" GitHub App runs it every Friday at 22:00 UTC (18:00 in Caracas), while the repository variable `SMG_BOT_ENABLED` is `true`. Three workflows, all under that switch:

- **`SMG Sync`** (`smg-sync.yml`) fast-forwards `main` to `CapSoftware/Cap:main`, turns off any new upstream workflow and opens the sync PR into `smg`:
  - No new upstream commits: it exits green and writes nothing.
  - No migrations: auto-merge (merge commit) arms and the PR merges when `ci-ok` passes.
  - Migrations: `scripts/smg/lib/migration-sql.ts` reads the SQL. When every statement only adds schema (`CREATE TABLE`, `CREATE INDEX`, `ADD` of a column, index or constraint) and no existing migration changed, the bot adds `migrations-approved` and arms auto-merge. Anything else (`DROP`, `TRUNCATE`, `MODIFY`, `RENAME`, data changes, a new backfill script, an edited migration) gets `needs-human` and waits for a person.
  - Merge conflict: it opens an `upstream-conflict` + `needs-human` issue, or updates the open one, and opens no PR until it is closed.
- **`SMG Post-sync`** (`smg-post-sync.yml`) runs when a sync PR merges. It disables inherited workflows again and checks that Railway deploys that exact commit of Cap Web: when SMG CI passed on the push and Railway started no deployment, it deploys the commit with `serviceInstanceDeployV2`. Then it checks that `https://cap.solomediagroup.com/api/status` returns 200. A merge that touches nothing Railway watches is skipped by Railway on purpose and is not redeployed.
- **`SMG Upstream watch`** (`smg-upstream-watch.yml`) looks at our pull requests on `CapSoftware/Cap`: human comments, reviews and commits (bots and the dismissed `kim-ip2location` comment on #4158 are ignored), `CONFLICTING` branches, merges and closes, and the exit criteria in "When we drop the fork". It opens or updates an `upstream-watch` issue only when something changed.

Each run's summary page says what it did. Run any of them by hand from the Actions tab or with `gh workflow run <file> --repo Solomedia/cap`; `smg-sync.yml` and `smg-upstream-watch.yml` take a `dry_run` input.

To pause the bot, set `SMG_BOT_ENABLED` to `false`, then run the same script by hand from a clone with `origin` = `Solomedia/cap` and `upstream` = `CapSoftware/Cap`:

```bash
GH_TOKEN=$(gh auth token) bun scripts/smg/sync.ts --repo Solomedia/cap --dry-run
GH_TOKEN=$(gh auth token) bun scripts/smg/sync.ts --repo Solomedia/cap
```

The first command only prints what would happen. It uses a temporary worktree, so your checkout and branch are not touched. `scripts/smg/sync.ts` exists only on `smg`, so run it from a checkout or worktree of `smg`.

To resolve a conflict, work on the `sync/upstream-*` branch the issue names, open the PR into `smg` with `Closes #<issue>`, and merge it with a merge commit. A new upstream workflow is only disabled once GitHub has registered it; if one runs on the fork, disable it with `gh workflow disable <file> --repo Solomedia/cap`.

## Deploys and Railway config

Cap Web's Railway settings live in [`.railway/railway.ts`](.railway/railway.ts) as Railway Infrastructure as Code (not the deprecated `railway.json`). It is a partial that owns only Cap Web; MySQL, Cap Media Server, Cap Loom Importer and `cap-admin-library-sync` stay in the dashboard. Variables and secrets are not in the file: they stay in Railway.

- **Config changes** go through a PR that touches `.railway/`. `SMG Railway plan` comments the plan on the PR; merging applies that exact plan (`SMG Railway apply`). Preview locally with `railway config plan` from a linked checkout.
- **Code changes** deploy when they reach `smg`. Railway builds `smg/web.Dockerfile` from `smg` and waits for the `SMG CI` run on that push ("Wait for CI"): if it fails, that commit is not deployed. Railway has started no deployment at all for a sync merge three times (2026-11-13, 2026-11-19 and 2026-12-01). `SMG Post-sync` now checks every merged sync and deploys the commit itself with the GraphQL mutation `serviceInstanceDeployV2(serviceId, environmentId, commitSha)` when Railway missed it. For any other merge, check by hand that a Cap Web deployment shows up, or run `smg-post-sync.yml` with the commit.
- **`smg/web.Dockerfile`** is `apps/web/Dockerfile` without the `# syntax=` line (Railway rejects external Dockerfile frontends) and with the cache mount ids Railway requires (`s/<service id>-<path>`); we don't patch upstream's file. When a sync changes upstream's Dockerfile, the `scripts` check fails until you run `bun scripts/smg/railway-dockerfile.ts --write` on the sync branch and commit the result.
- **View locations** come from DB-IP City Lite (free, CC BY 4.0, attribution: "IP Geolocation by [DB-IP](https://db-ip.com)"). The generator adds a `geoip` stage to `smg/web.Dockerfile` that downloads the current month's file on every build and sets `CAP_GEOIP_DATABASE_PATH` (read by `feat/self-hosted-geoip`). A failed download doesn't fail the build; views just have no country or city until the next deploy, and the build log says so.
- **Migrations** run when Cap Web starts, and a rollback doesn't undo them. That is why a PR that adds one needs the `migrations-approved` label, given after reading the migration SQL. MySQL has Railway's automatic backups and point-in-time recovery, so no manual dump is taken first; if a migration goes wrong, restore from those.
- **Cap Media Server** runs upstream's official image, `ghcr.io/capsoftware/cap-media-server:latest`, which upstream publishes on every push to `main`. Railway's image auto-updates redeploy it when that tag moves, only in the nightly window (02:00 to 06:00 UTC, every day), with 300 s of draining so in-flight jobs can finish. To roll back, redeploy an earlier deployment. Cap Loom Importer stays pinned by digest, since the Loom import is over.
- **To pause deploys**, turn off the GitHub autodeploy on Cap Web in Railway. To roll back, redeploy an earlier deployment from the Railway dashboard.

## Patch ledger

What we carry on top of upstream. `git log --first-parent --oneline main..smg` is the source of truth; this table is the readable view.

| Branch | Type | Upstream PR | State | Upstream files touched |
| --- | --- | --- | --- | --- |
| `feat/preview-og-fallback-relative-redirect` | A | [CapSoftware/Cap#3963](https://github.com/CapSoftware/Cap/pull/3963) | In smg ([#10](https://github.com/Solomedia/cap/pull/10)), PR open upstream | `apps/web/app/api/video/preview/route.ts` |
| `feat/share-unfurl-ai-summary` | A | Not opened (improvement, not a fix; propose later if wanted) | In smg ([#11](https://github.com/Solomedia/cap/pull/11)) | `apps/web/app/s/[videoId]/page.tsx`, `apps/web/lib/share-video-metadata.ts` |
| `feat/google-account-linking` | A | [CapSoftware/Cap#3964](https://github.com/CapSoftware/Cap/pull/3964) | In smg ([#12](https://github.com/Solomedia/cap/pull/12)), PR open upstream | `packages/database/auth/auth-options.ts`, `apps/web/app/(org)/login/form.tsx` |
| `feat/self-hosted-geoip` | A | [CapSoftware/Cap#4158](https://github.com/CapSoftware/Cap/pull/4158) | In smg ([#21](https://github.com/Solomedia/cap/pull/21), [#23](https://github.com/Solomedia/cap/pull/23)), PR open upstream | `apps/web/app/api/analytics/track/route.ts`, `apps/web/app/api/mobile/[...route]/route.ts`, `packages/env/server.ts`, `apps/web/package.json`, `bun.lock`, `README.md` |
| `feat/lp-loom-dynamic` | A | [CapSoftware/Cap#5899](https://github.com/CapSoftware/Cap/pull/5899) | In smg (with the 2026-12-18 sync, [#39](https://github.com/Solomedia/cap/pull/39)), PR open upstream. Dropped as soon as upstream merges the PR or ships its own fix (take upstream's version) | `apps/web/app/(site)/lp/loom/page.tsx` |
| `internal/transcript-backfill` | B | Not opened (operator route for our imported backlog) | In smg ([#26](https://github.com/Solomedia/cap/pull/26)) | None: new files only (`apps/web/app/api/internal/transcripts/backfill/route.ts`, `apps/web/lib/transcript-backfill.ts`, its unit test) |

Type A: upstream-able (`feat/*`). Type B: SMG-only (`internal/*`). States: `In smg`, `PR open`, `Merged upstream`, `Rejected upstream → SMG-only`, `Closed stale upstream`.

Dropped: `feat/members-table-search` (2026-11-13). Upstream rewrote the members card with its own name and email search, so the 2026-11-13 sync takes upstream's version and [CapSoftware/Cap#3919](https://github.com/CapSoftware/Cap/pull/3919) was closed. The role and status filters and column sorting went with it.

## When we drop the fork

The fork exists to carry fixes upstream hasn't merged yet. Once what we carry weighs little next to the cost of keeping it (the weekly sync, its conflicts, our own CI and deploys), we stop running our build:

- Cap Web goes back to upstream's official image (`ghcr.io/capsoftware/cap-web:latest`) with Railway image auto-updates in the nightly window, like Cap Media Server.
- `Solomedia/cap` stays only to send non-urgent fixes upstream as PRs, which we can wait for.

Measured on 2026-11-19, two things keep it today:

- **Patches we can't lose yet:** Google account linking ([CapSoftware/Cap#3964](https://github.com/CapSoftware/Cap/pull/3964)), without which accounts imported from Loom can't sign in with Google, and the preview OG fix ([CapSoftware/Cap#3963](https://github.com/CapSoftware/Cap/pull/3963)), without which Slack previews break on our domain. GeoIP view locations and the AI summary in link previews are nice to have; the transcript backfill route has done its job.
- **Upstream publishes `cap-web` by hand:** `docker-build-web.yml` is `workflow_dispatch` only. Recent builds were 2026-06-30, 07-16, 09-07, 11-04 and 11-16, so on the official image updates arrive with gaps of up to two months.

Revisit at each sync. Drop the fork when #3964 and #3963 are merged upstream (or no longer needed) and the official image is published often enough to rely on.

**Update 2026-12-01:** none of our six open upstream PRs has had a maintainer review or comment since 2026-11-23, so we treat the fork as long-term and stop refreshing those branches every week. A branch gets `main` merged into it only when the maintainer engages with its PR or GitHub reports a conflict. If upstream closes one as stale, its change stays in `smg` and only its ledger state changes. On #3964: it stops mattering once every account without a linked Google login signs in with Google once while we run the fork (13 accounts on 2026-12-01). #3963 has no workaround.

## Scope

Only the server side: `apps/web`, `apps/media-server` and shared `packages/*`. The desktop app, CLI and Chrome extension stay on the official builds.

## How upstream reviews contributions

Measured on 2026-11-06 from the last ~3,000 pull requests.

- Very active: about 550 internal pull requests merged in the last three months. One maintainer (`richiemcilroy`) merges every pull request.
- External pull requests since August 2026: 74% merged, median 24 hours to merge. In the web and self-hosting scope (`web`, `web-backend`, `media-server`, `loom`, `storage`): 85% merged, median 28 hours.
- A new contributor's first pull request: 57% merged, median about 3.5 days.
- Gates: a Greptile review must reach 5/5 before merge, and CI on a first-time contributor's pull request waits for maintainer approval.
- Stale sweeps: pull requests that fall behind `main` are closed as stale after about a month ("reopen against current main"). This is how both pull requests for [#1993](https://github.com/CapSoftware/Cap/issues/1993) were closed. Since 2026-12-01 we accept that risk for our own pull requests (see "When we drop the fork").
- Some issues carry bounties (`💎 Bounty`, `$30` to `$500` labels).

What this means for us: send small pull requests, one concern each, with tests. Answer Greptile the same day, and rebase until merged. Main moves by hundreds of pull requests a month, so every patch we carry in `smg` costs rebase work. Carry as few as possible.

## Improvement roadmap

Found while migrating our Loom workspace to a self-hosted Cap instance. Checked against upstream issues and pull requests on 2026-11-06.

| # | Improvement | Why | Upstream state | Decision |
| --- | --- | --- | --- | --- |
| 1 | Loom link map: export Loom URL to Cap URL | Old `loom.com` links in tickets and PRs stop working once Loom is cancelled. We can't redirect Loom's domain, so we rewrite the links. | Nothing open. The `imported_videos` table already keeps the Loom video id. | Internal script first (no patch). Propose an export button upstream later. |
| 2 | ~~Org admins can browse members' libraries~~ | Not wanted: upstream's default (admins only see their own caps and what is shared with them) is the right behavior. We only need it temporarily, to clean up personal or junk videos after the Loom migration. | — | Dropped. The `cap-admin-library-sync` function and its private space are temporary and get removed after the cleanup. |
| 3 | Transfer organization ownership | No way to move the owner role | Nothing open. Related: [#2741](https://github.com/CapSoftware/Cap/pull/2741) (single recording transfer, maintainer, open) and org-to-org content transfer (merged in July). | Open an issue first |
| 4 | `CAP_DISABLE_ORGANIZATION_CREATION` | Single-org self-hosted instances need to stop new orgs (UI, signup and API) | Nothing open | PR. Small, self-hosting only. |
| 5 | Hide storage integrations that are not configured | Google Drive "Connect" shows without Google credentials and fails | Nothing open | PR. Small. |
| 6 | Loom reassignment keeps sharing and spaces | Reassign made caps private and removed them from spaces | **Done upstream**: [#3097](https://github.com/CapSoftware/Cap/pull/3097) adds `/api/internal/loom-imports/backfill` with `keepSharing` | Dropped. Use the backfill endpoint. |
| 7 | Loom import into an organization folder | We ended up with one space per Loom folder | **Mostly done**: [#3097](https://github.com/CapSoftware/Cap/pull/3097) sets `folderId` and `shareFolderId` on imported caps. The CLI still only takes `--space`. | Use the backfill endpoint. A CLI `--folder` flag is optional. |
| 8 | Retry a failed Loom import with a different owner | A failed import couldn't be re-imported under another owner | Likely covered by [#3091](https://github.com/CapSoftware/Cap/pull/3091) and [#2331](https://github.com/CapSoftware/Cap/pull/2331) | Verify on our instance before doing anything |
| 9 | Skip Pro upsell onboarding steps when self-hosted | Self-hosted users already have every Pro feature | Nothing open | PR. Small. |
| 10a | `CAP_CHROME_EXTENSION_ID` in compose files | Extension login fails without it | Issue [#1993](https://github.com/CapSoftware/Cap/issues/1993) open. Pull requests [#1992](https://github.com/CapSoftware/Cap/pull/1992) and [#2035](https://github.com/CapSoftware/Cap/pull/2035) were closed as stale or duplicate, and the docs mention it since [#3521](https://github.com/CapSoftware/Cap/pull/3521). | One fresh PR against current `main` that credits #1992. First PR: lowest risk. |
| 10b | S3 checksum mode for non-AWS endpoints (R2) | R2 rejects presigned URLs carrying `x-amz-checksum-mode` | No code handles it. Related R2 issues: [#1684](https://github.com/CapSoftware/Cap/issues/1684), [#2384](https://github.com/CapSoftware/Cap/issues/2384). | PR with a repro |

Related upstream threads worth following:

- [#2384](https://github.com/CapSoftware/Cap/issues/2384): the official `cap-web` image is built by hand (`workflow_dispatch`), with gaps of up to two months (2026-09-07 to 2026-11-04).
- [#1996](https://github.com/CapSoftware/Cap/issues/1996): the compose files don't pass AI provider keys yet ([#2036](https://github.com/CapSoftware/Cap/pull/2036) closed as stale). It matters when we turn on transcription.
- [#3881](https://github.com/CapSoftware/Cap/pull/3881) (imports over 5 GB in parts) and [#3824](https://github.com/CapSoftware/Cap/pull/3824) (S3 signing without CloudFront): open fixes that affect our setup.

## Still to set up

Phase 0 (sync and CI) is live since 2026-11-08: [smg/plans/2026-11-08-fork-workflow-phase-0.md](smg/plans/2026-11-08-fork-workflow-phase-0.md). `smg` is the default branch, the rulesets are active (`ci-ok` is the required check on `smg`; `feat/*` branches can't be deleted), the `production` environment only accepts `smg`, and every inherited workflow is disabled. On 2026-11-09 the GHCR image pipeline was replaced by Railway building from GitHub, with its config in `.railway/railway.ts`. Cap Web runs our `smg` build since that day ([#7](https://github.com/Solomedia/cap/pull/7), [#8](https://github.com/Solomedia/cap/pull/8)); migration `0052_directory_sync` ran on that first deploy, after a MySQL backup. To go back to the official image, redeploy deployment `b11bf293` from the Railway dashboard (official `cap-web@sha256:e2dbc1e8…`).

The sync bot was set up on 2026-12-07: the "SMG Cap Bot" GitHub App (installed only on `Solomedia/cap`, a bypass actor on the default-branch and agent-branch rulesets but not on the `smg` ruleset, so `ci-ok` still gates every merge), its `SMG_BOT_APP_ID` and `SMG_BOT_PRIVATE_KEY` secrets, and the weekly workflows in "Weekly sync". `SMG_BOT_ENABLED=true` turns it on.

Left to do:

- **AI.** The Loom import finished on 2026-11-09 (25,465 imported, 203 failed). Add the AI variables to Cap Web in Railway.
