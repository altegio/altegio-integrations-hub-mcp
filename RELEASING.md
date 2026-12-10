# Build and release

## Validation and merge

1. Run `npx --yes npm@12.2.2 ci --ignore-scripts` and `npx --yes npm@12.2.2 run check` on the pinned Node.js 26 runtime and Node.js 24.22.2.
2. Check the full dependency audit, CodeQL and container job. Build with `--build-arg VCS_REF="$(git rev-parse HEAD)"` when the build system supports revision metadata. The default label is `unknown`; do not interpret it as deployed revision evidence.
3. Obtain an independent review of the exact PR head. Rerun affected checks and obtain review of subsequent changes before merge. Use the repository's normal merge-commit path and do not bypass required reviews.
4. Verify the merged-main checks. A pull-request check run is not evidence for a different merged revision.

The CI workflow installs the locked dependencies without lifecycle scripts, tests both supported runtimes, audits all dependencies, verifies the installed tarball, builds a pinned non-root container, scans it, and exercises HTTP protocol and graceful shutdown. CodeQL analyzes JavaScript/TypeScript without deployment credentials. Tests and generated catalog checks do not replace private source-contract review.

## Maintained hosted deployment

The existing platform deployment watches this repository's `main` branch. Merging deployable changes triggers its normal polling/build/recreate path on both maintained backend contours. Use that path; do not restart unrelated services or change the shared platform as part of a repository update.

After a merge, maintainers must verify:

- checkout revision and actual running image/build identity on each contour; when no OCI revision was injected, compare the installed application and lockfile hashes with the merged build and record the image ID;
- health, initialization, tool/resource listing, a read-only authenticated call where credentials are available, session deletion and expected unauthenticated refusal;
- a bounded post-deploy traffic/log window, with the total requests, status classes, latency and limitations. Count proxy-generated errors as well as backend logs. No traffic is not evidence of business correctness.

Access paths, infrastructure addresses, credentials and operational evidence belong in the private platform runbook. This server retains the 2025-era stateful Streamable HTTP and stdio protocol flow after its SDK v2 migration. Enabling the 2026 protocol requires a separate compatibility decision and client/platform canaries.

## Earlier versions

The server no longer reads the financial records that earlier versions wrote under the old state directory. Keep that volume mounted and intact until a rollback to an earlier image is ruled out: an earlier image started on an empty volume treats an already reserved payment or refund as new.

## Source distribution and publication

`npm pack` creates an allowlisted tarball containing built code, declarations, the four MCP resource documents, README and MIT license. `npm run test:package` installs it in a temporary consumer and verifies the public exports and stdio interface. The package remains `private: true`; do not advertise a published npm install until an explicit publishing decision is made.

Use semantic versioning and update [CHANGELOG.md](CHANGELOG.md) when preparing an approved release. The owner approved Pro-aligned repository settings on 5 November 2026: the repository remains public, private vulnerability reporting is enabled, and strict protections require both runtime checks, container verification, secret scanning and CodeQL. Independent exact-head review remains required; GitHub approval counts stay at zero. [CODEOWNERS](.github/CODEOWNERS) routes optional review to verified administrators. See the applied [repository settings](.github/REPOSITORY_SETTINGS.md).

Publishing npm packages/images, creating public releases or further access/visibility changes requires a separate maintainer decision.
