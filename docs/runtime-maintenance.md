# Runtime maintenance

The container uses the Node.js version pinned in `.nvmrc`. Update both Dockerfile stages and the pin together. CI checks their agreement and verifies the runtime user has uid 1001.

Refresh compatible packages with `npm update --ignore-scripts
--registry=https://registry.npmjs.org`, then run `npm run check` and `npm audit`.
The production image excludes dev dependencies, npm and Yarn.
Weekly CI repeats the audit and scans
the image for HIGH/CRITICAL vulnerabilities with published fixes; unfixable
findings remain visible in the report.

CI also checks initialization, tool listing, session cleanup and graceful SIGTERM in the actual image. Unit/integration tests cover
session limits, application slug reuse, request context and the plan/confirmation contract.
The HTTP smoke uses a dummy token and makes no Altegio API calls. It is not a
customer OAuth end-to-end test.

Production runs on both MCP VMs through `altegio-mcp-platform` Compose. Merge
and deployment need the platform's production approval. Retain the prior image and verify the customer route with an authorized identity after deployment.
