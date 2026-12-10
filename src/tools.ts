import { z } from 'zod';
import type { Config } from './config.js';
import { MarketplaceClient } from './client.js';
import { MarketplaceError } from './errors.js';
import { feedbackTool } from './feedback.js';
import { planned, requireConfirmation } from './safety.js';
import {
  accountPayload,
  createAccountPayload,
  createApplicationPayload,
  date,
  httpsUrl,
  mode,
  positiveId,
  updateApplicationPayload,
} from './schemas.js';

/** What the server knows about the call in progress, beyond its arguments. */
export interface ToolCall {
  /** Request, route, transport, session and client fields that tie the call's log lines together. */
  correlation: Readonly<Record<string, string | undefined>>;
}

export interface ToolSpec {
  name: string;
  description: string;
  schema: z.ZodObject<z.ZodRawShape>;
  outputSchema?: z.ZodObject<z.ZodRawShape>;
  readOnly: boolean;
  destructive: boolean;
  /** Defaults to `readOnly`. */
  idempotent?: boolean;
  /** Defaults to true: the tool reaches Altegio. */
  openWorld?: boolean;
  /** A sentence for the result's text in place of its JSON. */
  resultText?(result: unknown): string;
  handler(input: unknown, call?: ToolCall): Promise<unknown>;
}

function tool<T extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: z.ZodObject<T>,
  annotations: {
    readOnly?: boolean;
    destructive?: boolean;
    outputSchema?: z.ZodObject<z.ZodRawShape>;
  },
  handler: (input: z.infer<typeof schema>) => Promise<unknown>
): ToolSpec {
  return {
    name,
    description,
    schema,
    outputSchema: annotations.outputSchema,
    readOnly: annotations.readOnly ?? false,
    destructive: annotations.destructive ?? false,
    handler: async (input) => handler(schema.parse(input)),
  };
}

function bodyResult(operation: string, data: unknown): Record<string, unknown> {
  return { ok: true, applied: true, operation, data };
}

function pathPlan(
  operation: string,
  method: string,
  path: string,
  body?: unknown,
  warning?: string
): Record<string, unknown> {
  return planned({ operation, method, path, body, warning });
}

const entityFrame = z
  .object({
    title: z.string().min(3).max(100).describe('Tab title shown inside the entity card'),
    url: httpsUrl.describe(
      'HTTPS iframe URL. Redirects must preserve this URL origin or postMessage will fail.'
    ),
    slug: z
      .enum(['employee', 'client', 'visit'])
      .describe('Entity card where this iframe tab is shown'),
  })
  .strict();

