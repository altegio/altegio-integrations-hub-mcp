# Changelog

## Unreleased

- Move to Node.js 26 LTS (also tested on Node.js 24), npm 12, TypeScript 6, ESLint 10 and Vitest 5.
- Migrate to the split MCP SDK v2 packages while retaining the existing protocol flow.
- Limit the server to 18 developer tools for account and application management, moderation submission, frame declarations, analytics, reviews and feedback.
- Breaking: the installation, payment, discount, tariff, SMS sender, notification channel, chat notification, sidebar frame, location webhook and lifecycle callback tools are removed. The server no longer reads a developer account's partner-system credential, calls the application host, or keeps payment state on disk.
- Breaking: the `altegio://integrations-hub/webhooks` resource is removed.
- Breaking: the `integrations_hub_safe_draft_rollout` prompt takes only `partner_id` and stops at moderation submission; `location_id` is ignored.
- Breaking: `integrations_hub_create_developer_account` rejects `account.partner_token`. The server cannot bind an existing partner system to a new account.
- Isolate HTTP identities from local stdio configuration, validate Host/Origin, propagate cancellation and hide HTTP parser diagnostics.
- Add package exports, isolated tarball checks, a generated tool inventory, container verification and contributor/release guidance.

## 0.1.0

Initial developer-owner and partner MCP server. This version identifies the source package; it does not imply an npm publication.
