> **Repository split MVP:** This is the MIT-licensed release engine. The local
> onboarding UI and hosted-service configuration live in
> [merge2fly-app](https://github.com/desai-deep/merge2fly-app). See the
> [SDK and migration boundary](docs/core-app-boundary.md). Production-specific
> profiles mentioned below are now historical test fixtures; start from
> `profiles/example.yml` for self-hosting.

# merge4appstore

Automated iOS App Store deployment and release sync. Monitors TestFlight builds from Xcode Cloud, submits them for App Store review, and tags releases when they go live.

## What it does

1. **Deploy Check** - Monitors TestFlight for new builds from specific Xcode Cloud workflows, automatically submits them to App Store review, extracts release notes from merged GitHub PRs, and comments on PRs when builds are submitted or cancelled. A newer eligible production build always supersedes the build currently in review: merge4appstore withdraws the existing submission, waits for the version to become editable, selects the newer build, and resubmits it. Replacement does not depend on GitHub successfully attributing the commit to a PR.

2. **Release Sync** - Monitors App Store Connect for builds that went live (READY_FOR_SALE), expires beta-workflow builds for released versions, creates git tags (e.g., `v1.4-1400`), and comments on PRs when builds are released. Builds for the next unreleased version remain available in TestFlight.

3. **Closed PR Cleanup** - Expires TestFlight builds from feature branches after their PR is merged or closed against the configured beta branch. Builds from the beta or production branch and builds selected for an App Store version are always protected.

4. **Missed Trigger Recovery** - Optionally starts the configured production Xcode Cloud workflow when a merged production PR has no build run. Before starting a production branch build or submitting its binary, the service checks the commit of the live App Store version. It resolves the release tag (for example, `v1.8-360`) or looks up the exact App Store build ID if release sync has not tagged it yet. An already-live commit stays released even after Xcode Cloud removes its run history. If neither source can be verified, production work waits for a later check. Release sync can still create the missing tag.

5. **Managed Build Triggering** - Converts a provider-neutral build intent into
   an Xcode Cloud build, reusing an existing run for the same workflow and
   commit and refusing to duplicate an active run whose commit metadata is not
   available yet.

6. **Release PR Maintenance** - Creates or updates the configured beta-to-production
   pull request after branch pushes. Its body lists the merged pull requests in
   the release range rather than their individual commits.

7. **Automatic PR Rebasing** - Rebases every open pull request targeting the
   beta branch whenever that branch advances. Conflicted or otherwise
   non-updatable pull requests receive an automation comment and are skipped
   without blocking the rest.

## Features

- Direct App Store Connect API calls (no Fastlane/Ruby dependency)
- 10x faster than Fastlane-based solutions (~8s vs ~60s)
- Repository profiles can route deploy, sync, and cleanup to different App Store Connect apps
- Standard `prod`, `uat`, and `internal` app roles, with `prod` as the default
- Single combined script for both operations

## How It Works

```
Xcode Cloud                          Your VPS
┌─────────────────┐                  ┌─────────────────────────┐
│ Build Workflow  │                  │  merge4appstore (cron)  │
│ "Publish to     │──► TestFlight ──►│                         │
│  App Store"     │                  │  1. Check new builds    │
└─────────────────┘                  │  2. Find merged PR      │
                                     │  3. Extract release notes│
                                     │  4. Submit for review   │
                                     │  5. Tag when live       │
                                     │  6. Comment on PR       │
                                     └─────────────────────────┘
```

## Setup

### 1. Install

```bash
git clone https://github.com/desai-deep/merge4appstore.git
cd merge4appstore
nvm install
nvm use
npm install
```

### 2. Configure

Copy `.env.example` to `.env` and add the shared App Store Connect and GitHub credentials:

```bash
cp .env.example .env
```

Edit `profiles/example.yml` with your repository, Apple app and workflow identifiers before running it:

```bash
node index.js --profile profiles/example.yml
```

When a profile is supplied, `.env` is optional if the required shared
credentials are already injected into the process environment, as they are in
GitHub Actions or another secret-aware runner.

GitHub App credentials can be kept in the same private webhook environment as
the receiver secrets. Runtime commands load that file only when its absolute
path is supplied explicitly:

```bash
MERGE4APPSTORE_ENV=/srv/merge4appstore/.env \
MERGE4APPSTORE_WEBHOOK_ENV=/srv/merge4appstore.state/current-webhook.env \
node index.js --profile profiles/example.yml
```

The encoded webhook file always contains the four original receiver/build secrets.
Additional app tokens named `MERGE4APPSTORE_BUILD_TOKEN_<UPPERCASE_SLUG>` are
preserved by the writer and accepted by the private environment loader. The
optional GitHub App authentication group is
`GITHUB_APP_ID` plus `GITHUB_APP_PRIVATE_KEY_BASE64`; set both or neither.
`GITHUB_INSTALLATION_ID` is an optional fast path once that pair is present.
The optional App-webhook cutover group is `GITHUB_APP_WEBHOOK_SECRET`,
`GITHUB_APP_WEBHOOK_MODE`, and `GITHUB_CLASSIC_WEBHOOKS_ENABLED`; it is also
all-or-none. The only safe combinations are `shadow` with classic webhooks
enabled and `managed` with classic webhooks disabled. The environment writer
validates these groups and writes only to an existing absolute regular file:

```bash
install -m 600 /dev/null /srv/merge4appstore/.webhook.env
# Populate the documented values through a secret-aware shell or password
# manager, then serialize them without putting values on the command line.
node scripts/write-webhook-env.js /srv/merge4appstore/.webhook.env
```

For a local demo without credentials, run `npm run demo:github-app`. It sends
synthetic signed events through the real loopback HTTP receiver in shadow mode,
checks beta-build routing, duplicate detection, and invalid-signature rejection,
then exits. It uses memory-only state and dispatches no build or release jobs.
This demonstrates webhook handling; it does not verify live GitHub authentication.

To validate App installation access without exposing a token, use the same
explicit file paths:

```bash
MERGE4APPSTORE_ENV=/srv/merge4appstore/.env \
MERGE4APPSTORE_WEBHOOK_ENV=/srv/merge4appstore.state/current-webhook.env \
npm run verify:github-app -- desai-deep/runningorder-ios --full
```

Each repository profile has a required `prod` app and may add `uat` and
`internal` apps. Every automation can select an app role; omitted selections
default to `prod`. This keeps the common single-app case terse while allowing a
repository such as Running Order to deploy from its production app and clean up
PR builds from its separate UAT app.

Cleanup must name an exact workflow. That prevents a cleanup job from expiring
beta or production builds when one App Store Connect app serves several roles.

```yaml
version: 1
instance: example-ios

repository:
  owner: example
  name: example-ios
  production_branch: main
  beta_branch: develop

versioning:
  initial_version: "1.1"

ci:
  version:
    token_env: MERGE4APPSTORE_BUILD_TOKEN_EXAMPLE_IOS

release_pull_request: true # optional; maintained centrally after branch pushes
auto_rebase_pull_requests: true # optional; defaults to false

metadata: # optional
  path: AppStore

apps:
  prod:
    app_id: "123456789"
    bundle_id: com.example.app
    name: Example
    workflows:
      pull_requests: PR-WORKFLOW-ID
      production: PROD-WORKFLOW-ID

  internal: # optional; `uat` is also supported
    app_id: "987654321"
    bundle_id: com.example.app.internal
    name: Example Internal
    workflows:
      pull_requests: INTERNAL-PR-WORKFLOW-ID

automation:
  deploy:
    workflow: production # app defaults to prod
  sync: true             # boolean shorthand, also defaults to prod
  expire:
    app: internal
    workflow: pull_requests

build:
  provider: xcode_cloud
  trigger_mode: managed # opt in to webhook-managed starts; default is native
  purposes:
    pull_request:
      app: internal
      workflow: pull_requests
      trigger_mode: managed # requires Xcode Cloud's Manual Start PR option
      include_commits: true  # default for pull-request builds
    beta:
      workflow: beta
      include_commits: false # default for beta and production builds
    production:
      workflow: production
```

An automation may also set `app_id`, `bundle_id`, or `app_name` directly as an
override. Prefer app roles when several values travel together.

### Onboard an existing app locally

The onboarding CLI discovers an **existing iOS App Store Connect app** and its
Xcode Cloud workflows, verifies the GitHub branches and workflow repository,
and creates a local setup bundle. Use existing shared Apple credentials and
GitHub App authentication, or your local `gh auth` session. It does not create
an Apple app, configure signing, start builds, submit releases, or change hooks.

```bash
npm run onboard -- --repo example/existing-ios --bundle-id com.example.app
```

On a terminal, the CLI prompts for missing repository/bundle ID, workflow
mapping, and initial marketing version. For scripts, provide explicit values:

```bash
npm run onboard -- \
  --repo example/existing-ios \
  --bundle-id com.example.app \
  --initial-version 2.10 \
  --production-workflow PROD-WORKFLOW-ID \
  --beta-workflow BETA-WORKFLOW-ID \
  --pr-workflow PR-WORKFLOW-ID \
  --production-branch main \
  --beta-branch develop \
  --service-url https://example.com/merge4appstore \
  --dry-run
```

Remove `--dry-run` to write `.merge4appstore-onboarding/<instance>/`:

- `profile.yml`: validated profile with immutable GitHub repository ID and exact
  app/workflow mappings. Native build triggers remain selected. Deploy, sync,
  expiry, release PRs, rebasing, and metadata management start disabled.
- `secrets.env`: a fresh per-app build token, mode `0600`, ignored by Git. This
  is a **partial addition** to the server environment, not a replacement file;
  preserve its existing shared webhook and provider credentials.
- `fetch-version.sh`: requires HTTPS at runtime, restricts curl transport to HTTPS,
  and fetches and validates the marketing version. Integrate
  it with the app's existing `ci_post_clone.sh` and version-setting method.
- `README.md`: steps to install the profile/token on the service, connect hooks,
  integrate CI, verify a native build, and enable individual automations.

`--output` selects a new bundle directory. Existing directories and symlinks
are refused so reruns cannot rotate tokens accidentally. Existing profiles for
the same repository or instance are refused; edit that profile instead.
`--env` selects a shared credential file (default `.env` in the current working
directory). `MERGE4APPSTORE_WEBHOOK_ENV` can explicitly select the server's
private GitHub App credential file. `--help` lists all options. After installing
this package, the same command is available as `merge4appstore onboard`.

The CLI lists existing iOS store versions and requires an explicit initial
version; a seed below an observed store version is rejected. Compare the seed
with the app project's version, TestFlight builds, and any in-flight review.
The current profile format seeds production and development with one value;
this command does not import separate in-flight version state. Verify the
service's version responses before switching an existing CI adapter.

This first flow maps one production app with optional beta/PR workflows. Add
separate `uat` or `internal` apps through the existing profile format. Managed
trigger cutover and server provisioning remain explicit configuration steps.
Apple discovery uses the documented [app Xcode Cloud product](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-ciproduct),
[product workflows](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-ciproducts-_id_-workflows),
and [app store versions](https://developer.apple.com/documentation/appstoreconnectapi/get-v1-apps-_id_-appstoreversions)
read endpoints.

### Repository-managed App Store metadata

An app repository may opt in by declaring a `metadata.path` directory in its
profile. Its filesystem is loaded from the current production-branch head
immediately before submission, so metadata can be corrected and retried without
producing another binary. No manifest file is required.

```text
AppStore/
├── copyright.txt
├── name.txt                    # default app localization
├── subtitle.txt
├── privacy_policy_url.txt
├── description.txt
├── screenshots/               # default app localization
│   └── 01-iphone-home.png
├── review/
│   ├── contact_first_name.txt
│   ├── contact_last_name.txt
│   ├── contact_phone.txt
│   ├── contact_email.txt
│   ├── notes.txt
│   ├── demo_account_name.txt
│   └── demo_account_password.txt
├── en-US/
│   ├── keywords.txt
│   ├── marketing_url.txt
│   ├── promotional_text.txt
│   ├── support_url.txt
│   ├── whats_new.txt
│   ├── screenshots/
│   │   ├── 01-iphone-home.png
│   │   ├── 02-iphone-player.png
│   │   ├── 01-ipad-library.png
│   │   └── APP_APPLE_TV/       # optional explicit override
│   │       └── 01-tv-home.png
│   └── previews/
│       └── IPHONE_65/
│           ├── 01-overview.mov
│           └── 02-playback.mp4
└── de-DE/
    └── description.txt
```

The filesystem supports these release-editable text fields:

| Scope | Files | App Store Connect fields |
| --- | --- | --- |
| Localized App Info | `[<locale>/]name.txt`, `[<locale>/]subtitle.txt`, `[<locale>/]privacy_policy_url.txt`, `[<locale>/]privacy_choices_url.txt`, `[<locale>/]privacy_policy_text.txt` | App name, subtitle, privacy-policy URL, privacy-choices URL, privacy-policy text |
| Localized version | `[<locale>/]description.txt`, `[<locale>/]keywords.txt`, `[<locale>/]marketing_url.txt`, `[<locale>/]promotional_text.txt`, `[<locale>/]support_url.txt`, `[<locale>/]whats_new.txt` | Description, keywords, marketing URL, promotional text, support URL, release notes |
| Version | `copyright.txt` | Copyright for this App Store version |
| App Review | `review/contact_first_name.txt`, `review/contact_last_name.txt`, `review/contact_phone.txt`, `review/contact_email.txt`, `review/notes.txt`, `review/demo_account_name.txt`, `review/demo_account_password.txt` | Review contact, notes, and optional demo credentials |

`name.txt` is required only when adding a new App Info locale; existing locales
may update any subset. Supplying either demo-credential file also reconciles
Apple's “sign-in required” flag when a nonempty credential is supplied. To
remove demo access, commit both credential files as empty files. Credentials
are stored as plaintext in Git, so use this only in a private repository with
appropriately restricted access. When creating App Review information for the
first time, all four contact files are required.

Localized text and media may be placed directly under `AppStore/`; those files
target the app's primary locale reported by App Store Connect. Locale folders
remain optional explicit overrides. If both forms manage the same field or
media set, the explicit locale folder wins.

Management is explicitly opt-in at every level:

- An omitted locale, text file, screenshot directory, or preview directory is
  left unchanged in App Store Connect.
- A present text file updates only that field. An empty file clears it.
- Screenshots may be placed directly in `<locale>/screenshots`. PNG and JPEG
  pixel dimensions select Apple's display type automatically, in portrait or
  landscape. Files are grouped by inferred type and ordered alphabetically, so
  use prefixes such as `01-`, `02-`, and `03-`.
- Explicit `<locale>/screenshots/<APPLE_DISPLAY_TYPE>/` directories remain
  available as an override for ambiguous or newly introduced dimensions. The
  directory must use Apple's `APP_...` display-type form; values are forwarded
  to App Store Connect so newly introduced Apple types do not require a
  merge4appstore release. Flat and explicit assets may coexist and are combined
  into the selected set.
- A present display-type directory is authoritative for that locale and type:
  files are uploaded or removed to match the repository. An inferred flat set
  is authoritative whenever at least one flat image resolves to that type.
- Git cannot track an empty directory. To clear a managed screenshot or preview
  set, leave a `.gitkeep` file in that display-type directory.
- Screenshots support PNG and JPEG. A flat image with unknown or ambiguous
  dimensions fails safely and names the explicit directory it needs. App
  Preview videos support MOV, MP4, and M4V and always require an explicit
  `<locale>/previews/<APPLE_PREVIEW_TYPE>/` directory; a misplaced flat preview
  fails with a clear error. App Store Connect still validates Apple's size,
  codec, duration, and device requirements during processing.

If `en-US/whats_new.txt` exists, it replaces the usual release-PR-title notes
for that submission. Other locales and omitted `whats_new` fields retain their
normal behavior.

A production push containing only files in the configured metadata directory
runs deployment reconciliation directly instead of starting Xcode Cloud. Mixed
code and metadata pushes still use the normal production build path. GitHub
webhook payloads that might have a truncated commit list also fall back to a
build, avoiding an unsafe metadata-only classification. The metadata webhook
sets a one-job reconciliation intent that retries the selected binary after a
metadata rejection and skips missed-build recovery. For a manual retry, run
`RECONCILE_METADATA=true node index.js deploy --profile profiles/example.yml`.

### 3. Run

```bash
# Run both operations (deploy + sync)
node index.js

# Run only deployment check
node index.js deploy

# Run only release sync
node index.js sync

# Expire TestFlight builds from branches merged to the beta branch
node index.js expire

# Start or reuse a configured build for an immutable GitHub event intent
BUILD_PURPOSE=pull_request \
BUILD_BRANCH=feature/example \
BUILD_COMMIT_SHA=abcdef1234567890 \
BUILD_SOURCE_DELIVERY_ID=github-delivery-id \
node index.js trigger --profile profiles/example.yml

# Refresh App Store notes for the matching submitted release
BUILD_COMMIT_SHA=abcdef1234567890abcdef1234567890abcdef12 \
BUILD_PULL_REQUEST=65 \
node index.js release-notes --profile profiles/example.yml

# Run one repository profile
node index.js --profile profiles/example.yml
node index.js deploy --profile profiles/example.yml

# Dry run modes
DRY_RUN=true node index.js
DRY_RUN=true node index.js deploy
DRY_RUN=true node index.js sync
DRY_RUN=true node index.js expire
```

Set `BUILD_WAIT_FOR_COMPLETION=true` for a credentialed smoke test that should
remain active until the provider reports success or failure.

Or use npm scripts:

```bash
npm start              # Run both
npm run deploy         # Deploy only
npm run sync           # Sync only
npm run start:dry      # Dry run both
npm run deploy:dry     # Dry run deploy
npm run sync:dry       # Dry run sync
npm run expire         # Expire merged feature-branch builds
npm run expire:dry     # Preview merged feature-branch expiry
npm run trigger        # Start/reuse the configured build purpose
npm run trigger:dry    # Resolve a build intent without starting it
```

`trigger` is an explicit API/CLI operation in this change. A webhook listener
can call the same provider-neutral path. `native` (the default) leaves starts to
the provider and enqueues no API start. `shadow` evaluates the webhook intent in
dry-run mode without starting anything. Use `managed` only after all native
automatic triggers have been removed. A direct non-dry `trigger` is rejected
for `native` and is always forced to dry-run for `shadow`.

Xcode Cloud is a special case for pull-request builds. Apple rejects API-started
PR builds when the workflow is deactivated or its enabled start conditions do
not allow that PR. For fully managed operation, replace the automatic **Pull
Request Changes** condition with **Manual Start**, enable its **Pull Request**
option, and select the allowed source and target branches. This keeps the
workflow API-startable without Apple also reacting directly to Git events.
Branch-based beta and production workflows use **Manual Start - Branch**.
Pull-request workflows use **Manual Start - Branch, Pull Request**. For an open
PR from the workflow repository, the managed trigger can build the source branch
when Apple has yet to index the PR or rejects a PR start with HTTP 409. The
trigger retains the GitHub PR identity for duplicate detection and alert recovery.
The preparation endpoint recovers the open PR by commit. Fork PRs require an
Apple PR relationship. The trigger retries missing sources and propagates API
lookup errors.

### 4. Schedule (cron)

```bash
# Reconcile deploy/release state every 15 minutes; stagger each repository
2,17,32,47 * * * * umask 077; cd /srv/merge4appstore.state/current && PATH='/absolute/node/bin:/absolute/gh/bin:/absolute/git/bin:/absolute/flock/bin:/absolute/logrotate/bin:/usr/bin:/bin' MERGE4APPSTORE_ENV=/srv/merge4appstore/.env MERGE4APPSTORE_WEBHOOK_ENV=/srv/merge4appstore.state/current-webhook.env MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state DRY_RUN=false RECONCILE_METADATA=false /absolute/node/bin/node index.js --profile profiles/example.yml reconcile >> /srv/merge4appstore.state/logs/cron.log 2>&1
# Daily recovery for missed events; use a different slot for each repository
11 3 * * * umask 077; cd /srv/merge4appstore.state/current && PATH='/absolute/node/bin:/absolute/gh/bin:/absolute/git/bin:/absolute/flock/bin:/absolute/logrotate/bin:/usr/bin:/bin' MERGE4APPSTORE_ENV=/srv/merge4appstore/.env MERGE4APPSTORE_WEBHOOK_ENV=/srv/merge4appstore.state/current-webhook.env MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state DRY_RUN=false RECONCILE_METADATA=false MERGE4APPSTORE_LOCK_WAIT_MS=600000 BUILD_RUN_ID= BUILD_BRANCH= BUILD_PULL_REQUEST= /absolute/timeout/bin/timeout --signal=TERM --kill-after=30s 1200s /absolute/node/bin/node index.js --profile profiles/example.yml expire >> /srv/merge4appstore.state/logs/cron.log 2>&1
```

Every CLI, cron, and webhook process for the same installation must use the
same absolute `MERGE4APPSTORE_STATE_DIR`. This makes repository locks, delivery
deduplication, mirror data, and logs independent of the deployed release.
Process locks are kernel-held and disappear with their owner: Linux uses GNU
`flock`, macOS uses `lockf`, and both keep mode-`0600` lock files below a private
mode-`0700` directory. Windows uses an exclusive named pipe. Other operating
systems are rejected instead of falling back to an unsafe stale lock file.

Cron is the reconciliation fallback. `reconcile` runs deployment and release
sync (including published-beta cleanup), but **not** closed-PR expiry. Use a
separate daily `expire` command with the same environment, profile and log path.
The compatibility deployer installs staggered 15-minute `reconcile` jobs and
one daily `expire` per profile (starting at 03:11 in the VPS timezone). Daily
expiry waits up to ten minutes for a profile lock and has a twenty-minute
overall deadline; busy frequent reconciliation still skips immediately. Manual
`all` retains the full sweep for recovery and installations without webhooks.

Closing a PR queues expiry scoped to that PR. Successful PR build completion
queues exact-run expiry after upload readiness and notes, covering builds that
finish after their PR closes. Both paths recheck current GitHub state before
expiring anything; reopened/ambiguous PRs and App Store-selected builds stay.
GitHub API failures fail the job so durable delivery can retry.

A daily recovery sweep is still needed: the queue protects accepted deliveries,
but [GitHub does not automatically redeliver failed deliveries](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries).
It cannot recover an event that never reached this server. Apple's delayed or
missing build/source metadata and exhausted delivery retries also require
reconciliation. Retiring the sweep requires upstream delivery reconciliation
and coverage of those states, not just durable local receipt storage. App Store
release-state changes also still need the release-sync poll.

The primary event path is `npm run webhooks`, exposed behind HTTPS:

- `POST /webhooks/github/:instance` verifies GitHub's raw-body HMAC SHA-256
  signature and handles PR open/update/close plus beta and production pushes.
- `POST /webhooks/github-app` verifies the GitHub App webhook secret and routes
  an installation delivery by the configured immutable repository ID.
- `POST /webhooks/xcode-cloud/:instance/:token` accepts Xcode Cloud build
  lifecycle events. Because Apple doesn't document a signing header for these
  events, use a high-entropy URL token and never store it in profile YAML.
- `GET /health` reports the configured instances without exposing secrets.

The listener returns `202` only after the delivery intent is fsynced below
`MERGE4APPSTORE_STATE_DIR/deliveries`. Workers resume pending receipts after a
crash, retain their job cursor so completed steps are not repeated, and move a
delivery to the failed queue after the bounded attempt limit. `/health` keeps
`ok: true` when the service can accept work and sets `degraded: true` plus the
pending/failed/corrupt counts and oldest pending age when operator recovery is
needed. A receipt pending for 15 minutes, a durable migration gate, or a stale
incomplete deployment transaction makes health degraded; unreadable runtime
state makes the endpoint return `503`. Each spawned job also has a 20-minute
hard deadline; on expiry the worker terminates its entire process group, records
the attempt as failed, and lets the durable retry/dead-letter policy take over.
Presigned App Store screenshot and preview uploads have their own five-minute
request deadline, so a stalled upload cannot consume that whole job window.

Every authenticated GitHub and Xcode Cloud webhook request also emits one
single-line JSON `webhook_received` record to `webhook-out.log`. The record is
limited to delivery/event identity, repository refs or pull request identity,
Xcode Cloud workflow/run state, the selected jobs, and whether the delivery was
accepted, deferred, or deduplicated. It never includes request bodies, URL
tokens, signatures, authorization headers, or other credentials. Receipt
logging is best-effort and cannot reject or strand a durable delivery.

Each profile can select environment variable names without containing values:

```yaml
webhooks:
  github:
    secret_env: GH_WEBHOOK_SECRET
  xcode_cloud:
    token_env: XCODE_CLOUD_WEBHOOK_TOKEN
```

The VPS deployment starts the listener with PM2, configures the signed GitHub
hooks, and proxies it at `https://api.runningorder.app/merge4appstore/`. A
manual deployment can set `pause_cron: true` for an isolated webhook test.

The deployment workflow also exposes a constrained `reconcile_profile` choice
for an auditable one-off live reconciliation on the VPS. It defaults to `none`;
selecting a repository runs its deploy reconciliation only after the rollout and
health checks succeed. A normal main-branch deployment installs reconciliation
cron after the first-generation drain; a manual deployment can deliberately
leave the managed cron entries paused.

Webhook jobs for one repository are serialized. If cron or a manual command
already holds that repository's lock, a later job waits instead of being
reported as a successful no-op. The default wait is ten minutes and can be
overridden with `MERGE4APPSTORE_LOCK_WAIT_MS`; a timeout exits nonzero so the
incomplete operation remains visible.

### Webhook failure recovery

Managed build triggers report provider failures directly on the affected PR
using one updatable comment per workflow and PR. Branch triggers open or update
a GitHub issue per workflow and branch (when repository issues are enabled).
Missing or expired Apple agreements include Account Holder recovery steps;
other errors include the HTTP status when available and point to worker logs.
Raw provider exceptions are never copied into GitHub alerts.
Matching alerts must be authored by the active service credential and carry
the exact marker on their first line. Lookup paginates the full comment or
issue history, so copied markers and older alerts do not redirect recovery.
Durable alert records under `build-status` skip GitHub lookup for ordinary
successful triggers. Branch alerts retain their issue number for direct retry
and recovery lookup, with full-history discovery for an unrecorded alert.

Retries update the same alert. A later trigger that starts or finds a build for
the same source updates the PR comment or closes the issue. This confirms that
a build run exists, not that the build succeeded. Ambiguous active runs and
superseded intents do not clear alerts. Dry runs publish nothing. Alert
publication is best effort and logs a warning on failure, preserving the
original provider error and retry behavior. After fixing a blocker, retry the
managed trigger if delivery retries have exhausted.

The scheduled GitHub Actions health monitor opens or updates a marked issue if
the public endpoint is unreachable, reports `ok: false`, or has a degraded
delivery queue. Xcode Cloud failures for pull-request, beta, and production
workflows also open marked issues; an older completion can never overwrite a
newer status, and a newer successful build closes the alert. Deployment,
service-health, and Xcode Cloud failure issues are best-effort assigned to the
repository owner so GitHub can deliver an assignment notification. A failed
deployment's issue also records a bounded, sanitized public-health snapshot, which confirms
whether the previous release remained available after recovery. To inspect
durable failures on the VPS without changing the queue:

```bash
curl --fail-with-body https://api.runningorder.app/merge4appstore/health
cd /srv/merge4appstore.state/current
MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state npm run retry:deliveries
```

The inspection lists each failed receipt hash and opaque revision, repository
instance, unfinished job, cursor, attempt count, last error, and update time.
Review that output before retrying: a job can complete its external side effect
before its receipt cursor is durably advanced, so replaying it can repeat that
side effect. Requeue only the reviewed receipts whenever possible:

```bash
MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state \
  npm run retry:deliveries -- --receipt RECEIPT_HASH
```

Multiple `--receipt` options can be supplied. A deliberate full-backlog retry
also requires the exact count from the immediately preceding inspection, and
is refused if that count changes:

```bash
MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state \
  npm run retry:deliveries -- --all --confirm-count FAILED_COUNT
```

Requeueing resumes at the first unfinished job, resets its attempt counter, and
preserves the previous failure details in the receipt's recovery history.

If external evidence shows that a failed receipt's unfinished job already took
effect, or that the job is intentionally obsolete, retire that one explicitly
reviewed receipt instead of replaying it. Copy both its hash and opaque revision
from a fresh inspection. Retirement does not execute any jobs: it preserves the
intent, cursor, attempt count, last error, and recovery history in a dedicated
terminal tombstone with the operator's reason code, evidence reference, and
identity derived from `SUDO_USER`, then `USER`, then the numeric process UID.

```bash
MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state \
  npm run retry:deliveries -- \
  --retire RECEIPT_HASH \
  --revision INSPECTED_REVISION \
  --reason-code side-effect-confirmed \
  --reference "https://github.com/OWNER/REPOSITORY/actions/runs/RUN_ID"
```

Only one receipt can be retired per command. Reason codes are limited to 64
machine-readable characters, references to 500 characters, and the derived
operator identity to 128 characters. The operation is refused if the hash is
unavailable or corrupt, if its revision changed since inspection, or if any
required audit field is absent or over its bound. Treat it as an audited
acknowledgement, not a repair: the tombstone suppresses duplicate provider
deliveries indefinitely. A valid retired receipt does not degrade queue health,
while corruption or duplicate state involving a tombstone does.
Retired tombstones are never removed by `--quarantine-corrupt`; repair and
preserve a damaged tombstone rather than reopening its delivery to replay.
The retired-directory marker continues to deduplicate provider redelivery while
queue health reports the damaged audit payload.

For proxy failures, inspect the private sanitized upstream log and the rotation
contract. The JSON records contain only a request ID, method, response status,
upstream address/status/timings, total request time, and bytes sent. They never
contain a URI, query string, webhook token, header, body, client address,
referrer, or user agent; Nginx's location error log remains disabled because an
error can reproduce the token-bearing request line. All managed logs remain
inside the deployment-owned `0700` log directory. [Nginx assigns reopened log
files to its worker user](https://nginx.org/en/docs/control.html), so the
diagnostic log inode may have that owner; deployment still requires it to be a
regular, non-symlinked `0600` file that the deployment account can read and
rotate. App, cron, and rotation logs remain deployment-owned.

```bash
tail -n 50 /srv/merge4appstore.state/logs/nginx-upstream.log
logrotate --debug \
  --state /srv/merge4appstore.state/logrotate.state \
  /srv/merge4appstore.state/logrotate.conf
crontab -l | grep -F '# merge4appstore-logrotate'
```

If inspection exits `2`, corrupt receipts block all retry operations. Inspect
the preserved evidence and then quarantine it explicitly as a separate action:

```bash
MERGE4APPSTORE_STATE_DIR=/srv/merge4appstore.state \
  npm run retry:deliveries -- --quarantine-corrupt
```

After quarantine, use GitHub’s webhook delivery page to redeliver the original
GitHub event, or rerun the affected Xcode Cloud build. Receipt keys are stable,
so ordinary sender retries are deduplicated while a completed receipt is within
retention. The external alert closes on the next healthy scheduled check.

When `release_pull_request` is enabled, beta and production pushes also
reconcile the open pull request from `repository.beta_branch` to
`repository.production_branch`. The default title is “Bug fixes and performance
improvements”, the PR carries an `automated release` label so it stands out in
GitHub's pull-request list, and the default body limit is 100 merged pull
requests. Pull requests merged before the current production commit are omitted,
even when squash-style release history makes GitHub's branch comparison include
their commits again. A mapping can override either value:

```yaml
release_pull_request:
  title: Monthly release
  note_limit: 50
```

The GitHub token needs **Issues: Read and write** permission to create and apply
the label. If that permission is unavailable or GitHub temporarily rejects the
label write, release-PR creation and updates still succeed and the service logs
a warning; a later reconciliation retries the label.

With `auto_rebase_pull_requests: true`, production pushes also rebase the
configured beta branch onto production after starting production work, so hotfixes
reach development without
merging unfinished development changes into production. This works independently
of `release_pull_request`. An isolated checkout preserves merge topology and
pushes with an explicit force-with-lease; concurrent beta updates reject the
push and retry through the delivery queue. Conflicts leave the remote branch
unchanged and open or update a GitHub issue for manual resolution. Branch rules
must permit the automation to update the beta branch with rewritten history.
The resulting beta push runs the usual beta build and feature-PR rebases.
Production pushes already contained in beta do nothing. Dry runs check the
rebase locally without pushing or opening issues.

This policy and its GitHub writes live in merge4appstore; app repositories do
not need a release-PR workflow or checkout script.

Editing the title of a merged automated release PR triggers a best-effort
refresh of the matching submitted App Store version's English release notes.
The submitted build must resolve to that exact merge commit and PR, so editing
an older release cannot overwrite the current version. This refresh never
withdraws, rebuilds, or resubmits the version; it only attempts the metadata
update while App Store Connect still permits it. Repository-managed
`en-US/whats_new.txt` remains authoritative and is not replaced by the PR title.

### Test production builds before merging

Set `build.production_pr_builds: true` to choose builds by PR target. PRs targeting
any branch other than `repository.production_branch` use the `pull_request` workflow/app: configure your
internal-testing workflow there, with or without a separate UAT app. A PR to
`repository.production_branch`, including the automated release PR, uses the
managed `production` route and production marketing version. Point that route
at your public-testing workflow (for example, `workflow: beta`); the purpose
name does not require a workflow named production.
Beta-branch pushes also use the internal-testing route.
Retargeting queues a fresh build in the newly selected workflow even when the head
commit is unchanged. TestFlight PR notes start with the target branch. Production pushes reconcile
submission instead of starting another build.

Production uploads remain in TestFlight until their PR is merged. Submission
requires the exact merged PR head and an identical Git tree to current production,
so squash and merge commits can promote the already-tested binary. An open PR,
a superseded head, or merge-time conflict resolution with different contents
cannot be submitted. If the merged contents differ, build and test a new matching
candidate; the service does not silently promote the stale preview or rebuild it.
Once the approved production merge is already live, another build cannot be
submitted until a new merge approves new production contents. This also prevents
older beta builds from becoming new releases when the configured workflow changes.
The live build source must be verifiable. This gate also applies to scheduled reconciliation and completion callbacks,
regardless of missed-build recovery settings. Direct production commits need an
explicit matching build because this mode does not build on production pushes.

The workflow selected for the production route must upload App Store-eligible
builds to TestFlight, distribute them to the intended tester groups, and
match `automation.deploy`. Disable native push triggers on that workflow if
configured. The app-owned version adapter must select `productionVersion` for this public-
testing workflow, and `developmentVersion` for internal testing. Existing
profiles keep their previous routing until this setting is enabled. TestFlight testers may still need to select the resulting build in
App Store Connect, depending on the workflow's distribution post-actions.

### Pull-only Xcode versions

merge4appstore keeps the current marketing versions as small, durable state
under `MERGE4APPSTORE_STATE_DIR`. `versioning.initial_version` seeds a new
profile. A successful or subsequently observed App Review submission preserves
that version for production builds and advances pull-request and beta builds to
the next minor version. When the release is observed live, production advances
to the same next version. Repeated and out-of-order lifecycle observations are
idempotent and cannot move either version backwards.

Consumers fetch both versions from the authenticated endpoint:

```http
GET /v1/builds/versions/:instance
Authorization: Bearer <MERGE4APPSTORE_BUILD_TOKEN value>
```

```json
{
  "productionVersion": "1.4",
  "developmentVersion": "1.5"
}
```

Replace the authorization placeholder with the actual `MERGE4APPSTORE_BUILD_TOKEN`
secret configured for this profile; do not send the placeholder literally.

Both values come from one durable-state snapshot. The response includes an
`x-merge4appstore-generation` header. No workflow identifier is required and
unregistered workflows, including nightly tests, can fetch the same state.
The consumer chooses which version to apply: the iOS adapters select
`productionVersion` for their App Store publishing workflow and
`developmentVersion` for beta, pull-request, nightly, and other workflows.

The request reads only local durable state: it performs no GitHub, repository,
or App Store Connect request. Unknown profiles return `404`, invalid tokens
return `401`, and missing server tokens or unavailable state return `503`.
The service never guesses a version when state cannot be read safely.

Each app repository owns a post-clone adapter that validates both JSON fields,
selects a version, and applies it to its own project before generation.
merge4appstore never writes the version into the app repository. The adapter
needs `MERGE4APPSTORE_URL` and the secret `MERGE4APPSTORE_BUILD_TOKEN`;
`CI_WORKFLOW_ID` is used locally for selection and is not sent to the service.
No branch, commit, pull-request, repository, GitHub, or App Store Connect
credential is sent by the app script. TestFlight notes are published after
upload through the App Store Connect API, not generated by the adapter.

Deploy the service before merging the app migrations. For older checkouts,
`GET /v1/builds/version/:instance?workflow_id=<xcode-workflow-id>` remains
available with its existing plain-text response and workflow validation.
New consumers should use the plural `/versions` endpoint. The legacy endpoint
can be retired after all supported consumers have migrated.

TestFlight commit history uses a persistent, blobless bare Git mirror. The
mirror has no working tree and does not check out repository source files. It
downloads refs, commit objects, and tree metadata, while initial and refresh
fetches omit file-content blobs.

After every successful Xcode Cloud completion, the durable webhook delivery
resolves the exact uploaded build or builds from the completed run. It polls
for up to 15 minutes until Apple reports each upload as valid, generates the
notes centrally, and
creates or updates the English `betaBuildLocalization` through the App Store
Connect API. The just-uploaded build is excluded from published history so it
cannot become its own comparison baseline.

For pull-request builds, TestFlight notes contain every commit since the newest
earlier uploaded build from the same workflow whose commit is an ancestor of
the current head, followed by the current PR body. The commit heading identifies
that ancestor by marketing version and build number. The first build of a PR
keeps the PR body first, labels the commits as belonging to the pull request,
and falls back to all commits in that PR.
`build.purposes.<purpose>.include_commits` overrides
the default: `true` for `pull_request`, `false` for `beta` and `production`.
When a PR body is edited, the signed GitHub webhook refreshes the English
TestFlight localization for every active uploaded build of that PR commit; no
rebuild is required. Feature PRs refresh builds from the pull-request workflow.
The configured `develop`-to-`main` release PR refreshes builds from the beta
workflow for its head commit, using the contents of its `Release Notes` section.

External beta notes list merged PR titles without PR numbers. To add tester
instructions beneath a PR's title, include a `Test notes` section in that
feature PR's body:

```markdown
## Test notes
Verify playback resumes after receiving a phone call.
```

The heading is case-insensitive and supports Markdown levels `#` through
`######`. Instructions include nested subsections and end at the next heading
of the same or a higher level. Other PR sections are excluded. The release PR
collects these instructions when it is reconciled; PRs without test notes
contribute only their titles. Existing TestFlight notes change when refreshed
or published again.

## Self-hosted deployment

The core no longer automatically deploys our hosted service on pushes to main.
Run the CLI and webhook server using your own process supervisor and deployment
pipeline. Keep runtime state and credentials outside the checkout, configure
`MERGE4APPSTORE_STATE_DIR`, and start with `profiles/example.yml`.

`npm run bootstrap:deployment -- --domain hooks.example.com --environment production --output /tmp/merge4appstore-bootstrap`
generates a reviewable nginx and endpoint configuration bundle. See
[deployment bootstrap](docs/deployment-bootstrap.md) for prerequisites and the
[supported core/app boundary](docs/core-app-boundary.md) for migration details.
The compatibility helper `scripts/deploy-vps.sh` remains available; read its
requirements before using it on an existing host. Our historical deployment
workflow, profiles and service-specific guide now live in the private app repo.

## Environment Variables

### Required

| Variable | Description |
|----------|-------------|
| `APP_STORE_CONNECT_API_KEY_ID` | App Store Connect API Key ID |
| `APP_STORE_CONNECT_ISSUER_ID` | App Store Connect Issuer ID |
| `APP_STORE_CONNECT_API_KEY_CONTENT` | API private key (base64 encoded) |
| `GH_TOKEN` | GitHub PAT fallback; production deployment still requires it for branch-head smoke checks and classic repository-hook reconciliation |
App and repository values live in YAML profiles. The legacy environment-only
configuration remains supported; when no `--profile` is supplied it still
requires `APP_BUNDLE_ID`, `APP_NAME`, `GITHUB_REPO_OWNER`, and
`GITHUB_REPO_NAME`.

### Optional

| Variable | Description |
|----------|-------------|
| `APP_ID` | App Store Connect app ID (use if bundle ID matches multiple apps) |
| `XCODE_WORKFLOW_ID` | Xcode Cloud workflow ID to filter builds |
| `RECOVER_MISSED_XCODE_BUILDS` | Recover missed production-branch workflow triggers (default `false`) |
| `INSTANCE_NAME` | Unique lock/log basename for this app profile |
| `PRODUCTION_BRANCH` | Branch used to find merged release PRs (default `main`) |
| `BETA_BRANCH` | Branch to trigger after a release goes live (default `develop`) |
| `EXPIRE_MERGED_BUILDS` | Run closed-PR expiry in the default `all` mode (default `true`) |
| `IOS_REPO_PATH` | Optional server checkout used to trigger the next beta build |
| `MERGE4APPSTORE_ENV` | Alternative to the `--config` command-line option |
| `MERGE4APPSTORE_WEBHOOK_ENV` | Private webhook-only environment file loaded after `MERGE4APPSTORE_ENV`, overriding duplicate values; deployments point this at the active release credential |
| `GITHUB_APP_ID` | GitHub App ID; in the private webhook file it must be paired with `GITHUB_APP_PRIVATE_KEY_BASE64` |
| `GITHUB_APP_PRIVATE_KEY_BASE64` | Complete GitHub App PEM encoded as base64; never persisted in PM2 state or initial process environment |
| `GITHUB_INSTALLATION_ID` | Optional installation-ID fast path; repository-scoped discovery is used when omitted |
| `GITHUB_APP_WEBHOOK_SECRET` | App-level webhook HMAC secret; configured as part of the all-or-none cutover group |
| `GITHUB_APP_WEBHOOK_MODE` | `shadow` to verify without dispatch or `managed` to dispatch App deliveries |
| `GITHUB_CLASSIC_WEBHOOKS_ENABLED` | Must be `true` with `shadow` and `false` with `managed` |
| `MERGE4APPSTORE_PROFILE` | Alternative to the `--profile` command-line option |
| `MERGE4APPSTORE_LOCK_WAIT_MS` | Maximum time to wait for another job for the same repository (default `600000`) |
| `MERGE4APPSTORE_WEBHOOK_WORKERS` | PM2 ecosystem topology: `1` uses fork mode, `2` (default) uses cluster mode. Set in the PM2 launcher environment; the legacy transactional VPS helper continues managing two workers. |
| `MERGE4APPSTORE_STATE_DIR` | Absolute private directory for persistent Git mirrors and deployment coordination (default `~/.local/state/merge4appstore`) |
| `MERGE4APPSTORE_MIRROR_TTL_MS` | Minimum interval between successful mirror refreshes (default `60000`) |
| `MERGE4APPSTORE_MIRROR_TIMEOUT_MS` | Timeout for each request-time mirror Git command (default `15000`) |
| `MERGE4APPSTORE_MIRROR_PREWARM_TIMEOUT_MS` | Timeout used by `prepare:mirrors` for validation and maintenance Git commands (default `60000`) |
| `MERGE4APPSTORE_MIRROR_PREWARM_FETCH_TIMEOUT_MS` | Timeout used by `prepare:mirrors` for each network fetch (default `180000`) |
| `MERGE4APPSTORE_MIRROR_CLONE_TIMEOUT_MS` | Timeout used by `prepare:mirrors` for each first-time blobless clone (default `120000`); request-time initialization retains the shorter request-time command timeout so provider fallback fits inside the request deadline |
| `MERGE4APPSTORE_MIRROR_REQUEST_LOCK_TIMEOUT_MS` | Maximum request-time wait for a concurrent mirror mutation before provider fallback (default and maximum `5000`) |
| `MERGE4APPSTORE_MIRROR_LOCK_TIMEOUT_MS` | Deprecated lower-only alias for `MERGE4APPSTORE_MIRROR_REQUEST_LOCK_TIMEOUT_MS`; retained for compatibility and capped at `5000` |
| `MERGE4APPSTORE_MIRROR_PREWARM_LOCK_TIMEOUT_MS` | Maximum deployment-prewarm wait for a concurrent mirror mutation (default `60000`) |
| `MERGE4APPSTORE_MIRROR_RETRY_BACKOFF_MS` | Backoff before retrying an unavailable mirror (default `5000`) |
| `MERGE4APPSTORE_MIRROR_CANDIDATE_LIMIT` | Maximum eligible local build ancestors to check in newest-first order, including branch-unknown candidates (default and maximum `20`) |
| `MERGE4APPSTORE_DRAIN_TIMEOUT_MS` | Maximum graceful wait for acknowledged webhook work during PM2 generation handoff/shutdown (default `600000`) |
| `MERGE4APPSTORE_LEGACY_DRAIN_QUIET_SECONDS` | Continuous no-child/no-live-lock window required before deleting the first-generation webhook process (default `30`) |
| `MERGE4APPSTORE_MIN_FREE_BYTES` | Absolute free-space floor enforced by VPS deployment (default and minimum `1073741824`, 1 GiB) |
| `MERGE4APPSTORE_MIN_FREE_PERCENT` | Percentage free-space floor enforced in addition to the byte floor (default and minimum `10`) |
| `MERGE4APPSTORE_DELIVERY_PAUSE_FILE` | Private regular file whose presence durably pauses execution while continuing to accept and persist deliveries; deployment manages it during release and webhook-provider handoffs |
| `MERGE4APPSTORE_RECOVERY_INTERVAL_MS` | Pending-delivery recovery scan interval (default `5000`); each worker claims one receipt and finishes it before scanning again |
| `MERGE4APPSTORE_JOB_RETRY_MS` | Delay before retrying a failed webhook job (default `5000`) |
| `MERGE4APPSTORE_JOB_MAX_ATTEMPTS` | Attempts before a webhook delivery enters the failed queue (default `8`) |
| `DRY_RUN` | Set to `true` to run without making changes |

## Requirements

- Patched Node.js: 22.23.4+ (22.x), 24.22.1+ (24.x), or 26.12.1+; `.nvmrc` pins 26.12.1 for local setup and CI.
- Git with reliable `GIT_NO_LAZY_FETCH` support: 2.39.4+, 2.40.2+, 2.41.1+,
  2.42.2+, 2.43.4+, 2.44.1+, or 2.45.1+ on those maintenance branches;
  Git 2.46.0 or newer is also supported
- `gh` CLI (for GitHub PR operations)
- Nginx, PM2, GNU `flock`, `logrotate`, and `gzip` on the deployment VPS
- App Store Connect API key with App Manager permissions

## How It Filters Builds

Each automation resolves its own App Store Connect app and workflow from the
repository profile. App selections default to `prod`. Deployment only processes
the configured production workflow, while cleanup only processes the configured
PR workflow.

## Closed PR Build Expiry

The `expire` mode checks each valid, unexpired TestFlight build against its Xcode Cloud source branch. It expires the build only when that exact branch has one closed or merged PR. When a branch name has been reused by multiple closed PRs, the source commit must identify exactly one of them. A currently open PR for the branch, regardless of its destination branch, always protects its builds.

The cleanup skips builds when their source cannot be identified, they came from
a workflow other than the configured PR workflow, their PR is still open or
ambiguous, they came from the beta or production branch, or they are selected
for an App Store version. If Apple retains the exact commit and workflow but
drops only the source branch, cleanup requires exactly one closed PR associated
with that commit. When a workflow listing includes only the ID of a deleted
source branch or PR, the service reads that exact Apple reference to recover
its original branch name before checking current GitHub PR state. Missing
references use the existing exact-commit PR check; transient lookup failures
fail the job for retry.
Recovery is limited to the exact configured cleanup workflow; deploy, sync
and notes lookups retain their existing behavior. Builds whose Xcode records
have been removed still require separate operator reconciliation.
Use `DRY_RUN=true
node index.js expire --profile ...` to preview every decision.

## License

MIT

### Deploying on memory-constrained hosts

Maintenance mode validates the previous release and credentials on disk without
requiring its stopped or unavailable workers to answer health probes. Target
startup checks and rollback verification still apply.

Set `MERGE4APPSTORE_MAINTENANCE_DEPLOY=true` in the deployment environment to
accept a service interruption instead of overlapping PM2 generations. Once
scheduled work is quiescent and durable delivery is paused, the deployer stops
the previous workers before starting the target generation. Requests can fail
during this interval; webhook providers must retry them. Persisted deliveries
remain on disk. Startup validation and transactional rollback still apply.
The default remains an overlapping rollout. Use the same setting when recovering
an interrupted maintenance rollout.
