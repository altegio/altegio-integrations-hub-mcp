import { z } from 'zod';
import type { MarketplaceClient, V3RequestOptions, V3Response } from './client.js';
import { MarketplaceError } from './errors.js';
import { PendingIdempotencyError, type IdempotencyStore } from './idempotency.js';
import { planned, requireConfirmation } from './safety.js';
import { httpsUrl, mode, positiveId } from './schemas.js';
import { bodyResult, tool, type ToolSpec } from './tools.js';

export interface V3ToolDeps {
  client: MarketplaceClient;
  idempotency: IdempotencyStore;
  /** Address of the Altegio web app, where the Developer Hub lives. */
  appBase: string;
}

const partnerId = positiveId.describe(
  'Developer account ID: the same partner_id the v1 tools use; sent to API v3 as developer_id'
);
const marketplaceAppId = positiveId.describe('V3 marketplace application ID');

const capability = z
  .enum(['api', 'page', 'calendar_extension', 'team_member_oauth'])
  .describe('What the application does; drives Developer Hub hints only and grants no access');
const title = z.string().min(3).max(255).describe('Application title');
const description = z.string().nullable().describe('Application description, or null');
const hookUrl = httpsUrl.max(255).nullable();
const appIcon = z.enum([
  'calendar',
  'target',
  'cart',
  'chart',
  'boxes',
  'clock',
  'star',
  'settings',
  'list',
  'filter',
  'search',
  'user',
  'apps',
  'plus',
  'wallet',
  'checkbox',
  'bell',
  'money',
  'chat',
  'bag',
  'document',
  'globe',
  'pen',
]);

const appCreate = z
  .object({
    title,
    description: description.optional(),
    capabilities: z.array(capability).optional().describe('Defaults to []'),
  })
  .strict()
  .describe('Fields of the new application');

const appPatch = z
  .object({
    title: title.optional(),
    description: description.optional(),
    capabilities: z.array(capability).optional(),
    setup_url: hookUrl.optional().describe('HTTPS address of your setup page, or null to clear it'),
    setup_mode: z
      .enum(['tab', 'iframe'])
      .optional()
      .describe('Open setup_url in a new browser tab or in an iframe on the Settings tab'),
    webhook_url: hookUrl
      .optional()
      .describe('HTTPS address that receives the installation webhooks, or null to clear it'),
    app_icon: appIcon
      .nullable()
      .optional()
      .describe(
        'Icon from the Altegio icon set, shown next to the places of the application in Altegio; null removes it'
      ),
  })
  .strict()
  .describe('Merge patch: a field set to null is cleared, an omitted field is kept');

const functionality = z.enum([
  'campaigns',
  'service_sendings',
  'message_fallback',
  'approving',
  'returns',
  'rfm',
  'maps_reviews',
  'interceptor',
  'analytics',
  'tasks',
]);
const instruction = z.string().max(1000).nullable().optional();

const publicationFields = z
  .object({
    logo_url: z
      .string()
      .url()
      .max(255)
      .nullable()
      .optional()
      .describe(
        'URL returned by the upload of integrations_hub_v3_create_image_upload or uploaded in the Developer Hub; null removes the logo'
      ),
    slug: z
      .string()
      .regex(/^[A-Za-z0-9_]{3,200}$/)
      .optional()
      .describe('Unique card identifier in marketplace links: Latin letters, digits, underscore'),
    website_url: z.string().url().max(255).nullable().optional(),
    category_id: positiveId
      .optional()
      .describe('Active marketplace category id from integrations_hub_get_catalog_metadata'),
    functionalities: z.array(functionality).optional().describe('Only for the notify category'),
    country_ids: z
      .array(positiveId)
      .optional()
      .describe(
        'Country ids from integrations_hub_get_catalog_metadata; read-only after the card was submitted'
      ),
    monetization_type: z.enum(['free', 'paid', 'freemium']).optional(),
    price: z.string().max(255).nullable().optional().describe('Price as free text on the card'),
    trial_days: z.number().int().min(0).optional(),
    moderator_connect_instruction: instruction.describe(
      'For the moderator: how to connect the application'
    ),
    moderator_payment_instruction: instruction.describe(
      'For the moderator: how payment for the application works'
    ),
  })
  .strict();

