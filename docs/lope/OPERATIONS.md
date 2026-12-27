# LOPE lab deployment and candidate acceptance

For a standalone installation, use the [portable Docker Compose guide](../../deploy/README.md).
It includes image preparation, configuration, accounts and recovery on a
separate Linux Docker host.

The [LOPE lab service](https://overleaf.lopen.linguistics.ntu.edu.tw/) has its
live image and recovery decisions maintained in the fleet repository. Use the
managed [runtime contract](https://github.com/lopentu/server-utils/blob/main/services/overleaf/lope-service.json)
and [lab operations runbook](https://github.com/lopentu/server-utils/blob/main/services/overleaf/OPERATIONS.md)
for current deployment and recovery instructions.

For exact recovery of the December 3, 2026 accepted deployment, use the
immutable fleet record for the
[Web image and authenticated archive](https://github.com/lopentu/server-utils/blob/4f50885aa17d619a8a0f44368958843afc842bb1/docs/OVERLEAF_RELEASE_CHECKLIST.md#december-3--zip-web-production-publication),
[paired Native Git admission](https://github.com/lopentu/server-utils/blob/4f50885aa17d619a8a0f44368958843afc842bb1/services/overleaf/git-artifact.json),
and [compiler recovery](https://github.com/lopentu/server-utils/blob/4f50885aa17d619a8a0f44368958843afc842bb1/docs/OVERLEAF_COMPILER_WORKFLOW_2026-11-13.md#december-3--shared-system-font-compiler-publication).
The authenticated archives and recorded image identities are the exact
recovery inputs.

On December 4, 2026, [PR #52](https://github.com/lopentu/overleaf/pull/52)
and [PR #53](https://github.com/lopentu/overleaf/pull/53) were integrated into
`ext-ce` at [a37292b7](https://github.com/lopentu/overleaf/commit/a37292b7c29c8af2d34a4bf092361c7d919372e1).
The resulting source tree `fb2463fe0ff3220e5621281ba88488f5738b146c` matches the
qualified source at `787c3bdeeba20a7e4ea908512c6c18ae4f4c31be`.
[PR #54](https://github.com/lopentu/overleaf/pull/54), which updates Mongoose
to 8.24.10, was then merged at
[a641e505](https://github.com/lopentu/overleaf/commit/a641e505fe2571a34eafcd2e3f1d7502fd605e9c).
That source merge passed the strict offline runtime audit but did not deploy
its new candidate image. Candidate promotion, provider feature activation
and remaining workflow acceptance continue under the fleet release checklist
below.

## Grant site administrator access

In **Manage Users**, a **Site admin** badge appears beside each site
administrator’s name.

In **Manage Users**, find the existing account and choose **Grant site admin**
using the shield button on desktop or **Actions** on a narrow screen. Check
the account's email in the confirmation and choose **Grant site admin**.
Use **Revoke site admin** from the same controls for an existing site
administrator. The action changes the selected account's role. It preserves
its projects, password and project access.

## Build and local checks

Follow the [development guide](DEVELOPMENT.md) for the pinned toolchain and
blocking source checks. Review the
[release checklist](https://github.com/lopentu/server-utils/blob/main/docs/OVERLEAF_RELEASE_CHECKLIST.md)
for the current lab candidate, tested workflows and promotion decisions.

## Promotion gates

Validate lope-service.json with the canonical lifecycle checker and the actual
fleet catalog before any further promotion. Portable schema validation in CI does not
verify catalog ownership, resource placement, backup evidence or live behavior.
Resolve and test the compiler privilege boundary; prove no cross-project,
application-secret or host-socket access, bounded resources and safe cleanup.
Test commenting/tracked changes under concurrent edits and each permission role.
Verify Git/GitHub/Zotero and visual editing, then migration of source/assets,
settings, references, comments, suggestions and history. A source ZIP is not
proof of full review/history transfer. Never modify hosted account credentials
or existing projects merely to test a proposed import.

## GitHub access token renewal

New authorizations request the GitHub `offline_access` scope. Expiring
grants renew during a GitHub request when the access token is near expiry.
The app serializes renewal per account and stores the rotated grant in its
encrypted MongoDB credential record. Existing access-token-only records
remain usable until GitHub rejects them. A user with an expired or rejected
refresh token must connect GitHub again from account settings.

Verify a real provider-issued refresh grant and an actual rotation in the
private staging environment before relying on this behavior in production.

### GitHub App project access

Project access is opt-in. To stage project access, set
`GITHUB_SYNC_PROJECT_DELEGATION_ENABLED=true` and put the numeric GitHub App
ID in `GITHUB_SYNC_DELEGATION_APP_ID`. Mount the App’s PEM key read-only at
`/run/secrets/overleaf-github-app-private-key` in Web. The mount must be a
regular root-owned file with owner-only or owner-and-group read access.
Give the Web process read access through its group. Keep the PEM out of the
image, configuration environment, and database.

Use a lab-controlled App installed on selected repositories with Contents
read/write and Metadata read permissions. Personal OAuth keeps its own
credentials. An invalid or unavailable App key leaves project access
disabled while personal sync remains available. Register production consent
only after the private acceptance in the release checklist.

The private write gate is separate. Set
`GITHUB_SYNC_DELEGATED_WRITES_ENABLED=true` only in the isolated acceptance
environment after all Web workers serve the same release and earlier personal
sync operations have drained. While this gate is enabled, personal sync and
delegated ref writes reserve the exact repository and branch together with the
project. The connected project owner must prove current GitHub push
permission on that exact repository and branch before granting delegation
and admitting a delegated write.

A guarded personal sync uses the acting user's OAuth token, verifies the
current numeric repository identity and addresses ref mutations by GitHub's
repository node ID. Ref readback and the attempt-owned checkpoint must agree
before both reservations are released.

In an isolated acceptance environment, additionally set
`GITHUB_SYNC_PERSONAL_APPEND_ENABLED=true` to exercise a clean personal
fast-forward as the current owner or a named editor. The app pins the
GitHub branch and expected parent, derives the exact resulting Git tree
from History, and records the attempt before the single provider dispatch.
The staging scope allows up to 32 paths, 512 KiB per file, and 1 MiB of
file bytes per append. It includes regular-file changes and preserves
unchanged executable files. Interrupted or ambiguous attempts hold both
reservations for owner recovery. The owner can check a pending attempt
from the GitHub Sync dialog. A prepared attempt can clear locally.
Dispatched attempts require the same branch and expected Git tree, a
single expected parent, and matching sealed History. The result records
the observed effect and advances the checkpoint in the same transaction
that clears both reservations. Recovery remains available when append
writes are disabled on this image and base project delegation is enabled.
Keep production enablement, mixed and conflict writes, and real provider
acceptance in the release checklist.

Explicit delegated sync accepts clean fast-forwards in one direction.
Set `GITHUB_SYNC_DELEGATED_MIXED_WRITES_ENABLED=true` in the isolated
acceptance environment to check disjoint edits to existing text files in
both directions. Overlapping changes and structural edits require review.
Delegated publication uses the GitHub App installation token, the exact
repository node ID and a single non-force update with the expected previous
head. Read back the exact branch before settling the journal.
[GitHub atomic ref update](https://docs.github.com/en/graphql/reference/git#updaterefs).

The recovery endpoint uses the logged-in owner and exact attempt ID.
The owner can list attempts with GET and submit a named attempt with
CSRF-protected POST at `/project/:project_id/github-sync/delegation/recovery`.
An exact completed outcome can be settled after scoped reads of both sides.
An ambiguous outcome remains pending for review.

When a personal sync is interrupted, review the original worker, the project
attempt, the repository reservation and both checkpoints. Release the
matching project and repository records together only after verifying the
original worker has stopped and documenting both sides. A Redis lock expiry
does not verify the outcome. A failed provider response after ref dispatch can
leave both records pending. Disabling the write gate preserves outstanding ref
reservations, including for older projects linked by repository name.

## Recovery and rollback

The serving image's fresh pre-upgrade cold state and portable image recovery
are governed by the canonical runbook. Preserve the stock rollback and never
downgrade migrated stores in place. Test new releases against isolated state, project names and private test origins with
explicit health and useful-workflow acceptance. Preserve failed evidence privately.

### Graceful Web shutdown

The image's pinned Phusion `my_init` previously returned exit 2 for ordinary
SIGTERM even after its shutdown hooks. Do not interpret that exit as a
successful journal cutover. The image build now verifies the original init
digest and runs focused checks before applying the normal-SIGTERM contract.
Zero and `LOPE_INIT_GRACEFUL_SHUTDOWN_COMPLETE` require the ordered site-close,
document-updater and project-history hooks, successful runit service stops
and residual cleanup; failure, forced-stop fallback or missing hooks remain
nonzero. A base-image update must review the changed init digest.

The December 4 isolated ordinary-stop fixture used a single derived layer
on the accepted Web parent `sha256:c744a14288624b7d4f4f5115bd7201990825bb4c051eb6e2c6c9c5d14c351a6f`.
The disposable child `sha256:8fb3ab214609312eaee6c099bce2ee4784fb27cb1c82629417ca9c5d3ca50216`
exited zero in 19.191 seconds, executed the three hooks in order, emitted the
completion marker, preserved the other processes and released the isolated
scope (sanitized stop receipt SHA-256
`457cb9d132fbc801807bf9d4faddedb0ef144b4b2374217c476d38fe387ac143`).
This is candidate evidence, not a production deployment. Keep the
strict stopped-Web journal gate and authenticate the normal release and
recovery evidence before any managed mode transition.

## Handoff

Read AGENTS.md, DEVELOPMENT.md and the foundation design/plan under
../superpowers/. Record exact build/source pins, check coverage, unresolved
issues and the next acceptance action. Update Git, fleet and Notion after a
live change and re-fetch every written record. Use the release checklist in
the fleet repository for current production acceptance, remaining provider
and transfer checks, and deployment decisions.

## GitHub export and conflict recovery

Export to a new repository keeps the initial GitHub commit in history. If
the export stops after repository creation, check the named repository and
its default branch before retrying.

MongoDB records one export claim per project in `githubSyncExportClaims`.
The collection uses the project's ObjectId as its unique `_id`. This keeps
another export from creating a repository even if the Redis lease expires.
An interrupted worker, unconfirmed repository creation or sync-state write,
or failed claim release can leave a claim in place. A conflicting request
returns HTTP 409.

To reconcile a retained claim, read its `_id`, `claimId`, `startedAt`, `userId`,
`repositoryName`, and `organization` from the primary database. Confirm the
original request stopped or completed. If its worker cannot be identified,
drain the Web workers that could still be running it under an authorized
maintenance window. Claim age alone is insufficient. Check the project's
local sync state on the primary and verify the target repository and branch
with the GitHub account or organization owner. Record the outcome and preserve
the repository for review. Once the outcomes are known and the original
request can no longer perform writes, an authorized operator can remove only
the captured `{ _id, claimId }` with a majority-acknowledged `deleteOne` and
verify that the claim is gone. Leave the claim in place while the request or
either write outcome remains uncertain.

On conflict, the app publishes a uniquely named branch with the Overleaf
changes. Merge that branch into the GitHub default branch with a merge
commit. Once that commit is on the default branch, use **Continue** in
Overleaf to import the resolution. The app checks the commit history before
it applies the GitHub snapshot.

The app downloads the files before checking the Overleaf version again. It
verifies deletions and keeps unrelated edits out of the sync position. Before
replacing an editable document, GitHub sync checks its identity under the
project structure lock and its version under the document updater lock. A
newer version, a moved document, or a newly created editable document at the
target of a planned text import stops the write. The user can retry sync.
The conditional-write route makes a staged Web build reject replacements
against an older document updater. Before saving the sync position, the app
checks the final history snapshot against the imported contents. This check
uses the editor's normalized line endings for text and the Git blob hash for
binary files. A later coauthor edit keeps the previous sync position so it
remains visible on retry.

Editable sources follow the upstream
[Basic Multilingual Plane character limit](https://docs.overleaf.com/troubleshooting-and-support/file-encodings-and-line-endings).
The final check also rejects any legacy history rewrite that changes the
imported bytes. The parity checklist uses the documented editable character
range.

Imports can apply several files concurrently. Binary replacements and
deletions check the captured file ID and revision under the structure lock.
Creating a file requires the exact-case path to remain vacant. Editable
document deletion checks the captured identity and editor version, with an
atomic check for late queued edits still pending. If Web confirms an editor
update targets a missing document, the updater reports the error to that
client and continues the other edits in the batch. Guarded GitHub sync can
convert an editable document to a binary file after checking the editor
version and the Git blob hash. Live provider verification remains a rollout
check.

### Guarded history resync recovery

With guarded retirement enabled, MongoDB holds one resync reservation per
project until the acknowledged resync state is saved. An existing claim keeps
later starters out even when the Redis lock expires. A declined queue reset or
an already-running soft resync releases the new reservation when cleanup is
confirmed. A timeout or uncertain write keeps its reservation for recovery.

During authorized maintenance, drain project-history, Web and document-updater
workers that may still be handling the resync. Capture the exact project ID and
reservation UUID from the primary with majority read concern. Reconcile the
saved sync state, pending queue and history position. Once the old request can
no longer write and those outcomes are known, conditionally unset only the
captured `historyResyncReservation` on that project with majority write concern.
Re-read the project before resuming. Keep the reservation whenever a write
outcome or worker lifetime is uncertain.

When a legacy project receives its first history ID, Web starts the guarded
resync through project-history. Keep the assigned ID if the request fails. A
repeat export sees the existing ID, so an initial request lost before dispatch
requires a normal resync of that project after checking the saved state.

## Final-image dependency projection

The image build keeps the normal developer manifests, lockfile and native build
steps. After compilation, a network-disabled step uses the installed Yarn 4.18.0
to create an image-local production map. Yarn's npm resolver adds `node-gyp` to
packages whose scripts mention `node-gyp` or `prebuild-install`, including test
scripts and names such as `node-gyp-build`. Disabling install scripts alone does
not remove these injected dependencies.

The checked helper materializes the eleven reviewed, already-built packages
outside Yarn's managed unplugged directories, preserving their original names,
versions, complete manifests and file bytes. Normal portal resolutions let Yarn
regenerate the map with network and install scripts disabled. A strict graph
comparison permits only the injected compiler edges and their unreachable build
support to disappear. Every other dependency and peer must remain unchanged.
The source checkout's manifests and lockfile remain unchanged.

The helper removes unreferenced ZIP and unplugged code, then records the actual
retained package manifests, hashes, patch origins, HTTPS forks and nested
metadata in `/usr/share/overleaf/runtime-dependencies.json`. This is provenance,
not a security clearance. A source-lock audit alone can miss portal identities
and off-map ZIP code; audit the actual physical inventory locally against fresh
public advisory data, including each portal's original package version. Keep
fork and patched-package applicability explicit and retain lower findings.

Runtime npm, node-gyp installation and custom native rebuilds remain unsupported.
Static guards and local fixture tests do not establish image compatibility: a
new image still needs its actual Node/native ABI checks, startup, migrations,
TeX/PDF and candidate/rollback recovery tests, full image plus ZIP-aware security
coverage and archive recovery before promotion. No production configuration,
provider access or untrusted-compilation gate changes with this source helper.

CI deliberately applies the existing HIGH/CRITICAL failure threshold to this
same generated physical runtime closure, replacing the former source-graph
`yarn npm audit` step. It first focuses a separate public-source copy to the
production graph, then invokes the shared projection helper. The developer graph
retains ordinary build tools; their presence is not silently relabeled as the
runtime graph. CI copies source and warm dependencies with executable modes
preserved, without Git metadata, untracked credentials or application state.

Only the complete public npm OSV dataset and checksum-pinned official
OSV-Scanner 2.7.1 are downloaded. Inventory matching uses `--offline --no-resolve`
locally; no inventory is posted to a registry or advisory API. Each scan uses a
generated empty configuration and isolated home, so repository or user ignore
rules cannot waive findings. [The pinned scanner's configuration
contract](https://github.com/google/osv-scanner/blob/v2.7.1/docs/configuration.md)
explains this explicit override. The gate checks exact SBOM/report identity
coverage, all eleven original portal versions, patched original and actual
versions, nested named metadata and conservative fork candidates. Unknown
severity or incomplete coverage fails, as does any HIGH or CRITICAL result. A
separate picomatch 4.0.4 control must detect its known HIGH advisory against the
same local database. Lower findings remain in the reports; passing this threshold
is not a zero-vulnerability claim, fork-applicability decision or image/runtime
qualification. Source CI does not compile or qualify the image's native binaries.

The CI wrapper starts through `corepack yarn node` and requires the official PnP3
filesystem before reading ZIP packages. Tracked source comes from an immutable
`git archive HEAD`, while only the named generated PnP/cache/unplugged paths are
copied with ancestor-link and executable-mode guards. Failures emit a fixed class
and allowlisted code, without raw package bodies or environment values.

This remains a single-stage image build. Pruning removes files from the merged
runtime filesystem through whiteouts; their bytes remain in older portable
layers and build caches. Removed clone bytes and a clean merged runtime inventory
do not prove a smaller image archive, Docker Image.Size or target load budget.
Those sizes and storage requirements need actual artifact measurements; this
change performs no flattening or multistage conversion.
