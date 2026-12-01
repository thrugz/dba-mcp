/**
 * Tools that change the user's DBA ads. Only registered when DBA_ENABLE_WRITE=1.
 * Every tool previews first; it acts only when called again with confirm=true,
 * which the client must only do after the user approved that exact change.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  ACTIONS,
  applyChanges,
  describeChanges,
  getEditorItem,
  getMyAd,
  performAction,
  pickAction,
  renderSummary,
  renderViolations,
  saveEdit,
  validateEdit,
} from '../account.js';
import { Http } from '../http.js';
import { parseItemId } from '../item.js';
import { fail, ok } from './result.js';

const CONFIRM_NOTE =
  'Set confirm=true only after the user has seen this preview and said yes to this exact change in the conversation.';

export function registerWriteTools(server: McpServer, http: Http): void {
  server.registerTool(
    'dba_ad_action',
    {
      title: 'Change the status of my DBA ad',
      description:
        'Mark one of the user\'s own ads as sold, hide it from search, show it again, republish it, or delete it. ' +
        'Without confirm it only previews. ' +
        CONFIRM_NOTE,
      inputSchema: {
        ad: z.string().describe('Ad id or dba.dk URL'),
        action: z.enum(Object.keys(ACTIONS) as [string, ...string[]]),
        confirm: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ ad, action, confirm }) => {
      try {
        const id = parseItemId(ad);
        const summary = await getMyAd(http, id);
        const a = pickAction(summary, action);
        if (!a) {
          return ok(
            `DBA does not offer "${action}" for this ad right now. Allowed: ${summary.actions.map((x) => `${x.name} (${x.label})`).join(', ')}.`,
          );
        }
        const what = `${ACTIONS[action]!.describe}: "${summary.data.title}" (${id})`;
        if (!confirm) {
          return ok(
            [
              `PREVIEW, nothing changed. This will ${what}.`,
              action === 'delete' ? 'Deleting cannot be undone.' : undefined,
              renderSummary(summary),
              CONFIRM_NOTE,
            ]
              .filter(Boolean)
              .join('\n'),
          );
        }
        await performAction(http, summary, a);
        const after = await getMyAd(http, id).catch(() => undefined);
        return ok([`Done: ${a.label} on "${summary.data.title}" (${id}).`, after ? renderSummary(after) : undefined].filter(Boolean).join('\n'));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_edit_ad',
    {
      title: 'Edit my DBA ad',
      description:
        'Change the title, description or price of one of the user\'s own ads. ' +
        'Without confirm it shows the changes and DBA\'s own check of them, and saves nothing. ' +
        CONFIRM_NOTE,
      inputSchema: {
        ad: z.string().describe('Ad id or dba.dk URL'),
        title: z.string().min(1).max(200).optional(),
        description: z.string().min(1).max(10_000).optional().describe('The full new description (replaces the old one)'),
        price: z.number().int().min(0).max(100_000_000).optional().describe('New price in DKK'),
        confirm: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ ad, title, description, price, confirm }) => {
      try {
        const id = parseItemId(ad);
        const changes = { title, description, price };
        const item = await getEditorItem(http, id);
        const diff = describeChanges(item.data, changes);
        if (diff.length === 0) return ok('Nothing to change: the ad already has these values.');
        const data = applyChanges(item.data, changes);
        const violations = await validateEdit(http, id, item, data);
        if (violations.length) {
          return ok(`DBA would reject this edit, nothing saved:\n${renderViolations(violations)}\n\nChanges:\n${diff.join('\n')}`);
        }
        if (!confirm) {
          return ok([`PREVIEW, nothing saved. DBA's check passed. Changes to ad ${id}:`, ...diff, '', CONFIRM_NOTE].join('\n'));
        }
        const res = await saveEdit(http, id, item, data);
        if (!res.saved) return ok(`DBA did not save the edit:\n${renderViolations(res.violations)}`);
        const fresh = await getEditorItem(http, id);
        const stillDiff = describeChanges(fresh.data, changes);
        return ok(
          stillDiff.length === 0
            ? `Saved. Ad ${id} now has the new ${Object.entries(changes).filter(([, v]) => v !== undefined).map(([k]) => k).join(', ')}.\nhttps://www.dba.dk/recommerce/forsale/item/${id}`
            : `DBA accepted the request, but the ad does not show all changes yet:\n${stillDiff.join('\n')}\nCheck it on https://www.dba.dk/my-items`,
        );
      } catch (e) {
        return fail(e);
      }
    },
  );
}
