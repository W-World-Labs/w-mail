import { DurableObject } from 'cloudflare:workers';
import PostalMime from 'postal-mime';
import type { Env, Mailbox, Principal, ReadAudit, SendContent, SendJob, PublicSendJob, DeliveryEvent, SystemDeliveryInput, SystemDeliveryRecord, SystemDeliveryReceipt, SendHistoryOptions } from './types';
import {SEND_STATUSES,DELIVERY_STATUSES} from './types';
import { base64, check, directory, email, equal, fault, hash, id, operationActor, publicPrincipal, recipients, unbase64 } from './util';
import { deliveryFingerprint, providerError, PROVIDER_REJECTIONS, sendProvider, systemMailboxId, W_ID_SENDER_PROJECT } from './delivery';
import {resolveRecipient} from './identity';

const LOCAL_SEND_ERRORS = ['authorization_revoked_or_unavailable', 'sending_disabled', 'pre_submission_check_failed', 'provider_result_unknown', 'interrupted_submission', 'review_rejected'];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", mdash: '—', ndash: '–', hellip: '…', copy: '©',
};

function stripBlocks(input: string, openRe: RegExp, closeTag: string): string {
  let out = '';
  let pos = 0;
  const lower = input.toLowerCase();
  while (pos < input.length) {
    openRe.lastIndex = pos;
    const match = openRe.exec(input);
    if (!match) { out += input.slice(pos); break; }
    out += input.slice(pos, match.index) + ' ';
    const end = lower.indexOf(closeTag, match.index + match[0].length);
    if (end === -1) break;
    pos = end + closeTag.length;
  }
  return out;
}

