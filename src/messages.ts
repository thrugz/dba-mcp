/**
 * DBA messages ("Beskeder"): conversations grouped by ad, reading a conversation,
 * and sending a reply. Same endpoints as DBA's messaging web app. Reading does
 * not mark anything as read (that is a separate call this does not make).
 */

import { randomUUID } from 'node:crypto';
import { parseJson } from './account.js';
import { formatDate } from './format.js';
import { DbaError, Http } from './http.js';

export interface ConversationSummary {
  conversationId: string;
  itemId: string;
  lastMessageDate?: string;
  lastMessagePreview?: string;
  lastMessageOutgoing?: boolean;
  partnerName?: string;
  partnerEidVerified?: boolean;
  partnerMemberSince?: number;
  partnerRatingScore?: string;
  partnerRatingCount?: number;
  unseenCounter?: number;
}

export interface ConversationGroup {
  groupBasis: {
    itemInfo?: {
      itemId: string;
      title?: string;
      status?: { text?: string };
      isOwner?: boolean;
    };
  };
  totalUnseenCounter?: number;
  totalNumberOfConversations?: number;
  conversations: ConversationSummary[];
}

export interface Message {
  id: string;
  body: string;
  type: string; // textMessage, systemMessage, ...
  sent: string;
  outgoing: boolean;
  read?: boolean;
  partnerRead?: boolean;
  attachments?: { name?: string; contentType?: string }[];
  typeProperties?: { displayName?: string; header?: string };
}

let cachedUserId: string | undefined;

export function clearUserIdCache(): void {
  cachedUserId = undefined;
}

/** The numeric DBA user id the messaging API is keyed on, read from the My items page. */
export async function userId(http: Http): Promise<string> {
  if (cachedUserId) return cachedUserId;
  const r = await http.authed('GET', '/my-items', { accept: 'text/html' });
  const m = r.text.match(/"userId"\s*:\s*"?(\d+)/);
  if (r.status !== 200 || !m) throw new DbaError('Could not find your DBA user id (not logged in?). Run `dba-mcp login`.');
  cachedUserId = m[1]!;
  return cachedUserId;
}

/** DBA sends local Copenhagen times without an offset, e.g. "2026-11-15T08:19:08.493928". */
export function dbaLocalToDisplay(s: string | undefined): string | undefined {
  if (!s) return undefined;
  if (/[zZ]|[+-]\d\d:?\d\d$/.test(s)) return formatDate(Date.parse(s));
  const m = s.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/);
  return m ? `${m[3]}/${m[2]} ${m[1]} ${m[4]}:${m[5]}` : s;
}

function base(uid: string): string {
  return `/messages/api/conversations/users/${uid}`;
}

const CONVERSATION_ID = /^[A-Za-z0-9_-]{20,200}$/;

function checkId(id: string): string {
  if (!CONVERSATION_ID.test(id)) throw new DbaError(`"${id}" is not a DBA conversation id.`);
  return id;
}

export async function listConversations(http: Http, opts: { offset?: number; limit?: number } = {}): Promise<ConversationGroup[]> {
  const uid = await userId(http);
  const p = new URLSearchParams({
    offset: String(opts.offset ?? 0),
    limit: String(opts.limit ?? 20),
    numberOfConversationsInGroup: '10',
  });
  const r = await http.authed('GET', `${base(uid)}/conversationgroups?${p}`);
  if (r.status !== 200) throw new DbaError(`Listing your messages failed (${r.status}).`, r.status);
  return parseJson<ConversationGroup[]>(r.text, 'your messages');
}

export async function readConversation(http: Http, conversationId: string): Promise<Message[]> {
  const uid = await userId(http);
  const p = new URLSearchParams({ order: 'asc', size: '50' });
  const r = await http.authed('GET', `${base(uid)}/conversations/${checkId(conversationId)}/messages?${p}`);
  if (r.status === 404) throw new DbaError('Conversation not found.', 404);
  if (r.status !== 200) throw new DbaError(`Reading the conversation failed (${r.status}).`, r.status);
  return parseJson<{ messageResponseList?: Message[] }>(r.text, 'the conversation').messageResponseList ?? [];
}

export async function sendMessage(http: Http, conversationId: string, body: string): Promise<void> {
  const uid = await userId(http);
  const payload = {
    clientMessageId: randomUUID(),
    body,
    messageType: 'textMessage',
    sent: new Date().toISOString(),
    attachments: [],
  };
  const r = await http.authed('POST', `${base(uid)}/conversations/${checkId(conversationId)}/messages`, {
    body: JSON.stringify(payload),
    headers: { referer: 'https://www.dba.dk/messages' },
  });
  if (r.status === 404) throw new DbaError('The other person is no longer on DBA, or the conversation is gone.', 404);
  if (r.status === 403) throw new DbaError('DBA refused to send (403). It may want MitID verification for messaging; do it once on dba.dk.', 403);
  if (r.status < 200 || r.status >= 300) throw new DbaError(`Sending failed (${r.status}).`, r.status);
}

export function renderGroups(groups: ConversationGroup[], opts: { unreadOnly?: boolean; ad?: string } = {}): string {
  const lines: string[] = [];
  for (const g of groups) {
    const info = g.groupBasis.itemInfo;
    if (opts.ad && info?.itemId !== opts.ad) continue;
    const convs = g.conversations.filter((c) => !opts.unreadOnly || (c.unseenCounter ?? 0) > 0);
    if (convs.length === 0) continue;
    const role = info?.isOwner ? 'your ad' : 'their ad';
    const status = info?.status?.text ? ` | ${info.status.text}` : '';
    lines.push(`## ${info?.title ?? '(ad)'} [${info?.itemId ?? '?'}] (${role}${status})`);
    for (const c of convs) {
      const unread = c.unseenCounter ? ` | ${c.unseenCounter} unread` : '';
      const who = [c.partnerName, c.partnerEidVerified ? 'MitID verified' : undefined, c.partnerRatingCount ? `rating ${c.partnerRatingScore}/10 (${c.partnerRatingCount})` : undefined]
        .filter(Boolean)
        .join(', ');
      const preview = (c.lastMessagePreview ?? '').replace(/\s+/g, ' ').slice(0, 120);
      lines.push(`- ${who} | ${dbaLocalToDisplay(c.lastMessageDate) ?? ''}${unread}\n  ${c.lastMessageOutgoing ? 'You' : 'Them'}: ${preview}\n  conversation: ${c.conversationId}`);
    }
  }
  return lines.length ? lines.join('\n') : opts.unreadOnly ? 'No unread messages.' : 'No conversations.';
}

export function renderMessages(msgs: Message[]): string {
  if (msgs.length === 0) return '(no messages)';
  return msgs
    .map((m) => {
      const who = m.type === 'systemMessage' ? `DBA (${m.typeProperties?.displayName ?? 'system'})` : m.outgoing ? 'You' : 'Them';
      const att = m.attachments?.length ? ` [${m.attachments.length} attachment(s)]` : '';
      const seen = m.outgoing && m.partnerRead ? ' (read)' : '';
      return `${dbaLocalToDisplay(m.sent)} ${who}${seen}:${att}\n${m.body}`;
    })
    .join('\n\n');
}
