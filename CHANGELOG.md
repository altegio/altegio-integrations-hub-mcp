# Changelog

## Unreleased

- Add ten tools for v3 applications on the Integrations Hub API v3, a v3 request lane with `problem+json` errors, and an optional partner token for v3-only stdio use.
- Ask the user for the application version before either create tool applies. The v1 tool schemas are unchanged; v1 creation now stops when the user picks v3 or does not answer.
- Optionally check on every HTTP tool call that the caller's token carries Integrations Hub access (`INTEGRATIONS_HUB_REQUIRE_HUB_GRANT`).
- Move to Node.js 26 LTS (also tested on Node.js 24), npm 12, TypeScript 6, ESLint 10 and Vitest 5.
- Migrate to the split MCP SDK v2 packages while retaining the existing protocol flow.
- Revalidate ownership before replaying payments and durably reserve payment/refund operations before sending writes.
- Isolate HTTP identities from local stdio configuration, validate Host/Origin, propagate cancellation and hide HTTP parser diagnostics.
- Add package exports, isolated tarball checks, a generated tool inventory, container verification and contributor/release guidance.
- Write one masked, bounded `tool_error` line to the server log for every tool call that ends with an error.

## 0.1.0

Initial developer-owner and partner MCP server. This version identifies the source package; it does not imply an npm publication.