const framePlace = z
  .enum(['appointment', 'client', 'digital_schedule', 'admin_page', 'service', 'employee'])
  .describe(
    'appointment: tab of the appointment window; client: tab of the client card; digital_schedule: panel of the digital schedule; admin_page: page in an admin menu section; service: tab in the service settings; employee: tab in the team member settings'
  );
const menuSection = z.enum([
  'overview',
  'staff',
  'clients',
  'online',
  'services',
  'storage',
  'digital_payments',
  'finances',
  'salary',
  'notifications',
  'loyalty',
  'resources',
]);

const appFrame = z
  .object({
    place: framePlace,
    is_enabled: z
      .boolean()
      .describe(
        'Whether installed businesses see the place; false keeps its title and url, but a disabled place with both empty is deleted'
      ),
    title: z
      .string()
      .trim()
      .max(30)
      .nullable()
      .optional()
      .describe('Up to 30 characters, shown to the staff; required for an enabled place'),
    url: httpsUrl
      .max(255)
      .or(z.literal(''))
      .nullable()
      .optional()
      .describe('HTTPS address of the page the frame opens; required for an enabled place'),
    show_in_appointment: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        'Only for client: also show the client tab in the appointment window; omitted means false'
      ),
    menu_section: menuSection
      .nullable()
      .optional()
      .describe('Only for admin_page and required for an enabled one: the admin menu section'),
  })
  .strict();

type Frame = z.infer<typeof appFrame>;
type FrameState = Record<
  'is_enabled' | 'title' | 'url' | 'show_in_appointment' | 'menu_section',
  string | boolean | null
>;

/** The place as the API saves it: an omitted field is reset, a blank text is null. */
function savedFrame(frame: Frame): FrameState {
  return {
    is_enabled: frame.is_enabled,
    title: frame.title?.trim() || null,
    url: frame.url?.trim() || null,
    show_in_appointment: frame.show_in_appointment ?? (frame.place === 'client' ? false : null),
    menu_section: frame.menu_section ?? null,
  };
}

function currentFrames(body: unknown): Frame[] {
  const { data } = (body ?? {}) as { data?: unknown };
  const known =
    Array.isArray(data) &&
    data.every(
      (item: Partial<Frame> | null) =>
        typeof item?.place === 'string' && typeof item.is_enabled === 'boolean'
    );
  if (!known)
    throw new MarketplaceError(
      'The API answered without the list of saved places, so the plan cannot tell what would be lost.',
      502
    );
  return data as Frame[];
}

const localeId = positiveId.describe(
  'Language id: the id of an item of integrations_hub_v3_list_publication_locales'
);

const localePatch = z
  .object({
    is_enabled: z
      .boolean()
      .optional()
      .describe(
        'true enables the language and creates its card when there is none; false disables it, keeps its fields and must be sent alone'
      ),
    title: z
      .string()
      .trim()
      .min(3)
      .max(255)
      .optional()
      .describe('3-255 characters; Latin letters only in the English card'),
    short_description: z
      .string()
      .trim()
      .min(3)
      .max(70)
      .optional()
      .describe('3-70 characters; Latin letters only in the English card'),
    full_description: z
      .string()
      .trim()
      .max(3000)
      .nullable()
      .optional()
      .describe('Up to 3000 characters; required for a public application'),
    features_description: z
      .array(z.string().max(1000))
      .max(30)
      .nullable()
      .optional()
      .describe('Feature lines; replaces the whole saved list'),
    questions: z
      .array(
        z
          .object({ question: z.string().min(3).max(100), answer: z.string().min(3).max(1000) })
          .strict()
      )
      .max(30)
      .nullable()
      .optional()
      .describe('Questions and answers; replaces the whole saved list'),
    promo_materials: z
      .array(z.object({ type: z.enum(['image', 'video']), url: httpsUrl.max(255) }).strict())
      .max(30)
      .nullable()
      .optional()
      .describe(
        'Gallery, up to 5 images and 1 video; replaces the whole saved list. An image is the url returned by the upload of integrations_hub_v3_create_image_upload, a video is an HTTPS URL; base64 is not accepted'
      ),
  })
  .strict()
  .refine((fields) => Object.keys(fields).length > 0, {
    message: 'Send at least one field of the language card',
  })
  .refine((fields) => fields.is_enabled !== false || Object.keys(fields).length === 1, {
    message: 'is_enabled: false disables the language and cannot come with other fields',
  })
  .describe('Merge patch: an omitted field is kept, null clears full_description or a list');

