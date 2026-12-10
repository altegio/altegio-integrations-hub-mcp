# Changelog

## Unreleased

- Move to Node.js 26 LTS (also tested on Node.js 24), npm 12, TypeScript 6, ESLint 10 and Vitest 5.
- Migrate to the split MCP SDK v2 packages while retaining the existing protocol flow.
- Limit the server to 18 developer tools for account and application management, moderation submission, frame declarations, analytics, reviews and feedback. Existing partner systems can be bound in the Developer Cabinet UI.
- Isolate HTTP identities from local stdio configuration, validate Host/Origin, propagate cancellation and hide HTTP parser diagnostics.
- Add package exports, isolated tarball checks, a generated tool inventory, container verification and contributor/release guidance.

## 0.1.0

Initial developer-owner and partner MCP server. This version identifies the source package; it does not imply an npm publication.
