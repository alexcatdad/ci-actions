# Shared CI workflows

Small public helpers for project-owned GitHub Actions workflows. This first
workflow builds one Linux amd64 Dockerfile with rootless BuildKit, with an optional
AMD64/ARM64 pair. A separate workflow preserves annotated-tag image releases.
Callers keep
their triggers, tests, release policy and deployment. Go and Node checks stay
in each project until repeated migrations justify extracting them.

## Repository maintenance

See [contribution checks](CONTRIBUTING.md), [security reporting](SECURITY.md),
and [repository defaults](docs/repository-defaults.md). The defaults describe
shared workflow contracts, caller responsibilities and plan-specific GitHub
Actions allowances.
The proposed [main ruleset](rules/ci-actions-main.json) is reviewable data;
committing it does not apply GitHub settings.

Use the [read-only audit command](docs/repository-audit.md) to collect settings
and observed checks for one explicitly selected repository before proposing a
change. Store account-specific reports outside this public checkout.

The separate [create-only ruleset command](docs/create-ruleset.md) prepares a
reviewable plan for eligible personal repositories and requires its approved
hash plus unchanged evidence before creating a default-branch ruleset. It never
updates existing rulesets. A repository owner must separately approve any
repository settings change, including enabling native auto-merge. The ruleset
planner can include that setting through the explicit --enable-auto-merge option. These defaults do not migrate consumer workflows.

## Build an image

Pin the shared workflow to a reviewed commit SHA. The caller must explicitly
grant `contents: read`; add `packages: write` only to its GHCR publishing job.
The reusable workflow preserves caller permissions and requests no additional
permissions. Public projects use the default GitHub-hosted runner. Keep ordinary
lightweight CI on standard hosted Linux, including private repositories when the
owner allowance fits. Reserve homelab runners for heavier jobs that need their
specialized infrastructure and have passed the trust and isolation review
below. Use native macOS runners only for checks that require macOS. Runner
choice alone does not establish a cost saving; measure representative workflows
before drawing cost conclusions.

```yaml
jobs:
  image:
    permissions:
      contents: read
    uses: alexcatdad/ci-actions/.github/workflows/image-build.yml@REVIEWED_COMMIT_SHA
    with:
      runner: homelab # optional; omit for GitHub-hosted ubuntu-latest
      context: .
      dockerfile: Dockerfile
      image: ghcr.io/alexcatdad/example
```

Inputs accept repository-relative paths within the checkout and a fully
qualified lower-case registry/image name without a tag. The workflow fetches the
caller commit (the PR head for pull requests) with a transient contents-read token;
it persists no checkout credentials. Checkout uses a disposable `/tmp` directory
rather than relying on host workspace ownership. Submodules and Git LFS are not fetched.

With `publish: false` (the default), BuildKit exports and verifies a disposable
OCI image, returning `digest` and `image` outputs. Credentials and build outputs
are removed by the build-step exit handler; the image is not available from a
registry. BuildKit snapshot state, including read-only package caches and mapped
UID files, is physically removed when the disposable container is torn down.
Every job has fresh local state; ordinary builds reuse repository-scoped remote layer cache as described below.

## Publish from the default branch

Use a separate caller job with a trusted default-branch push guard and pass only
its registry credentials. The called workflow also checks this policy before
pushing a `sha-<commit>` tag. `image` returns an immutable `name@sha256:...`
reference for a subsequent project-owned deployment job.

```yaml
jobs:
  publish:
    if: github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    permissions:
      contents: read
      packages: write # needed only when GITHUB_TOKEN publishes to GHCR
    uses: alexcatdad/ci-actions/.github/workflows/image-build.yml@REVIEWED_COMMIT_SHA
    with:
      runner: homelab
      image: ghcr.io/alexcatdad/example
      publish: true
    secrets:
      registry-username: ${{ github.actor }}
      registry-password: ${{ secrets.GITHUB_TOKEN }}
```

The caller grants GHCR package access or supplies a repository-specific registry
credential. Do not use `secrets: inherit`. PR build jobs receive no registry
credentials. This workflow deploys nothing and has no production secrets.

## Runner requirements and isolation

