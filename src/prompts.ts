/** Guided workflows offered as MCP prompts. */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export function sellPromptText(item: string, photos?: string, writeEnabled = true): string {
  return [
    `Help me sell this on DBA: ${item}.`,
    photos ? `Photos: ${photos}` : 'Ask me where the photos are on my computer (a folder is fine).',
    '',
    'Steps:',
    '1. Ask only what you need: model or size details, condition (are there scratches?), what comes with it, anything wrong with it. Look at the photos to confirm the model and condition, and ask if they disagree.',
    '2. dba_price_check with mustContain set to the model words, so other models and accessories are left out. Suggest a price and say why.',
    '3. dba_filters for the category (the deepest level that fits); prefer the one most comparable listings use.',
    '4. Write a short, honest Danish title and description: what it is, condition, what is included and not included.',
    writeEnabled
      ? '5. dba_draft_ad with the photos. Set the category fields it lists (condition etc.). Fix anything DBA\'s check reports.\n' +
        '6. Show me the whole draft, and publish with dba_publish_ad only after I say yes. Ask me if I want pick-up only or DBA shipping (and which package size). Always the free package.'
      : '5. Writing is off (DBA_ENABLE_WRITE is not set), so give me the text to paste into dba.dk myself.',
    'Use Danish on DBA, and talk to me in the language I write in.',
  ].join('\n');
}

export function registerPrompts(server: McpServer, writeEnabled: boolean): void {
  server.registerPrompt(
    'sell_item',
    {
      title: 'Sell something on DBA',
      description: 'Price check, category, ad text, private draft with photos, then publish after your yes.',
      argsSchema: {
        item: z.string().describe('What you are selling, e.g. "Apple Watch Series 5 44 mm with extra strap"'),
        photos: z.string().optional().describe('Folder or files with the photos'),
      },
    },
    ({ item, photos }) => ({ messages: [{ role: 'user', content: { type: 'text', text: sellPromptText(item, photos, writeEnabled) } }] }),
  );
}
