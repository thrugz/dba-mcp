import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Http, SessionProvider } from '../src/http.js';
import { dbaLocalToDisplay, listConversations, readConversation, renderGroups, renderMessages, sendMessage } from '../src/messages.js';

const session: SessionProvider = { cookieHeader: async () => 'sid=1', onSetCookie: async () => undefined };
const CID = 'TestConversationId0123456789abcdefABCDEF_-xyz';

function fakeDba() {
  const calls: { url: string; method: string; body?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, method: String(init.method), body: init.body as string | undefined });
    if (url.endsWith('/my-items')) return new Response('<script>{"userId":"100000001","csrfToken":"t"}</script>', { status: 200 });
    if (url.includes('/conversationgroups')) {
      return Response.json([
        {
          groupBasis: { itemInfo: { itemId: '10000003', title: 'Testreol', status: { text: 'Solgt' }, isOwner: true } },
          conversations: [
            { conversationId: CID, itemId: '10000003', lastMessageDate: '2026-11-15T08:19:08.493928', lastMessagePreview: 'Fint\nVi ses', lastMessageOutgoing: false, partnerName: 'Kim T', partnerEidVerified: true, partnerRatingScore: '10', partnerRatingCount: 1, unseenCounter: 0 },
          ],
        },
      ]);
    }
    if (url.includes('/messages?')) {
      return Response.json({
        messageResponseList: [
          { id: '1', body: 'Er den til salg?', type: 'textMessage', sent: '2026-11-14T19:33:41.7', outgoing: false, attachments: [] },
          { id: '2', body: 'Ja', type: 'textMessage', sent: '2026-11-14T19:40:00.0', outgoing: true, partnerRead: true, attachments: [] },
        ],
      });
    }
    if (init.method === 'POST') return Response.json({ id: 'x' }, { status: 201 });
    return new Response('nope', { status: 500 });
  }) as unknown as typeof fetch;
  return { calls, http: new Http({ minGapMs: 0, fetchImpl, session }) };
}

test('lists conversations keyed on the user id from My items', async () => {
  const { calls, http } = fakeDba();
  const groups = await listConversations(http);
  assert.match(calls[1]!.url, /\/messages\/api\/conversations\/users\/100000001\/conversationgroups\?offset=0&limit=20/);
  const text = renderGroups(groups);
  assert.match(text, /Testreol \[10000003\] \(your ad \| Solgt\)/);
  assert.match(text, /Kim T, MitID verified, rating 10\/10 \(1\) \| 15\/11 2026 08:19/);
  assert.match(text, /Them: Fint Vi ses/);
  assert.equal(renderGroups(groups, { unreadOnly: true }), 'No unread messages.');
});

test('reads a conversation without marking it read', async () => {
  const { calls, http } = fakeDba();
  const msgs = await readConversation(http, CID);
  assert.ok(calls.every((c) => !c.url.endsWith('/read')));
  assert.equal(renderMessages(msgs), '14/11 2026 19:33 Them:\nEr den til salg?\n\n14/11 2026 19:40 You (read):\nJa');
  await assert.rejects(readConversation(http, '../../evil'), /not a DBA conversation id/);
});

test('sends a text message with the web app payload', async () => {
  const { calls, http } = fakeDba();
  await sendMessage(http, CID, 'Hej, den er stadig til salg');
  const post = calls.find((c) => c.method === 'POST')!;
  assert.equal(post.url, `https://www.dba.dk/messages/api/conversations/users/100000001/conversations/${CID}/messages`);
  const body = JSON.parse(post.body!);
  assert.equal(body.body, 'Hej, den er stadig til salg');
  assert.equal(body.messageType, 'textMessage');
  assert.deepEqual(body.attachments, []);
  assert.match(body.clientMessageId, /^[0-9a-f-]{36}$/);
});

test('DBA local times display as dd/mm YYYY', () => {
  assert.equal(dbaLocalToDisplay('2026-11-15T08:19:08.493928'), '15/11 2026 08:19');
  assert.equal(dbaLocalToDisplay('2026-07-01T22:30:00Z'), '02/07 2026 00:30');
});