The exact BuildKit 0.33.1 rootless image digest is pinned. GitHub-hosted execution
uses a nonprivileged Docker job container with seccomp/AppArmor allowances for
nested user namespaces. Each shell step initially fixes ownership of only its
GitHub file-command files (output, environment, PATH and summary), then immediately
switches to the image user UID/GID 1000. The temporary root shim has only CHOWN,
SETUID and SETGID capabilities; checkout, BuildKit and Dockerfile execution always
run as UID 1000. On ARC, the pod is already UID 1000 and skips the shim. No Docker socket is mounted in the build
container. Rootless BuildKit uses the native snapshotter and no process sandbox,
with the upstream runc keyring workaround for hosts that deny `keyctl`.

ARC must provide an equivalent **dedicated build policy** for this exact image:
UID/GID 1000, writable ephemeral volumes, subordinate-user mappings, the scoped
host seccomp profile and permission for the image's `newuidmap` helpers. The
ordinary restricted check-job template cannot run this image unchanged. Container
`options` are for hosted Docker; they do not configure Kubernetes security.
The runner administrator owns this policy; callers cannot select arbitrary
images or pass shell commands. Run only first-party trusted PRs on homelab.
Each job is disposable and must have no access to production namespaces,
credentials, host Docker sockets or shared build state. Without a process
sandbox, Dockerfile processes share the builder's PID namespace, so do not
combine builds from different projects in one job or daemon.

`checks.yml` calls the reusable workflow against a synthetic Dockerfile that
executes `RUN`, checks fixture bytes, creates a read-only package cache and exports
an OCI image. It then asserts
the immutable output. Publishing requires its own registry smoke test before
production adoption.

## Multiarch and annotated-tag releases

The ordinary image helper accepts the additional platforms input with either
linux/amd64 (default) or the exact linux/amd64,linux/arm64 pair. Other combinations
are rejected. The pinned image includes BuildKit-specific QEMU, so no global
binfmt registration or additional capabilities are needed. The hosted fixture
executes shell processes on both architectures without publishing.

The separate image-tag-release.yml reusable workflow takes runner, release-tag,
context, dockerfile and image inputs, with explicit registry-username and
registry-password secrets. Pass the caller actor and GITHUB_TOKEN respectively;
grant contents read and packages write in that caller job. Omit runner for a
public project or set homelab for an enrolled private project.

It accepts only the matching tag push or a manual run from the caller default
branch. The tag must exist, be annotated and peel to a commit reachable from
that default branch. The GHCR image path must belong to the caller repository
or a package beneath it. Pull requests and arbitrary source SHA inputs are rejected.

Read-only preflight uses a package-read GitHub token and checks both the release
and sha-commit aliases. Only two confirmed 404s permit initial publication;
authorization, network and registry failures block it. Matching aliases are reused
after verifying the AMD64/ARM64 index, matching platform configs and each image's
source/revision/version labels.
Partial or inconsistent aliases fail and require a new patch tag and source commit.
The helper serializes all its publications per caller image; callers must keep
other registry writers from changing these immutable aliases.

A fresh disposable rootless builder checks the annotated tag object again and
publishes both aliases to one AMD64/ARM64 index. Outputs are digest, immutable
image and resolved source-sha. Credentials and temporary outputs are removed
on success, failure or signal; container teardown removes BuildKit state.

The caller retains its release-existence check, package validation, digest bundle
generation and GitHub release creation without replacing assets. Use separate
caller jobs when collecting multiple image outputs; matrix workflow outputs can
collapse to the last completion. The helper creates no GitHub releases, changes
no repository tags and deploys nothing.