const NARROWING =
  'Narrowing takes effect at once: removed scopes are revoked from every live installation.';
const WIDENING =
  'Widening deletes the pending installations and reaches a live installation only when the business installs the application again.';
const FRAMES =
  'The list replaces every saved place: a place left out is deleted, [] deletes all of them, and an omitted field of a sent place is reset, not kept. Changes reach businesses that already installed the application, without reinstalling.';
const REDIRECT_URIS =
  'The list is sent whole and replaces the saved one at once: team members can no longer sign in through an address left out, and with [] nobody can sign in to the application.';
const SECRETS =
  'developer_hub_url opens the Installation token tab of the application in the Developer Hub, where the OAuth client secret is issued and the webhook secret is shown and reissued; this server never returns either secret.';
const CARD_TEXTS =
  'The English description and the translations are saved with integrations_hub_v3_update_publication_locale, one language at a time.';
const CARD_LOGO =
  'logo_url accepts only an image uploaded to Altegio: upload the file with integrations_hub_v3_create_image_upload.';
const LAST_WRITE_WINS =
  'There is no concurrent-edit check: for the fields sent the last write wins, over edits made in the Developer Hub too.';
const UNSUPPORTED_LOCALE =
  'locale_id may also be a language Altegio does not support: read integrations_hub_v3_list_publication_locales again.';

/** Quotes a value for a POSIX shell, so the command stays one command whatever the API returned. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function uploadCommand(upload: unknown): string {
  const { upload_url: url, upload_token: token } = (upload ?? {}) as Record<string, unknown>;
  if (typeof url !== 'string' || typeof token !== 'string')
    throw new MarketplaceError('The API answered without an upload address or token.', 502);
  return [
    'curl',
    `-H ${shellQuote(`Authorization: Bearer ${token}`)}`,
    `-H 'Content-Type: application/octet-stream'`,
    '--data-binary @<path-to-file>',
    shellQuote(url),
  ].join(' ');
}

function hint(error: MarketplaceError): string | undefined {
  if (error.status === 401)
    return 'Sign in again through the Integrations Hub MCP server: the token is missing, expired or revoked.';
  if (error.status === 403 && error.problem?.code === 'missing_scope')
    return `This connection lacks the required scope${error.problem.detail ? ` (${error.problem.detail})` : ''}; sign in again and approve Integrations Hub access.`;
  if (error.status === 404)
    return 'Either this connection has no Integrations Hub access, the developer account or application is not yours, the application is a v1 one, or, for the publication card and its languages, the card does not exist yet.';
  return undefined;
}

/** A 4xx answer other than 408: the API read the request and did not carry it out. */
function isDefiniteRefusal(error: unknown): boolean {
  const status = error instanceof MarketplaceError ? error.status : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408;
}

function withHint(error: unknown, notFound?: string): unknown {
  if (!(error instanceof MarketplaceError)) return error;
  const sentence = [hint(error), error.status === 404 ? notFound : undefined]
    .filter(Boolean)
    .join(' ');
  if (!sentence) return error;
  return new MarketplaceError(`${error.message}. ${sentence}`, error.status, error.details, {
    problem: error.problem,
    retryable: error.retryable,
    retryAfter: error.retryAfter,
    requestId: error.requestId,
  });
}

