# Changelog

## Unreleased

- Add ten tools for v3 applications on the Integrations Hub API v3, a v3 request lane with `problem+json` errors, and an optional partner token for v3-only stdio use.
- Add image upload and language cards for v3 applications (`integrations_hub_v3_create_image_upload`, `integrations_hub_v3_list_publication_locales`, `integrations_hub_v3_update_publication_locale`), so an application reaches moderation without the Developer Hub except for its secrets.
- Add the places of v3 applications: `integrations_hub_v3_get_app_frames` and `integrations_hub_v3_replace_app_frames`.
- Remove `integrations_hub_create_application`: applications are created only as v3, with `integrations_hub_v3_create_app`, and the server asks no version question. The other v1 tools are unchanged and keep managing existing v1 applications.
- Optionally check on every HTTP tool call that the caller's token carries Integrations Hub access (`INTEGRATIONS_HUB_REQUIRE_HUB_GRANT`).
- Move to Node.js 26 LTS (also tested on Node.js 24), npm 12, TypeScript 6, ESLint 10 and Vitest 5.
- Migrate to the split MCP SDK v2 packages while retaining the existing protocol flow.
- Revalidate ownership before replaying payments and durably reserve payment/refund operations before sending writes.
- Isolate HTTP identities from local stdio configuration, validate Host/Origin, propagate cancellation and hide HTTP parser diagnostics.
- Add package exports, isolated tarball checks, a generated tool inventory, container verification and contributor/release guidance.
- Write one masked, bounded `tool_error` line to the server log for every tool call that ends with an error.
- Give every tool a human-readable `title`, sent both at the top level of the tool and in its annotations.
- Name the person behind an Altegio access token in `X-Altegio-User-Id` and `X-Altegio-User-Email` on HTTP responses, as Pro does, so the platform proxy logs Integrations Hub calls under the user instead of a token pseudonym.

## 0.1.0

Initial developer-owner and partner MCP server. This version identifies the source package; it does not imply an npm publication.