Contract tests execute the actual source-validation, read-only registry preflight
and cleanup scripts against synthetic local Git and registry data. Tagged
publication and project release acceptance remain separate from nonpublishing tests.
References: [multi-platform builds](https://github.com/moby/buildkit/blob/v0.33.1/docs/multi-platform.md)
and [BuildKit-specific emulators](https://github.com/tonistiigi/binfmt#buildkit-target).

References: [GitHub reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows),
[BuildKit rootless operation](https://github.com/moby/buildkit/blob/v0.33.1/docs/rootless.md),
[daemonless builds](https://github.com/moby/buildkit/tree/v0.33.1/examples/buildctl-daemonless).

## Durable image layer cache

Ordinary image builds enable GitHub Actions cache v2 by default. GitHub owns the
storage, repository access boundary, ref visibility, quota and eviction; runners
retain no shared disk state. The scope hashes image, platform, context and
Dockerfile paths, so one image configuration cannot replace another's cache.
GitHub permits branch jobs to read their current/default branch caches; pull
request cache writes remain confined to the merge ref. Cache entries can contain
intermediate image files: never copy credentials into a build layer. Cache mounts
(`RUN --mount=type=cache`) are not persisted by this layer exporter.

Fork pull requests on GitHub-hosted runners build cold: they skip the runtime
bridge, disable import/export and remove inherited runtime credentials before
starting BuildKit. Homelab rejects fork pull requests before checkout. Only
trusted repository-owned source builds receive cache runtime credentials because
Dockerfile processes share the rootless builder's PID namespace.

Set `cache: false` for a complete cache bypass. Set `cache-import: false` to build
cold and still export for a subsequent fresh runner. A SHA-pinned, owned JavaScript
bridge masks the ephemeral job runtime token before exposing it through GitHub's
environment file. Missing or invalid runtime metadata falls back to a cold build;
cache export failures are ignored and transfers are limited to two minutes.
BuildKit treats missing cache records as misses. A terminal solve error explicitly identifying cache import and a transport,
authorization, timeout or service failure retries once without remote import or
export. Compiler and Dockerfile errors remain fatal. Unclassified fatal errors
also remain fatal; rerun with `cache: false` when investigating a cache outage. Registry publication permissions and default-branch gates
remain independent of cache access.

### Cache acceptance runbook

1. Run local contracts with `bun test tests` and syntax validation with
   `go run github.com/rhysd/actionlint/cmd/actionlint@v1.7.12 .github/workflows/*.yml`.
2. After the reviewed workflow and bridge commit are available, manually run
   **Fresh runner cache acceptance** on that exact commit using `ubuntu-latest`.
   The workflow builds the same synthetic fixture twice in separate disposable
   jobs, first without import and then with import. It publishes no image.
3. Verify the evidence job passes: equal image digests, zero cold cache hits,
   at least two warm hits. Record both job links, cached-step counts and measured
   seconds from the summary. CPU counters and memory peak are in each build's
   summary when cgroup v2 exposes them; these are whole job-container counters,
   not isolated Dockerfile CPU measurements. Transfer time can exceed the savings
   for this deliberately small fixture; cache hits, not a speed threshold, prove
   durable reuse.
4. In an enrolled private caller repository, repeat the paired cold/warm workflow
   with `runner: homelab` and the same shared workflow SHA to verify ARC. This
   public helper repository is not enrolled in the private homelab runner fleet.
   Pin consumer workflows to the reviewed shared commit. Monitor cold/warm results
   on each repository. GitHub's cache settings/usage view owns quota monitoring
   and manual eviction; eviction is a safe cold-build fallback. No local disk
   cleanup, credentials, cluster storage or cache server is required.
5. Roll back a consumer by setting `cache: false` or restoring its earlier shared
   workflow SHA. Annotated-tag publication currently retains its existing cold
   build behavior and requires separate release acceptance before adding caching.

## Native auto-merge

Have the repository owner enable native auto-merge in repository settings where
the repository's plan supports it. Then enable it only on a reviewed PR with the
expected head, required checks and required reviews. GitHub waits for configured
requirements; auto-merge does not approve the change. No helper in this
repository enables auto-merge on a PR. The opt-in
[approved ruleset plan](docs/create-ruleset.md) can enable the repository setting
only after creating and verifying the approved protection.

After owner approval and the required local checks/reviews, a maintainer can
open a PR and enable native auto-merge for the reviewed head:

```sh
gh pr create --fill
head=$(git rev-parse HEAD)
gh pr merge --auto --squash --match-head-commit "$head"
```

The merge command queues the reviewed head against repository requirements. Do
not bypass protections or wait/poll here for CI; GitHub owns pending checks.

See [repository defaults](docs/repository-defaults.md) for plan eligibility,
runner trust, cache and concurrency guidance, and [repository audit](docs/repository-audit.md)
for the optional bounded Actions usage sample.

## Validation contract

`validate-pr.yml` (leak scan, dependency review, lint, build),
`validate-main.yml` (history leak scan, tests, integration, security; callable
from push or a schedule) and `codeql.yml` (CodeQL code scanning) are
validation-only reusable workflows with `contents: read` permissions and no
release, publish, deploy or dispatch capability. The single exception is
`security-events: write` on the CodeQL `analyze` job, used only to upload code
scanning results. Both validation workflows accept `nix: true` to install a
pinned Nix, with optional GitHub App secrets for private flake inputs. See the
[validation contract](docs/validation-contract.md) for inputs, pinning and
migration.

Deploys are separate from validation. `slot-deploy.yml` runs
`homelab-deploy-slot` for one slot on the caller repository's own self-hosted
runner, as a separate caller job after the main validation jobs pass; it uses no
actions, secrets or token permissions. `flake-update.yml` runs nightly in Nix
repositories and opens or updates one `flake.lock` pull request through a GitHub
App token, the documented exception to alerts-only dependency updates.
`deploy.yml` and `rollout.yml`, which targeted the retired Kubernetes cluster,
are removed.

## Publish a tested static site to Cloudflare

Pin the reusable workflow to a reviewed commit. Call it after testing the
same uploaded artifact on main (push, schedule or manual run).

```yaml
  publish:
    needs: [build, test]
    permissions:
      contents: write
    uses: alexcatdad/ci-actions/.github/workflows/cloudflare-static-deploy.yml@<reviewed-sha>
    with:
      worker-name: example-site
      artifact-name: dist
```

Upload the site contents with index.html at the artifact root. Include required
hidden files explicitly. The workflow rejects assets over 25 MiB and skips
stale main commits. Reserve deploy exclusively for this workflow and permit
forced updates by Actions. Each publish replaces that branch with one root
commit containing public/ and wrangler.jsonc. The job uses the caller's
GITHUB_TOKEN and requires no Cloudflare secret.

Connect Workers Builds to deploy with previews disabled, no build command
and `npx wrangler deploy`. The generated configuration enables workers.dev
and declares no custom routes. Success only confirms the Git handoff.
Check the deployment SHA in Cloudflare and verify the site before cutover.
To roll back, restore a known good Worker version in Cloudflare and revert
the source or shared workflow pin before the next publication.

## Move a GitHub Pages site to Workers Static Assets

1. Inventory the published paths and custom domains. Build for the destination
   root, remove repository path prefixes from assets, and update canonical,
   sitemap and social URLs. Keep the existing Pages job during validation.
2. Upload the tested output once as `dist`. Add the publication job above.
   Verify the generated `deploy` commit references the passing main run.
3. Deploy that snapshot to a free static Worker on workers.dev. In the existing
   Worker's Builds settings, connect only the site repository, select `deploy`
   as production, clear the build command, keep `npx wrangler deploy`, and
   disable previews. Review the build credential and rotation date with its
   owner. Keep Cloudflare credentials out of GitHub.
4. Rerun the publication job and match the new commit to a successful automatic
   Cloudflare build. Check the custom domain over HTTPS, compare the deployed
   files with the tested output, and exercise deep links and missing pages.
5. After verification, remove the original Pages upload and deployment steps.
   Keep the tested artifact and publication job. Add this job to the same
   workflow, adjusting the dependency and destination for the caller.

```yaml
  legacy-pages:
    needs: publish
    if: github.ref == 'refs/heads/main' && github.event_name != 'pull_request'
    permissions:
      contents: read
      pages: write
      id-token: write
    uses: alexcatdad/ci-actions/.github/workflows/pages-redirect.yml@<reviewed-sha>
    with:
      destination: https://example.org
      artifact-name: dist
```

Use a lowercase HTTPS origin without a trailing slash. The workflow deploys
small HTML redirects to the caller's github-pages environment. Each generated
page preserves the query string and fragment in JavaScript. Without JavaScript,
the refresh and link go to the corresponding static page without query or
fragment. These are client-side redirects, not HTTP status redirects.

Account sites publish only known HTML routes so unknown project prefixes remain
untouched. Project sites also handle missing deep links with a 404 page that
strips the repository prefix. Test the old home page, a nested route with a
query and fragment, and a sibling project link. If needed, revert the caller's
Pages job change and redeploy its original artifact.