const entityFrames = z
  .array(entityFrame)
  .max(3)
  .describe('Complete replacement set of entity iframe declarations; omitted slugs are deleted')
  .superRefine((frames, context) => {
    const seen = new Set<string>();
    frames.forEach((frame, index) => {
      if (seen.has(frame.slug)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Only one ${frame.slug} declaration is allowed per application.`,
          path: [index, 'slug'],
        });
      }
      seen.add(frame.slug);
    });
  });

const entityFrameListOutput = z
  .object({
    success: z.boolean().optional().describe('Upstream request success flag'),
    data: z.array(entityFrame).optional().describe('Current declared entity iframe definitions'),
    meta: z.unknown().optional().describe('Optional upstream response metadata'),
    error: z.string().optional().describe('Safe error message when the tool fails'),
    status: z.number().int().optional().describe('Optional upstream HTTP status on failure'),
    details: z.unknown().optional().describe('Bounded upstream error details'),
  })
  .loose()
  .describe('Developer Frames API response');

const frameMutationOutput = z
  .object({
    ok: z.literal(true).optional(),
    applied: z.boolean().optional().describe('False for a plan; true after a successful write'),
    plan: z.unknown().optional().describe('Normalized upstream request returned in plan mode'),
    operation: z.string().optional(),
    data: z.unknown().optional().describe('Raw upstream write response'),
    verification: z.unknown().optional().describe('Explicit post-write verification evidence'),
    error: z.string().optional().describe('Safe error message when the tool fails'),
    status: z.number().int().optional().describe('Optional upstream HTTP status on failure'),
    details: z.unknown().optional().describe('Bounded upstream error details'),
  })
  .loose()
  .describe('Plan/apply mutation result');

export function buildTools(config: Config, client = new MarketplaceClient(config)): ToolSpec[] {
  const owned = (partnerId: number, applicationId: number): Promise<void> =>
    client.assertOwnsApplication(partnerId, applicationId);
  const partnerAndApp = {
    partner_id: positiveId.describe('Developer account ID used for caller ownership checks'),
    application_id: positiveId.describe('Marketplace application ID owned by that account'),
  };
  const mutation = { mode };

  return [
    feedbackTool(),
    tool(
      'integrations_hub_list_developer_accounts',
      'List developer accounts owned by the current Altegio user. Secret fields in partner-system metadata are redacted.',
      z.object({}).strict(),
      { readOnly: true },
      async () => client.request('/marketplace/developers/companies', { lane: 'user' })
    ),
    tool(
      'integrations_hub_create_developer_account',
      'Plan or create a developer account. Any partner token returned upstream is redacted from the tool response.',
      z.object({ ...mutation, account: createAccountPayload }).strict(),
      {},
      async ({ mode: applyMode, account }) => {
        const path = '/marketplace/developers/companies';
        if (applyMode === 'plan')
          return pathPlan('create_developer_account', 'POST', path, account);
        return bodyResult(
          'create_developer_account',
          await client.request(path, { method: 'POST', lane: 'user', body: account })
        );
      }
    ),
    tool(
      'integrations_hub_update_developer_account',
      'Plan or replace developer-account details. Send the complete current account payload.',
      z.object({ ...mutation, partner_id: positiveId, account: accountPayload }).strict(),
      {},
      async ({ mode: applyMode, partner_id, account }) => {
        const path = `/marketplace/developers/companies/${partner_id}`;
        if (applyMode === 'plan') return pathPlan('update_developer_account', 'PUT', path, account);
        return bodyResult(
          'update_developer_account',
          await client.request(path, { method: 'PUT', lane: 'user', body: account })
        );
      }
    ),
    tool(
      'integrations_hub_delete_developer_account',
      'Delete a developer account. This is destructive and may orphan its management workflow.',
      z
        .object({ ...mutation, partner_id: positiveId, confirmation: z.string().optional() })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, confirmation }) => {
        const path = `/marketplace/developers/companies/${partner_id}`;
        if (applyMode === 'plan')
          return pathPlan('delete_developer_account', 'DELETE', path, undefined, 'Destructive');
        requireConfirmation(confirmation, `DELETE DEVELOPER ACCOUNT ${partner_id}`);
        return bodyResult(
          'delete_developer_account',
          await client.request(path, { method: 'DELETE', lane: 'user' })
        );
      }
    ),
    tool(
      'integrations_hub_list_applications',
      'List applications in a developer account, including card configuration, permissions, system-user ID, short links, and moderation state. Secret fields are redacted.',
      z.object({ partner_id: positiveId }).strict(),
      { readOnly: true },
      async ({ partner_id }) =>
        client.request(`/marketplace/developers/companies/${partner_id}/applications`, {
          lane: 'user',
        })
    ),
    tool(
      'integrations_hub_get_application',
      'Get one owned application by filtering the authoritative developer-account application list.',
      z.object(partnerAndApp).strict(),
      { readOnly: true },
      async ({ partner_id, application_id }) => {
        const applications = await client.ownedApplications(partner_id);
        const application = applications.find((item) => Number(item.id) === application_id);
        if (!application)
          throw new MarketplaceError(
            `Application ${application_id} not found in developer account ${partner_id}.`,
            404
          );
        return application;
      }
    ),
    tool(
      'integrations_hub_get_catalog_metadata',
      'Get current Marketplace categories, channels, functionalities, and the general country dictionary used by application/account country IDs.',
      z.object({}).strict(),
      { readOnly: true },
      async () => {
        const [categories, countries, channels, functionalities] = await Promise.all([
          client.request('/marketplace/applications/categories', { lane: 'user' }),
          client.request('/countries', { lane: 'user' }),
          client.request('/marketplace/applications/channels', { lane: 'user' }),
          client.request('/marketplace/applications/functionalities', { lane: 'user' }),
        ]);
        return { categories, countries, channels, functionalities };
      }
    ),
    tool(
      'integrations_hub_list_available_rights',
      'Return the current hierarchical permission dictionary available to Marketplace system users.',
      z.object({ partner_id: positiveId }).strict(),
      { readOnly: true },
      async ({ partner_id }) =>
        client.request(
          `/marketplace/developers/companies/${partner_id}/applications/available_rights`,
          { lane: 'user' }
        )
    ),
    tool(
      'integrations_hub_create_application',
      'Plan or create a draft Marketplace application. Creation is naturally idempotent by slug within the developer account.',
      z
        .object({ ...mutation, partner_id: positiveId, application: createApplicationPayload })
        .strict(),
      {},
      async ({ mode: applyMode, partner_id, application }) => {
        const path = `/marketplace/developers/companies/${partner_id}/applications`;
        if (applyMode === 'plan') return pathPlan('create_application', 'POST', path, application);
        const existing = (await client.ownedApplications(partner_id)).find(
          (item) => item.slug === application.slug
        );
        if (existing)
          return {
            ok: true,
            applied: false,
            idempotent: true,
            operation: 'create_application',
            data: existing,
          };
        return bodyResult(
          'create_application',
          await client.request(path, { method: 'POST', lane: 'user', body: application })
        );
      }
    ),
    tool(
      'integrations_hub_update_application',
      'Plan or replace the complete Marketplace card and technical settings. Apply requires exact confirmation because omitted collections are cleared.',
      z
        .object({
          ...mutation,
          ...partnerAndApp,
          application: updateApplicationPayload,
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true },
      async ({ mode: applyMode, partner_id, application_id, application, confirmation }) => {
        await owned(partner_id, application_id);
        const path = `/marketplace/developers/companies/${partner_id}/applications/${application_id}`;
        if (applyMode === 'plan')
          return pathPlan(
            'update_application',
            'PUT',
            path,
            application,
            `Full replacement. Apply requires: UPDATE APPLICATION ${application_id}`
          );
        requireConfirmation(confirmation, `UPDATE APPLICATION ${application_id}`);
        return bodyResult(
          'update_application',
          await client.request(path, { method: 'PUT', lane: 'user', body: application })
        );
      }
    ),
    tool(
      'integrations_hub_save_moderation_instructions',
      'Plan or save connection and payment instructions before submitting an application for moderation.',
      z
        .object({
          ...mutation,
          ...partnerAndApp,
          connect_instruction: z.string().max(1000),
          payment_instruction: z.string().max(1000),
        })
        .strict(),
      {},
      async ({
        mode: applyMode,
        partner_id,
        application_id,
        connect_instruction,
        payment_instruction,
      }) => {
        await owned(partner_id, application_id);
        const path = `/marketplace/developers/companies/${partner_id}/applications/${application_id}/moderation`;
        const body = { connect_instruction, payment_instruction };
        if (applyMode === 'plan')
          return pathPlan('save_moderation_instructions', 'PUT', path, body);
        return bodyResult(
          'save_moderation_instructions',
          await client.request(path, { method: 'PUT', lane: 'user', body })
        );
      }
    ),
    tool(
      'integrations_hub_submit_for_moderation',
      'Plan or submit a fully configured application for Marketplace moderation.',
      z.object({ ...mutation, ...partnerAndApp, confirmation: z.string().optional() }).strict(),
      {},
      async ({ mode: applyMode, partner_id, application_id, confirmation }) => {
        await owned(partner_id, application_id);
        const path = `/marketplace/developers/companies/${partner_id}/applications/${application_id}/moderation/start`;
        if (applyMode === 'plan') return pathPlan('submit_for_moderation', 'POST', path);
        requireConfirmation(confirmation, `SUBMIT APPLICATION ${application_id} FOR MODERATION`);
        return bodyResult(
          'submit_for_moderation',
          await client.request(path, { method: 'POST', lane: 'user' })
        );
      }
    ),
    tool(
      'integrations_hub_list_entity_frames',
      'List declared employee/client/visit iframe definitions. Declarations are copied to a location only during a later application installation.',
      z.object(partnerAndApp).strict(),
      { readOnly: true, outputSchema: entityFrameListOutput },
      async ({ partner_id, application_id }) => {
        await owned(partner_id, application_id);
        return client.request(
          `/marketplace/developers/companies/${partner_id}/applications/${application_id}/frames`,
          { lane: 'user' }
        );
      }
    ),
    tool(
      'integrations_hub_replace_entity_frames',
      'Plan or replace the full employee/client/visit declaration set. Omitted slugs are deleted. Existing installations are not updated or backfilled.',
      z
        .object({
          ...mutation,
          ...partnerAndApp,
          frames: entityFrames,
          confirmation: z
            .string()
            .optional()
            .describe('Exact phrase shown by plan mode and required by apply mode'),
        })
        .strict(),
      { destructive: true, outputSchema: frameMutationOutput },
      async ({ mode: applyMode, partner_id, application_id, frames, confirmation }) => {
        await owned(partner_id, application_id);
        const path = `/marketplace/developers/companies/${partner_id}/applications/${application_id}/frames`;
        const body = { frames };
        if (applyMode === 'plan')
          return pathPlan(
            'replace_entity_frames',
            'POST',
            path,
            body,
            'Full replacement: omitted declarations are deleted. Empty frames deletes all declarations. Existing installations are unchanged. Redirects must stay on each declared iframe origin.'
          );
        requireConfirmation(confirmation, `REPLACE FRAMES FOR APPLICATION ${application_id}`);
        const write = await client.request(path, { method: 'POST', lane: 'user', body });
        const declaredFrames = await client.request(path, { lane: 'user' }).catch(() => undefined);
        return {
          ok: true,
          applied: true,
          operation: 'replace_entity_frames',
          data: write,
          verification: {
            declarations_read_back_succeeded: declaredFrames !== undefined,
            declarations_read_back: declaredFrames,
            existing_installations_updated: false,
            note: 'The Developer Frames API exposes declarations, not effective per-location frames.',
          },
        };
      }
    ),
    tool(
      'integrations_hub_get_statistics',
      'Get owned-application views, pending grants, activations, new payments, and uninstalls for a date range.',
      z.object({ ...partnerAndApp, date_from: date, date_to: date }).strict(),
      { readOnly: true },
      async ({ partner_id, application_id, date_from, date_to }) => {
        await owned(partner_id, application_id);
        return client.request(
          `/marketplace/developers/companies/${partner_id}/applications/main_stats`,
          { lane: 'user', query: { application_id, date_from, date_to } }
        );
      }
    ),
    tool(
      'integrations_hub_get_conversion_statistics',
      'Get application and category-average Marketplace funnel conversion series.',
      z
        .object({
          ...partnerAndApp,
          conversion: z.enum([
            'open_pending',
            'show_open',
            'active_payed',
            'pending_active',
            'pending_payed',
          ]),
          granularity: z.enum(['day', 'week', 'month']).default('day'),
          date_from: date,
          date_to: date,
        })
        .strict(),
      { readOnly: true },
      async ({ partner_id, application_id, conversion, granularity, date_from, date_to }) => {
        await owned(partner_id, application_id);
        return client.request(
          `/marketplace/developers/companies/${partner_id}/applications/conversion_stats`,
          {
            lane: 'user',
            query: { application_id, slug: conversion, granularity, date_from, date_to },
          }
        );
      }
    ),
    tool(
      'integrations_hub_list_reviews',
      'List public reviews for a Marketplace application.',
      z
        .object({ application_id: positiveId, page: z.number().int().positive().default(1) })
        .strict(),
      { readOnly: true },
      async ({ application_id, page }) =>
        client.request(`/marketplace/applications/${application_id}/reviews`, {
          lane: 'public',
          query: { page },
        })
    ),
  ];
}
