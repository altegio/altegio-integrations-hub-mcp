# Changelog

## Unreleased

- Add ten tools for v3 applications on the Integrations Hub API v3, a v3 request lane with `problem+json` errors, and an optional partner token for v3-only stdio use.
- Remove `integrations_hub_create_application`: applications are created only as v3, with `integrations_hub_v3_create_app`, and the server asks no version question. The other v1 tools are unchanged and keep managing existing v1 applications.
- Optionally check on every HTTP tool call that the caller's token carries Integrations Hub access (`INTEGRATIONS_HUB_REQUIRE_HUB_GRANT`).
- Move to Node.js 26 LTS (also tested on Node.js 24), npm 12, TypeScript 6, ESLint 10 and Vitest 5.
- Migrate to the split MCP SDK v2 packages while retaining the existing protocol flow.
- Revalidate ownership before replaying payments and durably reserve payment/refund operations before sending writes.
- Isolate HTTP identities from local stdio configuration, validate Host/Origin, propagate cancellation and hide HTTP parser diagnostics.
- Add package exports, isolated tarball checks, a generated tool inventory, container verification and contributor/release guidance.
- Write one masked, bounded `tool_error` line to the server log for every tool call that ends with an error.
- Name the person behind an Altegio access token in `X-Altegio-User-Id` and `X-Altegio-User-Email` on HTTP responses, as Pro does, so the platform proxy logs Integrations Hub calls under the user instead of a token pseudonym.
- Never run a tool call that was cancelled while it waited for the identity lookup or the Hub grant check.
- Bound the identity lookup: at most 32 at once, none for a request refused without a session, and no wait for a notification, a batch, `GET` or `DELETE`, so it no longer causes a 409 on a reopened stream, an orphaned session or a slow shutdown.

## 0.1.0

Initial developer-owner and partner MCP server. This version identifies the source package; it does not imply an npm publication.