export function buildV3Tools({ client, idempotency, appBase }: V3ToolDeps): ToolSpec[] {
  const v3 = async (
    path: string,
    options: V3RequestOptions = {},
    notFound?: string
  ): Promise<V3Response> => {
    try {
      return await client.requestV3(path, options);
    } catch (error) {
      throw withHint(error, notFound);
    }
  };
  const appPath = (partner: number, app: number): string =>
    `/developers/${partner}/marketplace_apps/${app}`;
  const withHubUrl = (partner: number, app: unknown): unknown => {
    const id = (app as { id?: unknown } | null)?.id;
    if (typeof id !== 'number') return app;
    return {
      ...(app as Record<string, unknown>),
      developer_hub_url: new URL(`/developer_hub/${partner}/apps/${id}/installation_token`, appBase)
        .href,
    };
  };

  /** Reads at most 100 pages; the API lists oldest first, so a recent app may be past them. */
  const appsWithTitle = async (
    partner: number,
    wanted: string
  ): Promise<{ matches: Array<Record<string, unknown>>; complete: boolean }> => {
    // The API stores the title trimmed.
    const title = wanted.trim();
    const matches: Array<Record<string, unknown>> = [];
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const { body } = await v3(`/developers/${partner}/marketplace_apps`, {
        query: { limit: 100, cursor },
      });
      const list = body as { data?: unknown; has_more?: boolean; next_cursor?: string | null };
      for (const item of Array.isArray(list.data) ? list.data : []) {
        if ((item as Record<string, unknown>).title === title) matches.push(item);
      }
      if (!list.has_more || !list.next_cursor) return { matches, complete: true };
      cursor = list.next_cursor;
    }
    return { matches, complete: false };
  };

  return [
    tool(
      'integrations_hub_v3_list_apps',
      'List v3 applications',
      'List the v3 marketplace applications of a developer account, one cursor page at a time. v1 applications are not listed here; use integrations_hub_list_applications for them. Pass next_cursor as cursor while has_more is true.',
      z
        .object({
          partner_id: partnerId,
          cursor: z.string().optional().describe('next_cursor from the previous page'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Page size, 1-100; default 25'),
        })
        .strict(),
      { readOnly: true },
      async ({ partner_id, cursor, limit }) =>
        (await v3(`/developers/${partner_id}/marketplace_apps`, { query: { cursor, limit } })).body
    ),
    tool(
      'integrations_hub_v3_get_app',
      'Get a v3 application',
      `Get one v3 marketplace application: scopes, webhook and setup addresses, install link, OAuth client without its secret, readiness and publication status. ${SECRETS}`,
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        withHubUrl(partner_id, (await v3(appPath(partner_id, marketplace_app_id))).body)
    ),
    tool(
      'integrations_hub_v3_get_scope_catalog',
      'Get the scope catalog for v3 applications',
      'Get the catalog of Location scopes a v3 marketplace application may request, grouped with titles, hints and badges. Use these codes with integrations_hub_v3_replace_app_scopes.',
      z.object({}).strict(),
      { readOnly: true },
      async () => (await v3('/marketplace_app_scopes')).body
    ),
    tool(
      'integrations_hub_v3_get_publication',
      'Get a v3 Marketplace card',
      'Get the marketplace card (publication) of a v3 application with its status and readiness by section. 404 when the card has not been created yet.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(`${appPath(partner_id, marketplace_app_id)}/publication`)).body
    ),
    tool(
      'integrations_hub_v3_create_app',
      'Create a v3 application',
      `Plan or create a v3 marketplace application together with its OAuth client. This is the only tool that creates an application: v1 applications are no longer created through this server. The new application has no scopes and no publication card, and its redirect URIs are set with integrations_hub_v3_replace_app_redirect_uris. ${SECRETS} Requires a durable idempotency_key: a repeated apply with the same key returns the stored result instead of creating a second application.`,
      z
        .object({
          mode,
          partner_id: partnerId,
          app: appCreate,
          idempotency_key: z
            .string()
            .min(8)
            .max(128)
            .describe('Unique key for this creation; reuse it only to retry the same creation'),
        })
        .strict(),
      {},
      async ({ mode: applyMode, partner_id, app, idempotency_key }) => {
        const operation = 'v3_create_app';
        const path = `/developers/${partner_id}/marketplace_apps`;
        if (applyMode === 'plan') return planned({ operation, method: 'POST', path, body: app });
        const key = `${operation}:${partner_id}:${idempotency_key}`;
        const fingerprint = idempotency.fingerprint({ partner_id, app });
        return idempotency.withLock(key, async () => {
          // A stored result is private to the account: prove the caller still belongs to it.
          await v3(path, { query: { limit: 1 } });
          try {
            const previous = await idempotency.get(key, fingerprint);
            if (previous !== undefined)
              return {
                ok: true,
                applied: false,
                idempotent: true,
                operation,
                data: withHubUrl(partner_id, previous),
              };
            await idempotency.reserve(key, fingerprint);
          } catch (error) {
            if (!(error instanceof PendingIdempotencyError)) throw error;
            const search = await appsWithTitle(partner_id, app.title);
            return {
              ok: false,
              applied: false,
              operation,
              outcome_unknown: true,
              possible_matches: search.matches,
              search_complete: search.complete,
              message: search.complete
                ? 'An earlier create with this idempotency_key never recorded its outcome, so it may have created the application. Check possible_matches (applications of this account with the same title); use a new idempotency_key only if none is the wanted app.'
                : 'An earlier create with this idempotency_key never recorded its outcome, so it may have created the application. This account has more applications than the search reads (10,000), so possible_matches may miss it: check the newest applications in the Developer Hub before creating it again.',
            };
          }
          let created: V3Response;
          try {
            created = await v3(path, { method: 'POST', body: app });
          } catch (error) {
            // The API refused the request, so nothing was created and the key is free to retry.
            if (isDefiniteRefusal(error)) await idempotency.release(key, fingerprint);
            throw error;
          }
          await idempotency.put(key, fingerprint, created.body);
          return bodyResult(operation, withHubUrl(partner_id, created.body));
        });
      }
    ),
    tool(
      'integrations_hub_v3_update_app',
      'Update a v3 application',
      'Plan or change a v3 marketplace application with a merge patch: title, description, capabilities, icon, setup page, setup mode and webhook address. A field set to null is cleared; an omitted field is kept. Changing the setup page or webhook address affects every installed business, so that apply requires the exact confirmation phrase shown by plan. Scopes change only through integrations_hub_v3_replace_app_scopes.',
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          patch: appPatch,
          confirmation: z
            .string()
            .optional()
            .describe(
              'Exact phrase shown by plan mode; required when the patch changes setup_url or webhook_url'
            ),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, patch, confirmation }) => {
        const operation = 'v3_update_app';
        const path = appPath(partner_id, marketplace_app_id);
        const phrase = `UPDATE V3 APP ${marketplace_app_id}`;
        const addresses = 'setup_url' in patch || 'webhook_url' in patch;
        if (applyMode === 'plan')
          return planned({
            operation,
            method: 'PATCH',
            path,
            body: patch,
            ...(addresses
              ? {
                  warning: `Changes where every installed business is sent. Apply requires: ${phrase}`,
                }
              : {}),
          });
        if (addresses) requireConfirmation(confirmation, phrase);
        const updated = await v3(path, {
          method: 'PATCH',
          body: patch,
          contentType: 'application/merge-patch+json',
        });
        return bodyResult(operation, updated.body);
      }
    ),
    tool(
      'integrations_hub_v3_replace_app_scopes',
      'Replace v3 application scopes',
      `Plan or replace the full set of scopes a v3 application requests at installation; [] means no API access. Plan shows the current and the new set. ${NARROWING} ${WIDENING} Scope codes come from integrations_hub_v3_get_scope_catalog. Apply requires the exact confirmation phrase shown by plan.`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          scopes: z
            .array(z.string().min(1))
            .refine((items) => new Set(items).size === items.length, {
              message: 'Scopes must be unique',
            })
            .describe('The complete new set of scope codes'),
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, scopes, confirmation }) => {
        const operation = 'v3_replace_app_scopes';
        const path = `${appPath(partner_id, marketplace_app_id)}/scopes`;
        const phrase = `REPLACE SCOPES FOR V3 APP ${marketplace_app_id}`;
        if (applyMode === 'plan') {
          const { body } = await v3(appPath(partner_id, marketplace_app_id));
          const current = (body as { scopes?: unknown }).scopes;
          const currentScopes = Array.isArray(current) ? (current as string[]) : [];
          return {
            ...planned({
              operation,
              method: 'PUT',
              path,
              body: { scopes },
              warning: `Full replacement. Apply requires: ${phrase}`,
            }),
            current_scopes: currentScopes,
            proposed_scopes: scopes,
            removed: currentScopes.filter((scope) => !scopes.includes(scope)),
            added: scopes.filter((scope) => !currentScopes.includes(scope)),
            consequences: [NARROWING, WIDENING],
          };
        }
        requireConfirmation(confirmation, phrase);
        const replaced = await v3(path, { method: 'PUT', body: { scopes } });
        return bodyResult(operation, replaced.body);
      }
    ),
    tool(
      'integrations_hub_v3_get_app_redirect_uris',
      'Get v3 application redirect URIs',
      'Get the redirect URIs of the OAuth client of a v3 application: /oauth/authorize accepts only these addresses as redirect_uri when a team member signs in to the application. An application without redirect URIs returns an empty list.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(`${appPath(partner_id, marketplace_app_id)}/oauth_client/redirect_uris`)).body
    ),
    tool(
      'integrations_hub_v3_replace_app_redirect_uris',
      'Replace v3 application redirect URIs',
      `Plan or replace the full list of redirect URIs of the OAuth client of a v3 application. ${REDIRECT_URIS} Send up to 10 unique addresses: an absolute HTTPS URL, or an HTTP URL on a loopback address for native and CLI clients; wildcards, fragments and credentials are refused. Plan shows the current and the new list. Apply requires the exact confirmation phrase shown by plan.`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          redirect_uris: z
            .array(z.string().min(1))
            .max(10)
            .refine((items) => new Set(items).size === items.length, {
              message: 'Redirect URIs must be unique',
            })
            .describe('The complete new list of redirect URIs; [] removes them all'),
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, redirect_uris, confirmation }) => {
        const operation = 'v3_replace_app_redirect_uris';
        const path = `${appPath(partner_id, marketplace_app_id)}/oauth_client/redirect_uris`;
        const phrase = `REPLACE REDIRECT URIS FOR V3 APP ${marketplace_app_id}`;
        if (applyMode === 'plan') {
          const saved = ((await v3(path)).body as { redirect_uris?: unknown }).redirect_uris;
          const current = Array.isArray(saved) ? (saved as string[]) : [];
          return {
            ...planned({
              operation,
              method: 'PUT',
              path,
              body: { redirect_uris },
              warning: `Full replacement. Apply requires: ${phrase}`,
            }),
            current_redirect_uris: current,
            proposed_redirect_uris: redirect_uris,
            removed: current.filter((uri) => !redirect_uris.includes(uri)),
            added: redirect_uris.filter((uri) => !current.includes(uri)),
            consequences: [REDIRECT_URIS],
          };
        }
        requireConfirmation(confirmation, phrase);
        const replaced = await v3(path, { method: 'PUT', body: { redirect_uris } });
        return bodyResult(operation, replaced.body);
      }
    ),
    tool(
      'integrations_hub_v3_create_publication',
      'Create a v3 Marketplace card',
      `Plan or create the marketplace card of a v3 application with its first section (at least one field). Category and country ids come from integrations_hub_get_catalog_metadata. ${CARD_TEXTS} ${CARD_LOGO}`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          publication: publicationFields
            .refine((fields) => Object.keys(fields).length > 0, {
              message: 'Send at least one field of the card',
            })
            .describe('First saved section of the card'),
        })
        .strict(),
      {},
      async ({ mode: applyMode, partner_id, marketplace_app_id, publication }) => {
        const operation = 'v3_create_publication';
        const path = `${appPath(partner_id, marketplace_app_id)}/publication`;
        if (applyMode === 'plan')
          return planned({ operation, method: 'POST', path, body: publication });
        const created = await v3(path, { method: 'POST', body: publication });
        return bodyResult(operation, created.body);
      }
    ),
    tool(
      'integrations_hub_v3_update_publication',
      'Update a v3 Marketplace card',
      `Plan or change the marketplace card of a v3 application with a merge patch; a field set to null is cleared. Category and country ids come from integrations_hub_get_catalog_metadata; country_ids cannot change after the card was submitted. ${CARD_TEXTS} ${CARD_LOGO}`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          patch: publicationFields.describe('Merge patch of the card'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, patch }) => {
        const operation = 'v3_update_publication';
        const path = `${appPath(partner_id, marketplace_app_id)}/publication`;
        if (applyMode === 'plan') return planned({ operation, method: 'PATCH', path, body: patch });
        const updated = await v3(path, {
          method: 'PATCH',
          body: patch,
          contentType: 'application/merge-patch+json',
        });
        return bodyResult(operation, updated.body);
      }
    ),
    tool(
      'integrations_hub_v3_get_app_frames',
      'Get v3 application places',
      'Get the places in Altegio where a v3 application opens its page in a frame: tabs of the appointment window, client card, service and team member settings, the digital schedule panel and the page in an admin menu section. Lists saved places only, enabled and disabled; an application without places returns an empty list.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(`${appPath(partner_id, marketplace_app_id)}/frames`)).body
    ),
    tool(
      'integrations_hub_v3_replace_app_frames',
      'Replace v3 application places',
      `Plan or replace the full set of places of a v3 application. ${FRAMES} To change one place, read integrations_hub_v3_get_app_frames and send all its places back (without the object field) with that one changed. Plan shows the current and the new set, which places are deleted or turned off, and every changed field of the places kept. There is no concurrent-edit check: the last write wins, over edits made in the Developer Hub after the plan too. Apply requires the exact confirmation phrase shown by plan.`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          frames: z
            .array(appFrame)
            .refine((items) => new Set(items.map(({ place }) => place)).size === items.length, {
              message: 'Each place may appear once',
            })
            .describe('The complete new set of places'),
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, frames, confirmation }) => {
        const operation = 'v3_replace_app_frames';
        const path = `${appPath(partner_id, marketplace_app_id)}/frames`;
        const phrase = `REPLACE FRAMES FOR V3 APP ${marketplace_app_id}`;
        if (applyMode === 'plan') {
          const current = currentFrames((await v3(path)).body);
          const kept = new Map(
            frames
              .map((frame) => [frame.place, savedFrame(frame)] as const)
              .filter(([, { is_enabled, title, url }]) => is_enabled || title || url)
          );
          const changed = current.flatMap((frame) => {
            const next = kept.get(frame.place);
            if (!next) return [];
            const now = savedFrame(frame);
            const fields = (Object.keys(next) as Array<keyof FrameState>)
              .filter((field) => next[field] !== now[field])
              .map((field) => [field, { current: now[field], proposed: next[field] }] as const);
            return fields.length ? [[frame.place, Object.fromEntries(fields)] as const] : [];
          });
          return {
            ...planned({
              operation,
              method: 'PUT',
              path,
              body: { frames },
              warning: `Full replacement. Apply requires: ${phrase}`,
            }),
            current_frames: current,
            proposed_frames: frames,
            deleted: current.map(({ place }) => place).filter((place) => !kept.has(place)),
            turned_off: current
              .filter(
                ({ place, is_enabled }) => is_enabled && kept.get(place)?.is_enabled === false
              )
              .map(({ place }) => place),
            changed: Object.fromEntries(changed),
            consequences: [FRAMES],
          };
        }
        requireConfirmation(confirmation, phrase);
        const replaced = await v3(path, { method: 'PUT', body: { frames } });
        return bodyResult(operation, replaced.body);
      }
    ),
    tool(
      'integrations_hub_v3_create_image_upload',
      'Create an upload address for a v3 image',
      'Get a one-time address for uploading one image of a v3 application: the card logo or a gallery image. This call sends no file. Step 2 is yours: replace <path-to-file> in curl_command and run it in a shell, or send the same request with any HTTP client; it answers 201 with url, width and height. Pass url as logo_url to integrations_hub_v3_create_publication or integrations_hub_v3_update_publication, or as an image of promo_materials to integrations_hub_v3_update_publication_locale. The file is a PNG or JPEG of at most 12 MiB and 25 megapixels; an image with a side over 1920 pixels is scaled down. For a logo, warn the user when width and height differ: it is accepted, but it is not square. The token works once and for 15 minutes: after 401, 422 or 500 on step 2 call this tool again; after 413 send a smaller file with the same command. Without a shell or an HTTP client, upload the image in the Developer Hub.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      {},
      async ({ partner_id, marketplace_app_id }) => {
        const issued = await v3(`${appPath(partner_id, marketplace_app_id)}/image_uploads`, {
          method: 'POST',
          body: {},
        });
        return {
          ...(issued.body as Record<string, unknown>),
          curl_command: uploadCommand(issued.body),
        };
      }
    ),
    tool(
      'integrations_hub_v3_list_publication_locales',
      'List v3 Marketplace card languages',
      'List the language cards of the marketplace card of a v3 application, one per supported language; a language without a saved card has is_enabled false and empty fields. The id of an item is the locale_id of integrations_hub_v3_update_publication_locale. required_by_country_ids names the countries of the card that require the language. The English card fills the readiness section description_en, the required languages fill translations. 404 when the publication card has not been created yet.',
      z.object({ partner_id: partnerId, marketplace_app_id: marketplaceAppId }).strict(),
      { readOnly: true },
      async ({ partner_id, marketplace_app_id }) =>
        (await v3(`${appPath(partner_id, marketplace_app_id)}/publication_locales`)).body
    ),
    tool(
      'integrations_hub_v3_update_publication_locale',
      'Update a v3 Marketplace card language',
      `Plan or change one language card of a v3 application with a merge patch: texts, questions, gallery, and is_enabled to enable or disable the language. Fields of a language that is not enabled need is_enabled: true in the same patch; the English card of a public application is created by its first save. Lists replace the saved list as a whole. Plan shows the current and the new value of every field in the patch. ${LAST_WRITE_WINS}`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          locale_id: localeId,
          patch: localePatch,
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, locale_id, patch }) => {
        const operation = 'v3_update_publication_locale';
        const path = `${appPath(partner_id, marketplace_app_id)}/publication_locales/${locale_id}`;
        if (applyMode === 'plan') {
          const { body } = await v3(path, {}, UNSUPPORTED_LOCALE);
          const card = (body ?? {}) as Record<string, unknown>;
          return {
            ...planned({
              operation,
              method: 'PATCH',
              path,
              body: patch,
              ...(patch.is_enabled === false
                ? {
                    warning: 'Disables this language of the card; its texts are kept.',
                  }
                : {}),
            }),
            language: card.code,
            changes: Object.fromEntries(
              Object.entries(patch).map(([field, proposed]) => [
                field,
                { current: card[field] ?? null, proposed },
              ])
            ),
            consequences: [LAST_WRITE_WINS],
          };
        }
        const updated = await v3(
          path,
          { method: 'PATCH', body: patch, contentType: 'application/merge-patch+json' },
          UNSUPPORTED_LOCALE
        );
        return bodyResult(operation, updated.body);
      }
    ),
    tool(
      'integrations_hub_v3_submit_publication',
      'Submit a v3 Marketplace card for moderation',
      `Plan or submit the marketplace card of a v3 application for moderation. After submission country_ids can no longer change. When the card is incomplete the result lists the readiness sections with the issues to fix. ${CARD_TEXTS} Apply requires the exact confirmation phrase shown by plan.`,
      z
        .object({
          mode,
          partner_id: partnerId,
          marketplace_app_id: marketplaceAppId,
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, marketplace_app_id, confirmation }) => {
        const operation = 'v3_submit_publication';
        const publicationPath = `${appPath(partner_id, marketplace_app_id)}/publication`;
        const path = `${publicationPath}/submit`;
        const phrase = `SUBMIT V3 APP ${marketplace_app_id} FOR MODERATION`;
        if (applyMode === 'plan')
          return planned({
            operation,
            method: 'POST',
            path,
            body: {},
            warning: `After submission country_ids can no longer change. Apply requires: ${phrase}`,
          });
        requireConfirmation(confirmation, phrase);
        try {
          const submitted = await v3(path, { method: 'POST', body: {} });
          return bodyResult(operation, submitted.body);
        } catch (error) {
          if (
            !(error instanceof MarketplaceError) ||
            error.status !== 422 ||
            error.problem?.code !== 'validation_failed'
          )
            throw error;
          const { body } = await v3(publicationPath);
          return {
            ok: false,
            applied: false,
            submitted: false,
            operation,
            readiness: (body as { readiness?: { sections?: unknown } }).readiness?.sections,
            problem: error.problem,
            message:
              'The card is not ready for moderation: fix the sections whose status is fix or blocks. details and connection: integrations_hub_v3_update_publication; description_en and translations: integrations_hub_v3_update_publication_locale; developer_profile: integrations_hub_update_developer_account, or the Developer Hub when you use a personal API key.',
          };
        }
      }
    ),
  ];
}