function htmlToText(html: string): string {
  let sample = html.length > 131072 ? html.slice(0, 131072) : html;
  sample = stripBlocks(sample, /<!--/g, '-->');
  for (const tag of ['script', 'style', 'head', 'title', 'noscript']) {
    sample = stripBlocks(sample, new RegExp(`<${tag}\\b[^>]*>`, 'gi'), `</${tag}>`);
  }
  const stripped = sample
    .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|header|footer)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]{2,10}));/gi, (full, hex, dec, named) => {
      if (hex || dec) {
        const cp = hex ? parseInt(hex, 16) : Number(dec);
        return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : '';
      }
      return HTML_ENTITIES[String(named).toLowerCase()] ?? full;
    });
  return stripped.replace(/[ \t\f\v]+/g, ' ').replace(/\r?\n[ \t]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

interface StoredMessage {
  id: string; direction: 'inbound' | 'outbound'; messageId: string; from: string; to: string[];
  subject: string; text: string; html?:string; receivedAt: number; rawKey?: string; inReplyTo?: string;
  envelopeFrom?: string; replyTo?: string[]; autoReplyAllowed?: boolean;
  displayName?: string; hasHtml?: boolean;
  attachments: { id: string; key: string; name: string; type: string; size: number }[];
  folder: 'inbox' | 'sent' | 'archive' | 'trash'; read: boolean; starred: boolean; threadId: string;
}
interface Receipt { id: string; mailbox: Mailbox; rawKey: string; from: string; to: string; receivedAt: number; attempts: number; size?: number; error?: string }

export class MailboxDO extends DurableObject<Env> {
  private sql: SqlStorage;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, message_id TEXT NOT NULL, received_at INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS message_rfcid ON messages(message_id);
      CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sends (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS send_review_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, job_id TEXT NOT NULL, decision TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS system_sends (id TEXT PRIMARY KEY, operation_id TEXT UNIQUE NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery_events (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS uploads (key TEXT PRIMARY KEY, size INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS send_history ON sends(json_extract(data,'$.createdAt') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS system_send_history ON system_sends(json_extract(data,'$.createdAt') DESC,id DESC);
      CREATE INDEX IF NOT EXISTS send_operation_id ON operations(json_extract(result,'$.id'));
      CREATE INDEX IF NOT EXISTS message_folder_seq ON messages(json_extract(data,'$.folder'),seq DESC);
      CREATE INDEX IF NOT EXISTS message_thread_seq ON messages(json_extract(data,'$.threadId'),seq);
      CREATE INDEX IF NOT EXISTS message_starred_seq ON messages(json_extract(data,'$.starred'),seq DESC);
      CREATE INDEX IF NOT EXISTS message_unread_seq ON messages(json_extract(data,'$.read'),seq DESC);
      CREATE INDEX IF NOT EXISTS send_status ON sends(status);
      CREATE INDEX IF NOT EXISTS send_review_state ON sends(json_extract(data,'$.review.state'));
      CREATE INDEX IF NOT EXISTS send_mapping_pending ON sends(json_extract(data,'$.mappingPending'));
      CREATE INDEX IF NOT EXISTS system_send_status ON system_sends(status);
      CREATE INDEX IF NOT EXISTS system_send_mapping ON system_sends(json_extract(data,'$.mappingPending'));
      CREATE INDEX IF NOT EXISTS receipt_status ON receipts(status);`);
  }
  private async wake(delay = 1000): Promise<void> {
    const at = await this.ctx.storage.getAlarm();
    if (at === null || at > Date.now() + delay) await this.ctx.storage.setAlarm(Date.now() + delay);
  }
  reserveInbound(mb: Mailbox, receiptId: string, rawKey: string, from: string, to: string, size: number): void {
    this.ctx.storage.transactionSync(() => {
      if (this.sql.exec('SELECT id FROM receipts WHERE id=?', receiptId).toArray().length) return;
      const used = this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key=\'inbound_bytes\'').toArray()[0]?.value ?? '0';
      const uploads = this.sql.exec<{ n: number }>('SELECT COALESCE(SUM(size),0) AS n FROM uploads').one().n;
      check(Number.isSafeInteger(size) && size >= 0 && Number(used) + uploads + size <= 500 * 1024 * 1024, 507, 'mailbox_storage_limit');
      const receipt: Receipt = { id: receiptId, mailbox: mb, rawKey, from, to, receivedAt: Date.now(), attempts: 0, size };
      this.sql.exec('INSERT INTO receipts VALUES(?,?,?)', receiptId, 'storing', JSON.stringify(receipt));
      this.sql.exec('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'inbound_bytes', String(Number(used) + size));
    });
  }
  async reserveUpload(actor: Principal, mailboxId: string, key: string, size: number, draft: boolean): Promise<void> {
    await directory(this.env).authorize(actor, draft ? 'drafts:write' : 'messages:send', mailboxId);
    this.ctx.storage.transactionSync(() => {
      if (this.sql.exec('SELECT key FROM uploads WHERE key=?', key).toArray().length) return;
      const inbound = Number(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='inbound_bytes'").toArray()[0]?.value ?? 0);
      const uploads = this.sql.exec<{ n: number }>('SELECT COALESCE(SUM(size),0) AS n FROM uploads').one().n;
      check(Number.isSafeInteger(size) && size >= 0 && inbound + uploads + size <= 500 * 1024 * 1024, 507, 'mailbox_storage_limit');
      this.sql.exec('INSERT INTO uploads VALUES(?,?)', key, size);
    });
  }
  async accept(mb: Mailbox, receiptId: string, rawKey: string, from: string, to: string, receivedAt = Date.now()): Promise<void> {
    const existing = this.sql.exec<{ status: string }>('SELECT status FROM receipts WHERE id=?', receiptId).toArray()[0];
    if (existing && ['parsed', 'quarantined'].includes(existing.status)) return;
    await this.wake();
    const receipt: Receipt = { id: receiptId, mailbox: mb, rawKey, from, to, receivedAt, attempts: 0 };
    this.sql.exec('INSERT INTO receipts VALUES(?,?,?) ON CONFLICT(id) DO NOTHING', receiptId, 'pending', JSON.stringify(receipt));
    this.sql.exec('UPDATE receipts SET status=\'pending\' WHERE id=? AND status=\'storing\'', receiptId);
    this.sql.exec('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO NOTHING', 'mailbox', JSON.stringify(mb));
  }
  async listMessages(actor: Principal, mailboxId: string, options: { before?: number; after?: number; folder: string; query: string }): Promise<{ messages: (Omit<StoredMessage, 'text' | 'html' | 'rawKey'> & { cursor: number })[]; nextBefore: number | null; nextAfter: number | null }> {
    await directory(this.env).authorize(actor, 'messages:read', mailboxId, {kind:'messages'});
    check(['all', 'inbox', 'sent', 'archive', 'trash', 'starred', 'unread'].includes(options.folder), 400, 'invalid_folder');
    check(options.query.length <= 200, 400, 'query_too_long');
    const where: string[] = [], params: (string | number)[] = [];
    if (options.folder === 'starred') where.push("json_extract(data,'$.starred')=1 AND json_extract(data,'$.folder')!='trash'");
    else if (options.folder === 'unread') where.push("json_extract(data,'$.read')=0 AND json_extract(data,'$.folder')!='trash'");
    else if (options.folder !== 'all') { where.push("json_extract(data,'$.folder')=?"); params.push(options.folder); }
    if (options.before !== undefined) { where.push('seq<?'); params.push(options.before); }
    if (options.after !== undefined) { where.push('seq>?'); params.push(options.after); }
    if (options.query) {
      where.push("(instr(lower(json_extract(data,'$.subject')),lower(?))>0 OR instr(lower(json_extract(data,'$.text')),lower(?))>0 OR instr(lower(json_extract(data,'$.from')),lower(?))>0 OR instr(lower(COALESCE(json_extract(data,'$.displayName'),'')),lower(?))>0)");
      params.push(options.query, options.query, options.query, options.query);
    }
    const order = options.after !== undefined ? 'ASC' : 'DESC';
    const rows = this.sql.exec<{ seq: number; data: string }>(`SELECT seq,data FROM messages${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY seq ${order} LIMIT 51`, ...params).toArray();
    const items = rows.slice(0, 50).map(r => { const { text, html:_html, rawKey: _, ...item } = JSON.parse(r.data) as StoredMessage; return { ...item, preview: text.replace(/\s+/g, ' ').slice(0, 160), cursor: r.seq }; });
    return { messages: items, nextBefore: rows.length > 50 && order === 'DESC' ? items.at(-1)!.cursor : null,
      nextAfter: order === 'ASC' ? (items.at(-1)?.cursor ?? options.after ?? 0) : (items[0]?.cursor ?? 0) };
  }
  async updateMessage(actor: Principal, mailboxId: string, messageId: string, patch: Record<string, unknown>): Promise<StoredMessage> {
    await directory(this.env).authorize(actor, 'messages:write', mailboxId);
    const row = this.sql.exec<{ data: string }>('SELECT data FROM messages WHERE id=?', messageId).toArray()[0]; check(row, 404, 'message_not_found');
    const message = JSON.parse(row.data) as StoredMessage;
    check(Object.keys(patch).length > 0 && Object.keys(patch).every(k => ['folder', 'read', 'starred'].includes(k)), 400, 'invalid_message_patch');
    if (patch.folder !== undefined) { check(['inbox','sent','archive','trash'].includes(patch.folder as string), 400, 'invalid_folder'); message.folder = patch.folder as StoredMessage['folder']; }
    if (patch.read !== undefined) { check(typeof patch.read === 'boolean', 400, 'invalid_read'); message.read = patch.read; }
    if (patch.starred !== undefined) { check(typeof patch.starred === 'boolean', 400, 'invalid_starred'); message.starred = patch.starred; }
    this.sql.exec('UPDATE messages SET data=? WHERE id=?', JSON.stringify(message), message.id); return message;
  }
  async thread(actor: Principal, mailboxId: string, threadId: string): Promise<StoredMessage[]> {
    await directory(this.env).authorize(actor, 'messages:read', mailboxId, {kind:'thread',id:threadId});
    return this.sql.exec<{ data: string }>("SELECT data FROM messages WHERE json_extract(data,'$.threadId')=? ORDER BY seq LIMIT 200", threadId).toArray().map(r => JSON.parse(r.data));
  }
  async getMessage(actor: Principal, mailboxId: string, messageId: string, kind: ReadAudit['kind'] = 'message'): Promise<StoredMessage> {
    await directory(this.env).authorize(actor, 'messages:read', mailboxId, {kind,id:messageId});
    const row = this.sql.exec<{ data: string }>('SELECT data FROM messages WHERE id=?', messageId).toArray()[0];
    check(row, 404, 'message_not_found'); return JSON.parse(row.data) as StoredMessage;
  }
  async getBody(actor: Principal, mailboxId: string, messageId: string): Promise<{ html: string | null; text: string; truncated: boolean; inlineImages: { cid: string; attachmentId: string; type: string }[] }> {
    const message = await this.getMessage(actor, mailboxId, messageId, 'body');
    if (!message.rawKey) return { html: message.html ?? null, text: message.text, truncated: false, inlineImages: [] };
    const raw = await this.env.RAW.get(message.rawKey); check(raw, 404, 'raw_not_found');
    // On-demand extraction supports P1 messages too, without rewriting stored mail.
    const parsed = await PostalMime.parse(await raw.arrayBuffer());
    const html = parsed.html || null, limit = 1024 * 1024;
    return { html: html?.slice(0, limit) ?? null, text: parsed.text || '', truncated: (html?.length ?? 0) > limit,
      inlineImages: parsed.attachments.flatMap((a, i) => a.contentId && /^image\/(png|jpeg|gif|webp|avif)$/i.test(a.mimeType)
        ? [{ cid: a.contentId.replace(/^<|>$/g, ''), attachmentId: String(i), type: a.mimeType }] : []) };
  }
  async createDraft(actor: Principal, mailboxId: string, content: SendContent, key: string): Promise<{ id: string; content: SendContent }> {
    await directory(this.env).authorize(actor, 'drafts:write', mailboxId);
    const payloadHash = await hash(JSON.stringify(content));
    const opKey = `draft:${operationActor(actor)}:${key}`;
    const old = this.operation(opKey, payloadHash); if (old) return JSON.parse(old);
    const draft = { id: id(), content };
    return this.ctx.storage.transactionSync(() => {
      const previous = this.operation(opKey, payloadHash); if (previous) return JSON.parse(previous) as typeof draft;
      this.sql.exec('INSERT INTO drafts VALUES(?,?)', draft.id, JSON.stringify(draft));
      this.sql.exec('INSERT INTO operations VALUES(?,?,?)', opKey, payloadHash, JSON.stringify(draft)); return draft;
    });
  }
  async listDrafts(actor: Principal, mailboxId: string): Promise<unknown[]> {
    await directory(this.env).authorize(actor, 'drafts:write', mailboxId);
    return this.sql.exec<{ data: string }>('SELECT data FROM drafts ORDER BY rowid DESC LIMIT 100').toArray().map(r => JSON.parse(r.data));
  }
  async changeDraft(actor: Principal, mailboxId: string, draftId: string, content: SendContent | null): Promise<void> {
    await directory(this.env).authorize(actor, 'drafts:write', mailboxId);
    check(this.sql.exec('SELECT id FROM drafts WHERE id=?', draftId).toArray().length, 404, 'draft_not_found');
    if (content) this.sql.exec('UPDATE drafts SET data=? WHERE id=?', JSON.stringify({ id: draftId, content }), draftId);
    else this.sql.exec('DELETE FROM drafts WHERE id=?', draftId);
  }
  private operation(key: string, payloadHash: string): string | undefined {
    const row = this.sql.exec<{ payload_hash: string; result: string }>('SELECT payload_hash,result FROM operations WHERE key=?', key).toArray()[0];
    check(!row || row.payload_hash === payloadHash, 409, 'idempotency_conflict'); return row?.result;
  }
  private systemRecord(selector:string):SystemDeliveryRecord|undefined {
    const row=this.sql.exec<{data:string}>('SELECT data FROM system_sends WHERE id=? OR operation_id=?',selector,selector).toArray()[0];
    return row ? JSON.parse(row.data) : undefined;
  }
  private saveSystem(job:SystemDeliveryRecord):void {
    job.updatedAt=Date.now();this.sql.exec('UPDATE system_sends SET status=?,data=? WHERE id=?',job.status,JSON.stringify(job),job.id);
  }
  private systemReceipt(job:SystemDeliveryRecord):SystemDeliveryReceipt {
    const safe:SystemDeliveryReceipt={id:job.id,mailboxId:job.mailboxId,projectId:job.projectId,category:'security',eventId:job.eventId,
      eventType:job.eventType,attemptId:job.attemptId,status:job.status,createdAt:job.createdAt,updatedAt:job.updatedAt,
      providerId:job.providerId,error:job.error,delivery:{status:job.delivery.status,at:job.delivery.at}};
    return safe.status==='submitting' && safe.updatedAt<=Date.now()-30000 ? {...safe,status:'unknown',error:'interrupted_submission'} : safe;
  }
  private systemPublicJob(job:SystemDeliveryRecord):PublicSendJob {
    const receipt=this.systemReceipt(job);
    return {id:receipt.id,mailboxId:receipt.mailboxId,actor:{kind:'system',producer:'w-id',projectId:receipt.projectId},status:receipt.status,
      createdAt:receipt.createdAt,updatedAt:receipt.updatedAt,providerId:receipt.providerId,error:receipt.error,recipients:{recipient:receipt.delivery},
      operationId:job.operationId,context:{eventId:receipt.eventId,eventType:receipt.eventType,attemptId:receipt.attemptId}};
  }
  getSystemDelivery(selector:string):SystemDeliveryReceipt {
    const job=this.systemRecord(selector);check(job,404,'send_not_found');
    return this.systemReceipt(job);
  }
  private deliveryLog(job:SendJob|SystemDeliveryRecord):void {
    const system='category' in job;
    const projectId=system?job.projectId:job.actor.kind==='project'?job.actor.projectId:undefined;
    if(!projectId)return;
    const context=system?job:job.context;
    const error=job.error && [...PROVIDER_REJECTIONS,...LOCAL_SEND_ERRORS,'delivery_expired','daily_recipient_limit','system_sender_unavailable'].includes(job.error)
      ? job.error : job.error ? 'provider_result_unknown' : undefined;
    const deliveryCounts:Record<string,number>={};
    if(!system)for(const recipient of Object.values(job.recipients))deliveryCounts[recipient.status]=(deliveryCounts[recipient.status] ?? 0)+1;
    console.log(JSON.stringify({event:'mail.delivery.state',projectId,mailboxId:job.mailboxId,jobId:job.id,
      eventId:context?.eventId ?? job.id,eventType:context?.eventType ?? 'mail.send',attemptId:context?.attemptId ?? job.id,
      category:system?'security':'business',status:job.status,providerId:job.providerId,error,
      ...(system?{deliveryStatus:job.delivery.status}:{deliveryCounts})}));
  }
  async deliverSystem(input:SystemDeliveryInput):Promise<SystemDeliveryReceipt> {
    // Validate the operator-owned binding before any control-plane intent write.
    await directory(this.env).systemMailbox();
    const fingerprint=await deliveryFingerprint(this.env,'payload',input),old=this.systemRecord(input.eventId);
    if(old){check(equal(old.fingerprint,fingerprint),409,'idempotency_conflict');return this.getSystemDelivery(input.eventId);}
    const mailboxId=systemMailboxId(this.env);
    const jobId=(await hash(`${mailboxId}:system:w-id:${input.eventId}`)).slice(0,32);
    const recipientDigest=await deliveryFingerprint(this.env,'recipient',[jobId,input.to]);
    await this.wake(30000);
    const job=this.ctx.storage.transactionSync(()=>{
      const prior=this.systemRecord(input.eventId);
      if(prior){check(equal(prior.fingerprint,fingerprint),409,'idempotency_conflict');return null;}
      const now=Date.now();
      const record:SystemDeliveryRecord={id:jobId,operationId:input.eventId,mailboxId,projectId:W_ID_SENDER_PROJECT,
        category:'security',eventId:input.eventId,eventType:input.eventType,attemptId:input.attemptId,expiresAt:input.expiresAt,
        fingerprint,recipientDigest,status:'submitting',createdAt:now,updatedAt:now,delivery:{status:'queued',at:now}};
      this.sql.exec('INSERT INTO system_sends VALUES(?,?,?,?)',record.id,record.operationId,record.status,JSON.stringify(record));return record;
    });
    if(!job)return this.getSystemDelivery(input.eventId);
    this.deliveryLog(job);
    let attempted=false;
    try {
      check(this.env.SENDING_ENABLED==='true',503,'sending_disabled');
      check(input.expiresAt>Date.now(),410,'delivery_expired');
      const mb=await directory(this.env).reserveSystemDelivery(job.id);
      // Directory RPC can yield past the unknown/expiry boundary. Once that
      // boundary was exposed, this original request must not resume sending.
      const ready=this.ctx.storage.transactionSync(()=>{
        const current=this.systemRecord(job.id)!;
        if(current.status!=='submitting')return false;
        if(current.updatedAt<=Date.now()-30000){current.status='unknown';current.error='interrupted_submission';}
        else if(current.expiresAt<=Date.now()){current.status='cancelled';current.error='delivery_expired';}
        else return true;
        this.saveSystem(current);this.deliveryLog(current);return false;
      });
      if(!ready)return this.getSystemDelivery(input.eventId);
      // No identity callback and no durable content queue: W-ID owns its outbox.
      // The only provider call receives this request's in-memory content.
      attempted=true;
      const result=await sendProvider(this.env,{from:mb.address,to:[input.to],subject:input.subject,
        ...(input.text===undefined?{}:{text:input.text}),...(input.html===undefined?{}:{html:input.html}),
        headers:{'X-W-Mail-Send-ID':job.id,'Auto-Submitted':'auto-generated'}});
      job.providerId=result.messageId;job.status='submitted';job.mappingPending=true;this.saveSystem(job);this.deliveryLog(job);
      try{
        await directory(this.env).registerProvider(result.messageId,mb.id,job.id);
        const latest=this.systemRecord(job.id)!;delete latest.mappingPending;this.saveSystem(latest);
      }catch{/* alarm repairs mapping, never delivery */}
    } catch(error) {
      if(attempted){job.error=providerError(error);job.status=PROVIDER_REJECTIONS.includes(job.error)?'failed':'unknown';}
      else {
        const current=this.systemRecord(job.id)!;if(current.status!=='submitting')return this.systemReceipt(current);
        const code=fault(error).code;job.error=['delivery_expired','daily_recipient_limit','system_sender_unavailable','sending_disabled'].includes(code)?code:'pre_submission_check_failed';job.status='cancelled';
      }
      this.saveSystem(job);this.deliveryLog(job);
    }
    return this.getSystemDelivery(input.eventId);
  }
  async enqueue(actor: Principal, mailboxId: string, content: SendContent, key: string): Promise<PublicSendJob> {
    check(!this.env.W_ID_DELIVERY_MAILBOX_ID || mailboxId !== this.env.W_ID_DELIVERY_MAILBOX_ID, 403, 'system_sender_restricted');
    const authority = directory(this.env);
    const access = await authority.authorize(actor, 'messages:send', mailboxId), mb = access.mailbox!;
    check(this.env.SENDING_ENABLED === 'true', 503, 'sending_not_enabled');
    const payloadHash = await hash(JSON.stringify(content)), opKey = `send:${operationActor(actor)}:${key}`;
    const previous = this.operation(opKey, payloadHash);
    if (previous) return this.publicJob(this.readJob(JSON.parse(previous).id));
    // Deterministic across concurrent submissions and retries of the same key.
    const jobId = (await hash(`${mailboxId}:${opKey}`)).slice(0, 32);
    const peers: string[] = [];
    if (content.inReplyTo) {
      const parent = this.sql.exec<{ data: string }>('SELECT data FROM messages WHERE message_id=? AND json_extract(data,\'$.direction\')=\'inbound\' LIMIT 1', content.inReplyTo).toArray()[0];
      if (parent) {
        const original = JSON.parse(parent.data) as StoredMessage;
        if (actor.kind !== 'user') check(original.autoReplyAllowed === true, 403, 'automatic_reply_not_allowed');
        peers.push(...(original.replyTo?.length ? original.replyTo : [original.from]).map(a => a.toLowerCase()));
      }
    }
    if (access.grant?.recipientMode === 'reply') check(recipients(content).length === 1, 403, 'reply_single_recipient_required');
    const held=await authority.reserveSend(actor, mailboxId, jobId, payloadHash, recipients(content), peers);
    await this.wake();
    const result = this.ctx.storage.transactionSync(() => {
      const old = this.operation(opKey, payloadHash);
      if (old) return this.readJob(JSON.parse(old).id);
      const now = Date.now();
      const {context,...body}=content;
      const job: SendJob = { id: jobId, mailboxId, actor, content:body, context, payloadHash, operationId:key, status: 'queued', createdAt: now, updatedAt: now,
        ...(held?{review:{state:'pending' as const,reason:'platform_frequency' as const,requestedAt:now}}:{}),
        recipients: Object.fromEntries(recipients(content).map(r => [r, { status: 'queued', at: now }])) };
      this.sql.exec('INSERT INTO sends VALUES(?,?,?)', job.id, job.status, JSON.stringify(job));
      this.sql.exec('INSERT INTO operations VALUES(?,?,?)', opKey, payloadHash, JSON.stringify({ id: job.id }));
      this.sql.exec('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'mailbox', JSON.stringify(mb));
      return job;
    });
    this.deliveryLog(result);return this.publicJob(result);
  }
  private publicJob(job: SendJob): PublicSendJob {
    let operationId=job.operationId;
    if(!operationId){
      const operation=this.sql.exec<{key:string}>("SELECT key FROM operations WHERE json_extract(result,'$.id')=? AND key LIKE 'send:%' LIMIT 1",job.id).toArray()[0];
      operationId=operation?.key.slice(operation.key.lastIndexOf(':')+1);
    }
    if(!operationId || !/^[A-Za-z0-9_-]{8,128}$/.test(operationId))operationId=undefined;
    if (job.actor.kind === 'project') {
      const { actor: _proof, content: _body, payloadHash: _hash, mappingPending: _mp, ...metadata } = job;
      // mail:send includes delivery metadata, never message bodies or credential
      // proof. Provider error context is not a public diagnostic surface.
      const error = job.error && (PROVIDER_REJECTIONS.includes(job.error) || LOCAL_SEND_ERRORS.includes(job.error))
        ? job.error : job.error ? 'provider_result_unknown' : undefined;
      const target = job.content.recipientTarget;
      return { ...metadata, operationId, actor: publicPrincipal(job.actor), error,
        ...(target ? { recipientUserId: target.userId, recipients: { ['user:' + target.userId]: job.recipients[target.address] } } : {}) };
    }
    const { mappingPending: _mp, ...safeJob } = job;
    return { ...safeJob, operationId, actor: publicPrincipal(job.actor) };
  }
  private readJob(jobId: string): SendJob {
    const row = this.sql.exec<{ data: string }>('SELECT data FROM sends WHERE id=?', jobId).toArray()[0];
    check(row, 404, 'send_not_found'); return JSON.parse(row.data) as SendJob;
  }
  private saveJob(job: SendJob): void {
    job.updatedAt = Date.now(); this.sql.exec('UPDATE sends SET status=?,data=? WHERE id=?', job.status, JSON.stringify(job), job.id);
    this.deliveryLog(job);
  }
  private reviewMetadata(job:SendJob,mb:Mailbox) {
    return {id:job.id,mailboxId:job.mailboxId,platformId:mb.ownerKind==='project'?mb.ownerId:'w-mail',ownerKind:mb.ownerKind ?? 'user',
      status:job.status,createdAt:job.createdAt,updatedAt:job.updatedAt,recipientCount:Object.keys(job.recipients).length,review:job.review};
  }
  async listSendReviews(actor:Principal,mailboxId:string,before?:number) {
    const mb=await directory(this.env).authorizeSendReview(actor,mailboxId);
    check(before===undefined || Number.isSafeInteger(before) && before>0,400,'invalid_cursor');
    const rows=this.sql.exec<{rowid:number;data:string}>("SELECT rowid,data FROM sends WHERE json_extract(data,'$.review.state')='pending' AND rowid<? ORDER BY rowid DESC LIMIT 51",before ?? Number.MAX_SAFE_INTEGER).toArray();
    const page=rows.slice(0,50);
    // A content-free administrative projection, including for private mailboxes.
    this.sql.exec('INSERT INTO send_review_audit(at,actor,job_id,decision) VALUES(?,?,?,?)',Date.now(),actor.kind==='user'?actor.userId:'','', 'list');
    return {reviews:page.map(row=>this.reviewMetadata(JSON.parse(row.data),mb)),nextBefore:rows.length>50?page.at(-1)!.rowid:null};
  }
  async decideSendReview(actor:Principal,mailboxId:string,jobId:string,decision:'approve'|'reject') {
    const mb=await directory(this.env).authorizeSendReview(actor,mailboxId);
    check(decision==='approve' || decision==='reject',400,'invalid_review_decision');
    await this.wake();
    return this.ctx.storage.transactionSync(()=>{
      const job=this.readJob(jobId),state=decision==='approve'?'approved':'rejected';
      check(job.mailboxId===mailboxId && job.review,404,'review_not_found');
      if(job.review.state===state)return this.reviewMetadata(job,mb);
      check(job.status==='queued' && job.review.state==='pending',409,'review_already_decided');
      const at=Date.now(),userId=actor.kind==='user'?actor.userId:'';
      this.sql.exec('INSERT INTO send_review_audit(at,actor,job_id,decision) VALUES(?,?,?,?)',at,userId,jobId,decision);
      job.review={...job.review,state,decidedAt:at,decidedBy:userId};
      if(decision==='reject'){job.status='cancelled';job.error='review_rejected';}
      this.saveJob(job);return this.reviewMetadata(job,mb);
    });
  }
  async getJob(actor: Principal, mailboxId: string, jobId: string): Promise<PublicSendJob> {
    await directory(this.env).authorizeSendStatus(actor, mailboxId, jobId);
    const system=this.systemRecord(jobId);if(system){check(system.mailboxId===mailboxId,404,'send_not_found');return this.systemPublicJob(system);}
    const job = this.readJob(jobId);
    check(job.mailboxId === mailboxId, 404, 'send_not_found'); return this.publicJob(job);
  }
  async getJobByIdempotency(actor: Principal, mailboxId: string, key: string): Promise<PublicSendJob> {
    const authority = directory(this.env);
    const box = await authority.authorizeSendStatus(actor, mailboxId);
    check(/^[A-Za-z0-9_-]{8,128}$/.test(key), 400, 'idempotency_key_required');
    const sender = actor.kind === 'business' ? `project:${box.ownerId}` : operationActor(actor);
    const operation = this.sql.exec<{ result: string }>('SELECT result FROM operations WHERE key=?', `send:${sender}:${key}`).toArray()[0];
    if (!operation && mailboxId === this.env.W_ID_DELIVERY_MAILBOX_ID) {
      const system = this.systemRecord(key);
      if (system) {
        check(system.mailboxId === mailboxId, 404, 'send_not_found');
        if (actor.kind === 'business') await authority.auditBusinessRead(actor, mailboxId, { kind: 'sends', id: system.id });
        return this.systemPublicJob(system);
      }
    }
    check(operation, 404, 'send_not_found');
    const job = this.readJob((JSON.parse(operation.result) as { id: string }).id);
    check(job.mailboxId === mailboxId, 404, 'send_not_found');
    if (actor.kind === 'business') await authority.auditBusinessRead(actor, mailboxId, { kind: 'sends', id: job.id });
    return this.publicJob(job);
  }
  async listJobs(actor: Principal, mailboxId: string, options: SendHistoryOptions = {}): Promise<{ sends: PublicSendJob[]; nextCursor: string | null }> {
    await directory(this.env).authorizeSendStatus(actor, mailboxId);
    const limit = options.limit ?? 100;
    check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 400, 'invalid_history_limit');
    for (const time of [options.createdFrom, options.createdTo]) {
      check(time === undefined || (Number.isSafeInteger(time) && time >= 0), 400, 'invalid_history_time');
    }
    check(options.createdFrom === undefined || options.createdTo === undefined || options.createdFrom < options.createdTo, 400, 'invalid_history_time');
    check(options.status === undefined || SEND_STATUSES.includes(options.status), 400, 'invalid_send_status');
    check(options.deliveryStatus === undefined || DELIVERY_STATUSES.includes(options.deliveryStatus), 400, 'invalid_delivery_status');
    const filter = JSON.stringify([options.createdFrom ?? null, options.createdTo ?? null, options.status ?? null, options.deliveryStatus ?? null]);
    let cursorTuple: [number, string, 'normal' | 'system'] | null = null;
    if (options.cursor !== undefined) {
      let cursor: unknown;
      try {
        check(typeof options.cursor === 'string' && options.cursor.length <= 2048 && /^[A-Za-z0-9_-]+$/.test(options.cursor), 400, 'invalid_history_cursor');
        cursor = JSON.parse(decoder.decode(unbase64(options.cursor)));
      } catch { check(false, 400, 'invalid_history_cursor'); }
      check(
        Array.isArray(cursor) && cursor.length === 6 && cursor[0] === 1 && cursor[1] === mailboxId && cursor[2] === filter &&
        Number.isSafeInteger(cursor[3]) && cursor[3] >= 0 && typeof cursor[4] === 'string' && /^[a-f0-9]{32}$/.test(cursor[4]) &&
        ['normal', 'system'].includes(cursor[5]),
        400,
        'invalid_history_cursor',
      );
      cursorTuple = [cursor[3] as number, cursor[4] as string, cursor[5] as 'normal' | 'system'];
    }

    const staleThreshold = Date.now() - 30000;
    const normalWhere: string[] = [];
    const normalParams: (string | number)[] = [];
    if (options.createdFrom !== undefined) { normalWhere.push("json_extract(data,'$.createdAt')>=?"); normalParams.push(options.createdFrom); }
    if (options.createdTo !== undefined) { normalWhere.push("json_extract(data,'$.createdAt')<?"); normalParams.push(options.createdTo); }
    if (options.status !== undefined) { normalWhere.push('status=?'); normalParams.push(options.status); }
    if (options.deliveryStatus !== undefined) {
      normalWhere.push("EXISTS (SELECT 1 FROM json_each(json_extract(sends.data,'$.recipients')) AS recipient WHERE json_extract(recipient.value,'$.status')=?)");
      normalParams.push(options.deliveryStatus);
    }
    if (cursorTuple) {
      const [cAt, cId, cSource] = cursorTuple;
      const cmp = cSource === 'system' ? '<=' : '<';
      normalWhere.push(`json_extract(data,'$.createdAt')<=? AND (json_extract(data,'$.createdAt')<? OR (json_extract(data,'$.createdAt')=? AND id${cmp}?))`);
      normalParams.push(cAt, cAt, cAt, cId);
    }
    normalParams.push(limit + 1);
    const normalRows = this.sql.exec<{ id: string; data: string; created_at: number }>(
      `SELECT id,data,json_extract(data,'$.createdAt') AS created_at FROM sends${normalWhere.length ? ' WHERE ' + normalWhere.join(' AND ') : ''} ORDER BY json_extract(data,'$.createdAt') DESC,id DESC LIMIT ?`,
      ...normalParams,
    ).toArray().map(r => ({ ...r, source: 'normal' as const }));

    const systemWhere: string[] = [];
    const systemParams: (string | number)[] = [];
    if (options.createdFrom !== undefined) { systemWhere.push("json_extract(data,'$.createdAt')>=?"); systemParams.push(options.createdFrom); }
    if (options.createdTo !== undefined) { systemWhere.push("json_extract(data,'$.createdAt')<?"); systemParams.push(options.createdTo); }
    if (options.status !== undefined) {
      if (options.status === 'unknown') {
        systemWhere.push("(status='unknown' OR (status='submitting' AND json_extract(data,'$.updatedAt')<=?))");
        systemParams.push(staleThreshold);
      } else if (options.status === 'submitting') {
        systemWhere.push("(status='submitting' AND json_extract(data,'$.updatedAt')>?)");
        systemParams.push(staleThreshold);
      } else {
        systemWhere.push('status=?');
        systemParams.push(options.status);
      }
    }
    if (options.deliveryStatus !== undefined) {
      systemWhere.push("json_extract(data,'$.delivery.status')=?");
      systemParams.push(options.deliveryStatus);
    }
    if (cursorTuple) {
      const [cAt, cId] = cursorTuple;
      systemWhere.push("json_extract(data,'$.createdAt')<=? AND (json_extract(data,'$.createdAt')<? OR (json_extract(data,'$.createdAt')=? AND id<?))");
      systemParams.push(cAt, cAt, cAt, cId);
    }
    systemParams.push(limit + 1);
    const systemRows = this.sql.exec<{ id: string; data: string; created_at: number }>(
      `SELECT id,data,json_extract(data,'$.createdAt') AS created_at FROM system_sends${systemWhere.length ? ' WHERE ' + systemWhere.join(' AND ') : ''} ORDER BY json_extract(data,'$.createdAt') DESC,id DESC LIMIT ?`,
      ...systemParams,
    ).toArray().map(r => ({ ...r, source: 'system' as const }));

    const rows = [...normalRows, ...systemRows]
      .sort((a, b) => (b.created_at - a.created_at) || (a.id === b.id ? (a.source === b.source ? 0 : b.source > a.source ? 1 : -1) : b.id > a.id ? 1 : -1))
      .slice(0, limit + 1);
    const page = rows.slice(0, limit), last = page.at(-1);
    const nextCursor = rows.length > limit && last
      ? base64(encoder.encode(JSON.stringify([1, mailboxId, filter, last.created_at, last.id, last.source])))
      : null;
    return { sends: page.map(row => row.source === 'system' ? this.systemPublicJob(JSON.parse(row.data)) : this.publicJob(JSON.parse(row.data))), nextCursor };
  }
  async applyDelivery(jobId: string, event: DeliveryEvent):Promise<void> {
    const system=this.systemRecord(jobId);
    if(system){
      check(system.providerId===event.payload.messageId && equal(system.recipientDigest,await deliveryFingerprint(this.env,'recipient',[jobId,event.payload.recipient.toLowerCase()])),400,'event_mismatch');
      this.ctx.storage.transactionSync(()=>{
        if(this.sql.exec('SELECT id FROM delivery_events WHERE id=?',event.payload.eventId).toArray().length)return;
        const current=this.systemRecord(jobId)!;
        const status=event.type.split('.').at(-1)!,at=Date.parse(event.metadata?.eventTimestamp ?? '') || Date.now();
        this.sql.exec('INSERT INTO delivery_events VALUES(?,?)',event.payload.eventId,JSON.stringify({jobId,eventId:event.payload.eventId,providerId:current.providerId,status,at}));
        if(at>=current.delivery.at && (['queued','deferred'].includes(current.delivery.status)||status==='complained')){current.delivery={status,at};this.saveSystem(current);this.deliveryLog(current);}
      });return;
    }
    const job = this.readJob(jobId), p = event.payload;
    check(job.providerId === p.messageId && Object.hasOwn(job.recipients, p.recipient.toLowerCase()), 400, 'event_mismatch');
    this.ctx.storage.transactionSync(() => {
      if (this.sql.exec('SELECT id FROM delivery_events WHERE id=?', p.eventId).toArray().length) return;
      this.sql.exec('INSERT INTO delivery_events VALUES(?,?)', p.eventId, JSON.stringify(event));
      const status = event.type.split('.').at(-1)!;
      const at = Date.parse(event.metadata?.eventTimestamp ?? '') || Date.now();
      const old = job.recipients[p.recipient.toLowerCase()];
      // A complaint may follow delivery; a late deferred event must not undo it.
      if (at >= old.at && (old.status === 'queued' || old.status === 'deferred' || status === 'complained')) {
        job.recipients[p.recipient.toLowerCase()] = { status, at }; this.saveJob(job);
      }
    });
  }
  private async parseReceipt(receipt: Receipt): Promise<void> {
    const raw = await this.env.RAW.get(receipt.rawKey); check(raw, 503, 'raw_missing');
    const parsed = await PostalMime.parse(await raw.arrayBuffer());
    // MAIL FROM is commonly a provider's VERP/bounce address, not the author.
    let from = receipt.from;
    try { from = email(parsed.from && 'address' in parsed.from ? parsed.from.address : undefined); } catch { /* Preserve the envelope fallback for malformed MIME. */ }
    const parsedReplyTo = parsed.replyTo?.flatMap(a => 'address' in a ? [a.address] : a.group.map(m => m.address))
      .flatMap(value => { try { return [email(value)]; } catch { return []; } }).slice(0, 50);
    const replyTo = parsedReplyTo?.length ? parsedReplyTo : undefined;
    const header = (name: string) => parsed.headers.find(h => h.key.toLowerCase() === name)?.value.trim().toLowerCase();
    const auto = header('auto-submitted'), suppress = header('x-auto-response-suppress');
    const autoReplyAllowed = !['', '<>'].includes(receipt.from) && (!auto || auto === 'no') &&
      (!suppress || suppress === 'none') && !['bulk', 'list', 'junk'].includes(header('precedence') || '') && !header('list-id');
    const attachments: StoredMessage['attachments'] = await Promise.all(parsed.attachments.map(async (file, i) => {
      const attachmentId = String(i);
      const attachmentKey = `attachments/${receipt.mailbox.id}/${receipt.id}/${attachmentId}`;
      const content = file.content;
      await this.env.RAW.put(attachmentKey, content, { httpMetadata: { contentType: 'application/octet-stream' } });
      return {
        id: attachmentId, key: attachmentKey, name: file.filename || 'attachment', type: file.mimeType,
        size: typeof content === 'string' ? encoder.encode(content).length : content.byteLength,
      };
    }));
    const fallbackText = parsed.text?.trim()
      ? parsed.text
      : (parsed.html ? htmlToText(parsed.html) : '') || '[此邮件仅含 HTML；可下载原始邮件查看。]';
    const message: StoredMessage = { id: receipt.id, direction: 'inbound', messageId: parsed.messageId || `<${receipt.id}@${this.env.MAIL_DOMAIN}>`,
      from, displayName: parsed.from?.name?.slice(0, 200), hasHtml: !!parsed.html,
      envelopeFrom: receipt.from, replyTo, autoReplyAllowed, to: [receipt.to], subject: (parsed.subject || '(无主题)').slice(0, 998),
      text: fallbackText.slice(0, 1024 * 1024),
      receivedAt: receipt.receivedAt, rawKey: receipt.rawKey, inReplyTo: parsed.inReplyTo, attachments,
      folder: 'inbox', read: false, starred: false, threadId: receipt.id };
    const threadCandidates: string[] = [];
    if (parsed.inReplyTo) threadCandidates.push(parsed.inReplyTo);
    if (typeof parsed.references === 'string') {
      const refs = parsed.references.trim().split(/\s+/).filter(Boolean).slice(-20).reverse();
      for (const ref of refs) if (!threadCandidates.includes(ref)) threadCandidates.push(ref);
    }
    for (const candidate of threadCandidates) {
      const parent = this.sql.exec<{ data: string }>('SELECT data FROM messages WHERE message_id=? LIMIT 1', candidate).toArray()[0];
      if (parent) { message.threadId = (JSON.parse(parent.data) as StoredMessage).threadId; break; }
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT INTO messages(id,message_id,received_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING', message.id, message.messageId, message.receivedAt, JSON.stringify(message));
      this.sql.exec('UPDATE receipts SET status=? WHERE id=?', 'parsed', receipt.id);
    });
  }
  private buildSentMessage(job: SendJob, mb: Mailbox, providerId: string): StoredMessage {
    const files = job.content.attachments ?? [];
    const message: StoredMessage = {
      id: job.id, direction: 'outbound', messageId: providerId, from: mb.address,
      to: job.content.to, subject: job.content.subject, text: job.content.text,
      ...(job.content.html === undefined ? {} : { html: job.content.html, hasHtml: true }),
      receivedAt: job.createdAt,
      attachments: files.map((f, i) => ({ id: String(i), key: f.key, name: f.filename, type: f.type, size: f.size })),
      inReplyTo: job.content.inReplyTo, folder: 'sent', read: true, starred: false, threadId: job.id,
    };
    if (job.content.inReplyTo) {
      const parent = this.sql.exec<{ data: string }>('SELECT data FROM messages WHERE message_id=? LIMIT 1', job.content.inReplyTo).toArray()[0];
      if (parent) message.threadId = (JSON.parse(parent.data) as StoredMessage).threadId;
    }
    return message;
  }
  private async submit(job: SendJob, mb: Mailbox): Promise<boolean> {
    job = this.readJob(job.id);
    if (job.status !== 'queued' || (job.review && job.review.state !== 'approved')) return false;
    const files = job.content.attachments ?? [];
    if (files.length > 0) {
      try { await directory(this.env).checkSend(job.actor, mb.id); }
      catch { job = this.readJob(job.id); if (job.status !== 'queued') return false; job.status = 'cancelled'; job.error = 'authorization_revoked_or_unavailable'; this.saveJob(job); return false; }
      job = this.readJob(job.id); if (job.status !== 'queued') return false;
    }
    if (this.env.SENDING_ENABLED !== 'true') { job.status = 'cancelled'; job.error = 'sending_disabled'; this.saveJob(job); return false; }
    let attempted = false;
    try {
      const headers: Record<string, string> = { 'X-W-Mail-Send-ID': job.id };
      if (job.actor.kind !== 'user') headers['Auto-Submitted'] = job.content.inReplyTo ? 'auto-replied' : 'auto-generated';
      if (job.content.inReplyTo) { headers['In-Reply-To'] = job.content.inReplyTo; headers.References = job.content.inReplyTo; }
      const { inReplyTo: _, attachments: _files, context: _context, recipientTarget, ...content } = job.content;
      const attachments = await Promise.all(files.map(async file => {
        const object = await this.env.RAW.get(file.key); check(object, 503, 'outbound_attachment_missing');
        return { filename: file.filename, type: file.type, content: await object.arrayBuffer(), disposition: 'attachment' as const };
      }));
      // Recheck fresh authority after loading attachment bytes (or as the sole preflight when no attachments exist).
      let retryAt: number;
      try {
        retryAt = await directory(this.env).claimSendSlot(job.actor, mb.id, Math.max(1, recipients(job.content).length));
      } catch (authErr) {
        const errCode = fault(authErr).code;
        if (files.length === 0 && errCode !== 'invalid_send_rate_policy' && errCode !== 'invalid_recipient_count') {
          job = this.readJob(job.id);
          if (job.status !== 'queued') return false;
          job.status = 'cancelled'; job.error = 'authorization_revoked_or_unavailable'; this.saveJob(job);
          return false;
        }
        throw authErr;
      }
      if (retryAt) { await this.wake(Math.max(1000, retryAt - Date.now())); return true; }
      if (recipientTarget) {
        check(job.actor.kind === 'project', 403, 'project_recipient_required');
        const current = await resolveRecipient(this.env, job.actor, recipientTarget.userId);
        check(current.address === recipientTarget.address && current.mailboxId === recipientTarget.mailboxId && current.source === recipientTarget.source, 409, 'recipient_target_changed');
      }
      // Re-read after every yielding preflight; concurrent review/alarm calls
      // cannot revive a hold or repeat a provider submission.
      job = this.readJob(job.id);
      if (job.status !== 'queued' || (job.review && job.review.state !== 'approved')) return false;
      // Persist immediately before the only provider call. A crash from here is unknown.
      job.status = 'submitting'; this.saveJob(job); attempted = true;
      const result = await sendProvider(this.env, { ...content, attachments, from: mb.address, headers });
      // Commit submitted state, pending provider mapping flag, and Sent projection atomically.
      this.ctx.storage.transactionSync(() => {
        job.providerId = result.messageId;
        job.status = 'submitted';
        job.mappingPending = true;
        job.updatedAt = Date.now();
        this.sql.exec('UPDATE sends SET status=?,data=? WHERE id=?', job.status, JSON.stringify(job), job.id);
        const message = this.buildSentMessage(job, mb, result.messageId);
        this.sql.exec('INSERT INTO messages(id,message_id,received_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING', message.id, message.messageId, message.receivedAt, JSON.stringify(message));
      });
      this.deliveryLog(job);
      await directory(this.env).registerProvider(result.messageId, mb.id, job.id);
      const latest = this.readJob(job.id);
      if (latest.mappingPending) {
        delete latest.mappingPending;
        this.sql.exec('UPDATE sends SET data=? WHERE id=?', JSON.stringify(latest), latest.id);
      }
      return false;
    } catch (e) {
      if (job.status === 'submitted') return false; // Mapping repair is separate from sending.
      if (!attempted) { job = this.readJob(job.id); if (job.status !== 'queued') return false; job.status = 'cancelled'; job.error = 'pre_submission_check_failed'; this.saveJob(job); return false; }
      const code = providerError(e);
      job.status = PROVIDER_REJECTIONS.includes(code) ? 'failed' : 'unknown'; job.error = code; this.saveJob(job);
      if (job.status === 'unknown') console.error(JSON.stringify({ event: 'mail.send.unknown', mailboxId: mb.id, jobId: job.id }));
      return false;
    }
  }
  async alarm(): Promise<void> {
    // Re-arm before external operations: automatic alarm retries alone are finite.
    await this.ctx.storage.setAlarm(Date.now() + 60000);
    let workRemains = false;
    for(const row of this.sql.exec<{data:string}>("SELECT data FROM system_sends WHERE status='submitting' ORDER BY rowid LIMIT 100").toArray()){
      const job=JSON.parse(row.data) as SystemDeliveryRecord;
      if(job.updatedAt<=Date.now()-30000){job.status='unknown';job.error='interrupted_submission';this.saveSystem(job);this.deliveryLog(job);}
    }
    for(const row of this.sql.exec<{data:string}>("SELECT data FROM system_sends WHERE json_extract(data,'$.mappingPending')=1 ORDER BY rowid LIMIT 100").toArray()){
      const job=JSON.parse(row.data) as SystemDeliveryRecord;
      if(job.providerId)try{
        await directory(this.env).registerProvider(job.providerId,job.mailboxId,job.id);
        const latest=this.systemRecord(job.id)!;delete latest.mappingPending;this.saveSystem(latest);
      }catch{workRemains=true;}
    }
    workRemains ||= this.sql.exec("SELECT id FROM system_sends WHERE status='submitting' OR json_extract(data,'$.mappingPending')=1 LIMIT 1").toArray().length>0;
    let receiptSuccesses = 0;
    const pendingReceipts = this.sql.exec<{ data: string }>('SELECT data FROM receipts WHERE status=\'pending\' LIMIT 5').toArray();
    for (const row of pendingReceipts) {
      const receipt = JSON.parse(row.data) as Receipt;
      try { await this.parseReceipt(receipt); receiptSuccesses++; }
      catch { receipt.attempts++; receipt.error = 'parse_failed'; this.sql.exec('UPDATE receipts SET status=?,data=? WHERE id=?', receipt.attempts >= 3 ? 'quarantined' : 'pending', JSON.stringify(receipt), receipt.id); }
    }
    let paced = false;
    let sendProcessed = 0;
    const mbRow = this.sql.exec<{ value: string }>('SELECT value FROM meta WHERE key=\'mailbox\'').toArray()[0];
    if (mbRow) {
      const mb = JSON.parse(mbRow.value) as Mailbox;
      const dueSends = this.sql.exec<{ data: string }>("SELECT data FROM sends WHERE status='submitting' OR (status='queued' AND (json_extract(data,'$.review.state') IS NULL OR json_extract(data,'$.review.state')='approved')) ORDER BY rowid LIMIT 5").toArray();
      for (const row of dueSends) {
        const job = JSON.parse(row.data) as SendJob;
        if (job.status === 'submitting') { job.status = 'unknown'; job.error = 'interrupted_submission'; this.saveJob(job); sendProcessed++; }
        else if (await this.submit(job, mb)) { paced = true; break; }
        else sendProcessed++;
      }
      // Repair unconfirmed cross-DO provider mappings; never repeat the send.
      for (const row of this.sql.exec<{ data: string }>("SELECT data FROM sends WHERE status='submitted' AND json_extract(data,'$.mappingPending')=1 ORDER BY rowid LIMIT 100").toArray()) {
        const job = JSON.parse(row.data) as SendJob;
        if (job.providerId) {
          try {
            await directory(this.env).registerProvider(job.providerId, mb.id, job.id);
            const latest = this.readJob(job.id);
            delete latest.mappingPending;
            this.sql.exec('UPDATE sends SET data=? WHERE id=?', JSON.stringify(latest), latest.id);
          } catch { workRemains = true; }
        }
      }
      // Bounded one-time backfill for legacy submitted sends (pre-mappingPending / interrupted Sent write).
      const legacyDone = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='legacy_send_repair_v1'").toArray()[0]?.value === 'done';
      if (!legacyDone) {
        let cursor = Number(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key='legacy_send_repair_rowid'").toArray()[0]?.value ?? '0');
        const legacyRows = this.sql.exec<{ rowid: number; data: string }>(
          "SELECT rowid,data FROM sends WHERE status='submitted' AND rowid>? ORDER BY rowid ASC LIMIT 50",
          cursor,
        ).toArray();
        let legacyFailed = false;
        for (const row of legacyRows) {
          const job = JSON.parse(row.data) as SendJob;
          if (job.providerId) {
            try {
              await directory(this.env).registerProvider(job.providerId, mb.id, job.id);
            } catch {
              legacyFailed = true;
              workRemains = true;
              break;
            }
            const sentMsg = this.buildSentMessage(job, mb, job.providerId);
            this.sql.exec('INSERT INTO messages(id,message_id,received_at,data) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING', sentMsg.id, sentMsg.messageId, sentMsg.receivedAt, JSON.stringify(sentMsg));
          }
          cursor = row.rowid;
          this.sql.exec("INSERT INTO meta VALUES('legacy_send_repair_rowid',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(cursor));
        }
        if (!legacyFailed) {
          if (legacyRows.length < 50) {
            this.sql.exec("INSERT INTO meta VALUES('legacy_send_repair_v1','done') ON CONFLICT(key) DO UPDATE SET value='done'");
          } else {
            workRemains = true;
          }
        }
      }
    }
    const moreReceipts = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM receipts WHERE status=\'pending\'').one().n > 0;
    const moreSends = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sends WHERE (status='queued' AND (json_extract(data,'$.review.state') IS NULL OR json_extract(data,'$.review.state')='approved')) OR json_extract(data,'$.mappingPending')=1").one().n > 0;
    workRemains ||= moreReceipts || moreSends;
    if (!workRemains) await this.ctx.storage.deleteAlarm();
    else if (!paced && ((moreReceipts && receiptSuccesses > 0) || (moreSends && sendProcessed > 0))) await this.wake(1000);
  }
}
