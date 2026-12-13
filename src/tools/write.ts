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
import {
  applyDraft,
  chooseFreePackage,
  expandImagePaths,
  formFields,
  MAX_IMAGES,
  newDraft,
  nextStepAfterDelivery,
  publishDraft,
  renderDraft,
  renderFields,
  saveDraft,
  setPickupOnly,
  setShipping,
  deliveryPage,
  missingShippingDetails,
  PACKAGE_SIZES,
  PACKAGE_SIZE_TEXT,
  SellerAddress,
  uploadImages,
  validateDraft,
} from '../create.js';
import { DbaError, Http } from '../http.js';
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
        'Mark one of the user\'s own ads as sold, undo sold, hide it from search, show it again, or delete it. ' +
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

  server.registerTool(
    'dba_draft_ad',
    {
      title: 'Draft a new DBA ad',
      description:
        'Create or update a private draft of a new ad on DBA Markedspladsen (not published, only the user sees it under My items, Kladde). ' +
        'Leave out draft to start a new one; pass draft to change it. Uploads local images, saves, and returns DBA\'s own check, ' +
        'the category\'s extra fields (brand, condition, size, ...) with their allowed values, and the draft as it would be published. ' +
        'Category: a value from dba_filters (deepest level, e.g. "2.93.3215.43" Bærbare computere). ' +
        'Publishing is a separate step: dba_publish_ad.',
      inputSchema: {
        draft: z.string().optional().describe('Draft id from an earlier dba_draft_ad call'),
        title: z.string().min(1).max(200).optional(),
        description: z.string().min(1).max(10_000).optional(),
        price: z.number().int().min(0).max(100_000_000).optional().describe('Price in DKK'),
        giveaway: z.boolean().optional().describe('Give it away for free (Gives væk) instead of selling'),
        category: z.string().optional().describe('Category value from dba_filters'),
        attributes: z
          .record(z.string(), z.union([z.string(), z.number()]))
          .optional()
          .describe('Extra fields by name, values from the field list, e.g. {"condition": 3, "laptops_brand": 631}; "" removes one'),
        images: z
          .array(z.string())
          .max(MAX_IMAGES)
          .optional()
          .describe('Absolute paths of local image files or folders (all images in a folder, by name), in display order; replaces the draft\'s images (pass [] to clear)'),
        postalcode: z.string().regex(/^\d{4}$/).optional().describe('Where you sell from; default is your profile\'s'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ draft, images, ...input }) => {
      try {
        const expandedImages = images !== undefined ? (images.length > 0 ? await expandImagePaths(images) : []) : undefined;
        let id: string;
        if (draft) {
          id = parseItemId(draft);
          const ad = await getMyAd(http, id);
          if (ad.state.type !== 'DRAFT') throw new DbaError(`Ad ${id} is not a draft (it is ${ad.state.label}). Use dba_edit_ad for published ads.`);
        } else {
          id = await newDraft(http);
        }
        const uploaded =
          expandedImages !== undefined ? (expandedImages.length > 0 ? await uploadImages(http, id, expandedImages) : []) : undefined;
        const current = (await validateDraft(http, id)).item;
        const data = applyDraft(current.data, input);
        if (uploaded !== undefined) data.image = uploaded;
        await saveDraft(http, id, data);
        const { item, violations } = await validateDraft(http, id);
        const fields = await formFields(http, id);
        return ok(
          [
            draft ? `Draft ${id} updated.` : `New draft ${id} created (private).`,
            '',
            renderDraft(id, item.data, fields),
            '',
            violations.length
              ? `DBA needs these fixed before it can be published:\n${renderViolations(violations)}`
              : 'DBA\'s check passed. To publish, show the user this draft and call dba_publish_ad after they say yes.',
            fields.length ? `\nFields for this category (name "label": value=meaning):\n${renderFields(fields)}` : undefined,
            '\nA draft nobody wants can be removed with dba_ad_action action=delete.',
          ]
            .filter((x) => x !== undefined)
            .join('\n'),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'dba_publish_ad',
    {
      title: 'Publish my DBA draft',
      description:
        'Publish a draft made with dba_draft_ad, exactly as it is stored, so it goes live on DBA. ' +
        'It takes DBA\'s whole flow: the commit, delivery and the free Basis package. Delivery is pick-up only by default ' +
        '("Jeg kan ikke sende varen"); with shipping set it uses DBA shipping (Fiks færdig) with the user\'s saved name, phone and address, ' +
        'and the buyer pays the freight. It never buys a paid package or extra. Without confirm it only shows the draft, DBA\'s check ' +
        'and the delivery choice. ' +
        CONFIRM_NOTE,
      inputSchema: {
        draft: z.string().describe('Draft id'),
        shipping: z
          .object({
            size: z.enum(PACKAGE_SIZES).describe(Object.entries(PACKAGE_SIZE_TEXT).map(([k, v]) => `${k} = ${v}`).join('; ')),
            buyNow: z.boolean().optional().describe('true (default): fixed price or bids ("Fast pris eller modtag bud"); false: bids only'),
            sellerPaysShipping: z.boolean().optional().describe('Seller pays the freight, taken off the sale price. Only if the user asks.'),
            alsoPickup: z.boolean().optional().describe('Also allow pick-up / direct deals. Default false.'),
          })
          .optional()
          .describe('Leave out for pick-up only. Set to send with DBA shipping (Fiks færdig).'),
        confirm: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ draft, shipping, confirm }) => {
      try {
        const id = parseItemId(draft);
        const ad = await getMyAd(http, id);
        if (ad.state.type !== 'DRAFT') return ok(`Ad ${id} is not a draft (it is ${ad.state.label}). Nothing to publish.`);
        const { item, violations } = await validateDraft(http, id);
        if (violations.length) return ok(`Not ready, DBA needs these fixed first (use dba_draft_ad):\n${renderViolations(violations)}`);
        if (shipping && item.data.trade_type === 'GIVEAWAY') return ok('A giveaway cannot use DBA shipping. Publish it pick-up only.');
        let deliveryText = 'Delivery: pick-up only (no DBA shipping).';
        let sender: SellerAddress | undefined;
        if (shipping) {
          const page = await deliveryPage(http, id);
          sender = page.address;
          const missing = missingShippingDetails(sender);
          if (missing.length) {
            return ok(`DBA shipping needs your ${missing.join(', ')}, and DBA has none saved. Add them once on dba.dk, or publish pick-up only.`);
          }
          deliveryText = [
            `Delivery: DBA shipping (Fiks færdig), package ${PACKAGE_SIZE_TEXT[shipping.size]}.`,
            `Selling: ${shipping.buyNow === false ? 'bids only (Modtag kun bud)' : 'fixed price or bids (Køb nu)'}.`,
            shipping.sellerPaysShipping ? 'You pay the freight: it is taken off the sale price.' : 'The buyer pays the freight.',
            shipping.alsoPickup ? 'Pick-up is also allowed.' : undefined,
            'Sent from your saved DBA address; the buyer sees your name and address after buying.',
          ]
            .filter(Boolean)
            .join(' ');
        }
        if (!confirm) {
          return ok(
            [
              'PREVIEW, nothing published. This goes live on DBA:',
              '',
              renderDraft(id, item.data),
              '',
              deliveryText,
              'Package: free Basis (0 kr), no paid extras.',
              CONFIRM_NOTE,
            ].join('\n'),
          );
        }
        const res = await publishDraft(http, id);
        if (!res.published) return ok(`DBA did not publish it:\n${renderViolations(res.violations)}`);
        const steps: string[] = ['Committed the draft.'];
        let after = await getMyAd(http, id).catch(() => undefined);
        if (!after || after.state.type === 'DRAFT') {
          if (shipping && sender) {
            await setShipping(http, id, shipping, sender);
            steps.push(`Delivery set to DBA shipping (${shipping.size}).`);
          } else {
            await setPickupOnly(http, id);
            steps.push('Delivery set to pick-up only.');
          }
          const next = await nextStepAfterDelivery(http, id);
          if (next && /choose-products/.test(next)) {
            const pkg = await chooseFreePackage(http, id);
            if (pkg.status === 'none') {
              return ok(
                [
                  ...steps,
                  `NOT LIVE: DBA offers no free package for this ad (${pkg.offered.join(', ') || 'none listed'}). Nothing was bought.`,
                  `Finish it on dba.dk if you want: https://www.dba.dk/recommerce/choose-products?adId=${id}&funnel=recommerce`,
                ].join('\n'),
              );
            }
            steps.push(pkg.status === 'ordered' ? `Chose the free ${pkg.name} package (0 kr).` : `Package already chosen: ${pkg.name}.`);
          }
          after = await getMyAd(http, id).catch(() => undefined);
        }
        const live = after && after.state.type !== 'DRAFT';
        return ok(
          [
            ...steps,
            live
              ? `Published: "${res.data.title}" (${id}). ${after!.state.type === 'PENDING' ? 'DBA is reviewing it (Under gennemgang); that usually takes minutes.' : ''}`.trim()
              : `NOT LIVE YET: the ad is still a draft. Finish it on dba.dk: https://www.dba.dk/recommerce/create/${id}`,
            after ? renderSummary(after) : undefined,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (e) {
        return fail(e);
      }
    },
  );
}
