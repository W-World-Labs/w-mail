import { DurableObject } from 'cloudflare:workers';
import type { Env, Principal, Scope, Mailbox, Grant, BusinessGrant, StoredGrant, ReadAudit, Session, SessionIdentity, Preferences, RecipientTarget } from './types';
import { SCOPES } from './types';
import { check, email, equal, fault, fleetProjects, hash, id, mailDomains, open, operationActor, ownerKey, random, sendRatePolicy, userPrincipalFromToken } from './util';
import { ensureMailboxRoute } from './routing';
import { accountApi, checkAccount, projectActionScope } from './identity';
import { systemMailboxId, W_ID_SENDER_PROJECT } from './delivery';

type ReservedMailbox = Mailbox & { routingPending?: true };

export class WorkspaceDO extends DurableObject<Env> {
  private sql: SqlStorage;
  private accountChecks = new Map<string, number>();
  private sessionIdentities = new Map<string, {identity: SessionIdentity; expiresAt: number}>();
  private creatingRoutes = new Map<string, Promise<Mailbox>>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env); this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mailboxes (id TEXT PRIMARY KEY, address TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, owner TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS operations (key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (key TEXT PRIMARY KEY, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS send_admissions (id TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, recipients INTEGER NOT NULL, held INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS send_admission_owner ON send_admissions(owner,at);
      CREATE TABLE IF NOT EXISTS send_pacing (owner TEXT PRIMARY KEY, next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_ids (id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, job_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS mailbox_owner ON mailboxes(owner);
      CREATE INDEX IF NOT EXISTS mailbox_shared ON mailboxes(id) WHERE json_extract(data,'$.members')!='{}';
      CREATE INDEX IF NOT EXISTS grant_owner ON grants(owner);`);
  }
  private one<T>(table: 'mailboxes' | 'grants', key: string): T | undefined {
    const row = this.sql.exec<{ data: string }>(`SELECT data FROM ${table} WHERE id=?`, key).toArray()[0];
    return row ? JSON.parse(row.data) as T : undefined;
  }
  private audit(actor: Principal, action: string, target: string) {
    this.sql.exec('INSERT INTO audit(at,actor,action,target) VALUES(?,?,?,?)', Date.now(),
      actor.kind === 'project' ? `project:${actor.projectId}:key:${actor.keyId}` : actor.grantId ?? actor.userId, action, target);
  }
  private grant(actor: Principal): Grant | undefined {
    if (actor.kind === 'project') { check(actor.projectId.length > 0, 401, 'project_id_required'); return undefined; }
    check(typeof actor.userId === 'string' && actor.userId.length > 0, 401, 'login_required');
    if (actor.kind === 'user' || (actor.kind === 'business' && !actor.grantId)) return undefined;
    const g = this.one<StoredGrant>('grants', actor.grantId ?? '');
    check(g && g.ownerId === actor.userId && !g.revokedAt && g.expiresAt > Date.now(), 401, 'grant_inactive');
    if (actor.kind === 'business') {
      check('purpose' in g && g.purpose === 'business-read' && g.scopes.length === 1 && g.scopes[0] === 'business:read', 403, 'scope_denied');
      return undefined;
    }
    check(!('purpose' in g), 403, 'scope_denied');
    return g;
  }
  private localAuthorize(actor: Principal, action: Scope, mailboxId?: string): { mailbox?: Mailbox; grant?: Grant } {
    const grant = this.grant(actor);
    if (actor.kind === 'business') check(action === 'messages:read', 403, 'business_read_only');
    check(!grant || grant.scopes.includes(action), 403, 'scope_denied');
    if (!mailboxId) return { grant };
    const mb = this.one<ReservedMailbox>('mailboxes', mailboxId);
    check(mb && !mb.routingPending, 404, 'mailbox_not_found');
    if (actor.kind === 'business') check(mb.ownerKind === 'project' && fleetProjects(this.env).includes(mb.ownerId), 404, 'mailbox_not_found');
    else if (actor.kind === 'project') check(mb.ownerKind === 'project' && mb.ownerId === actor.projectId, 404, 'mailbox_not_found');
    else check(mb.ownerKind !== 'project' && (mb.ownerId === actor.userId || mb.members[actor.userId]?.includes(action)), 404, 'mailbox_not_found');
    check(!grant || grant.mailboxIds.includes(mb.id) || (grant.allowCreated && mb.createdByGrant === grant.id), 404, 'mailbox_not_found');
    return { mailbox: mb, grant };
  }
  async verifyAccount(actor: Principal, fresh = false, action?: Scope): Promise<void> {
    // Business access is a separate, live product-role decision. Never share a
    // personal session cache entry or retain a removed admin's content access.
    if (actor.kind === 'business') { await checkAccount(this.env, actor, false, action); return; }
    const key = actor.kind === 'project'
      ? JSON.stringify(['project', actor.projectId, actor.keyId, actor.keyDigest, projectActionScope(actor, action)])
      : actor.userId + ':' + (actor.grantId ?? actor.sessionHash ?? 'user');
    const now = Date.now();
    if (!fresh && (this.accountChecks.get(key) ?? 0) > now) return;
    await checkAccount(this.env, actor, false, action);
    const updated = Date.now();
    if (this.accountChecks.size >= 512) {
      for (const [k, exp] of this.accountChecks) if (exp <= updated) this.accountChecks.delete(k);
      if (this.accountChecks.size >= 512) {
        const oldest = this.accountChecks.keys().next().value;
        if (oldest !== undefined) this.accountChecks.delete(oldest);
      }
    }
    this.accountChecks.set(key, updated + 5000);
  }
  async authorize(actor: Principal, action: Scope, mailboxId?: string, read?: ReadAudit): Promise<{ mailbox?: Mailbox; grant?: Grant }> {
    await this.verifyAccount(actor, false, action);
    const result = this.localAuthorize(actor, action, mailboxId);
    if (actor.kind === 'business' && result.mailbox) this.audit(actor, 'business.read.' + (read?.kind ?? 'message'),
      JSON.stringify({ projectId: result.mailbox.ownerId, mailboxId, ...(read?.id ? { resourceId: read.id } : {}) }));
    return result;
  }
  async authorizeSendStatus(actor: Principal, mailboxId: string, jobId?: string): Promise<Mailbox> {
    if (actor.kind === 'project') {
      try { return (await this.authorize(actor, 'messages:send', mailboxId)).mailbox!; }
      catch (error) { if (fault(error).code !== 'scope_denied') throw error; }
    }
    return (await this.authorize(actor, 'messages:read', mailboxId, {kind:'sends',id:jobId})).mailbox!;
  }
  async auditBusinessRead(actor: Principal, mailboxId: string, read: ReadAudit): Promise<void> {
    if (actor.kind !== 'business') return;
    const { mailbox: mb } = this.localAuthorize(actor, 'messages:read', mailboxId);
    check(mb, 404, 'mailbox_not_found');
    this.audit(actor, 'business.read.' + read.kind,
      JSON.stringify({ projectId: mb.ownerId, mailboxId, ...(read.id ? { resourceId: read.id } : {}) }));
  }
  async authenticateBot(token: string): Promise<Principal> {
    const match = /^wm_([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(token);
    check(match, 401, 'invalid_token');
    const digest = await hash(token);
    const g = this.one<StoredGrant>('grants', match[1]);
    check(g && equal(digest, g.tokenHash), 401, 'invalid_token');
    const actor: Principal = { kind: 'purpose' in g && g.purpose === 'business-read' ? 'business' : 'bot', userId: g.ownerId, grantId: g.id };
    this.grant(actor); await this.verifyAccount(actor); return actor;
  }
  async getPreferences(actor: Principal): Promise<Preferences> {
    check(actor.kind === 'user', 403, 'user_session_required'); await this.verifyAccount(actor); this.grant(actor);
    return await this.ctx.storage.get<Preferences>(`preferences:${actor.userId}`) ?? { theme: 'outlook', density: 'comfortable' };
  }
  async setPreferences(actor: Principal, input: Record<string, unknown>): Promise<Preferences> {
    check(actor.kind === 'user', 403, 'user_session_required'); await this.verifyAccount(actor); this.grant(actor);
    check(input.theme === 'outlook' || input.theme === 'gmail', 400, 'invalid_theme');
    check(input.density === 'comfortable' || input.density === 'compact', 400, 'invalid_density');
    const preferences: Preferences = { theme: input.theme, density: input.density };
    await this.ctx.storage.put(`preferences:${actor.userId}`, preferences); return preferences;
  }
  async listMailboxes(actor: Principal): Promise<Mailbox[]> {
    check(actor.kind !== 'business', 400, 'business_pagination_required');
    await this.verifyAccount(actor); this.grant(actor);
    // A send-only project may discover its own sender address without gaining
    // access to message content. Content reads still require mail:read.
    if (actor.kind === 'project') {
      return this.sql.exec<{ data: string }>('SELECT data FROM mailboxes WHERE owner=?', ownerKey(actor)).toArray()
        .map(row => JSON.parse(row.data) as ReservedMailbox)
        .filter(box => !box.routingPending && box.ownerKind === 'project' && box.ownerId === actor.projectId);
    }
    return this.sql.exec<{ data: string }>(
      "SELECT data FROM mailboxes WHERE owner=? OR json_extract(data,'$.members')!='{}' ORDER BY rowid DESC",
      ownerKey(actor),
    ).toArray()
      .map(r => JSON.parse(r.data) as Mailbox).filter(m => {
        try { this.localAuthorize(actor, 'messages:read', m.id); return true; } catch { return false; }
      });
  }
  verifyRecipientTarget(target:RecipientTarget):void {
    const mb=this.one<ReservedMailbox>('mailboxes',target.mailboxId ?? '');
    check(target.source==='w-mail' && mb && !mb.routingPending && mb.ownerKind!=='project' && mb.ownerId===target.userId &&
      mb.address===target.address && mb.scopeId===`personal:${target.userId}`,404,'recipient_unavailable');
  }
  async listBusinessMailboxes(actor: Principal, before?: number): Promise<{mailboxes: Mailbox[]; nextBefore: number | null}> {
    check(actor.kind === 'business', 403, 'business_read_required');
    await this.verifyAccount(actor); this.grant(actor);
    check(before === undefined || (Number.isSafeInteger(before) && before > 0), 400, 'invalid_cursor');
    const projects = fleetProjects(this.env);
    const rows = this.sql.exec<{cursor:number;data:string}>(`SELECT rowid AS cursor,data FROM mailboxes
      WHERE owner IN (SELECT 'project:' || value FROM json_each(?))
      AND json_extract(data,'$.ownerKind')='project' AND json_extract(data,'$.routingPending') IS NULL
      AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT 51`, JSON.stringify(projects), before ?? null, before ?? null).toArray();
    const page = rows.slice(0,50), mailboxes = page.map(row => JSON.parse(row.data) as Mailbox)
      .filter(box => box.ownerKind === 'project' && projects.includes(box.ownerId));
    this.audit(actor, 'business.mailboxes.list', JSON.stringify({before:before ?? null,count:mailboxes.length}));
    return {mailboxes,nextBefore:rows.length > 50 ? page[page.length-1].cursor : null};
  }
  async createMailbox(actor: Principal, input: { name?: unknown; domain?: unknown }, key: string): Promise<Mailbox> {
    await this.authorize(actor, 'mailboxes:create');
    check(typeof input.name === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(input.name), 400, 'invalid_mailbox_name');
    const domain = input.domain ?? this.env.MAIL_DOMAIN;
    check(typeof domain === 'string' && mailDomains(this.env).includes(domain), 400, 'invalid_mail_domain');
    const digest = await hash(JSON.stringify(actor.kind === 'project' ? { name: input.name, domain }
      : { name: input.name, ...(input.domain === undefined ? {} : { domain }) }));
    // One stable binding per project, including replay with a rotated provision
    // key. A different name/domain cannot silently move or replace that binding.
    const opKey = actor.kind === 'project' ? `create:project:${actor.projectId}` : `create:${operationActor(actor)}:${key}`;
    const mb = this.ctx.storage.transactionSync(() => {
      this.localAuthorize(actor, 'mailboxes:create');
      const op = this.sql.exec<{ payload_hash: string; result: string }>('SELECT payload_hash,result FROM operations WHERE key=?', opKey).toArray()[0];
      if (op) { check(op.payload_hash === digest, 409, actor.kind === 'project' ? 'project_mailbox_fixed' : 'idempotency_conflict'); return JSON.parse(op.result) as ReservedMailbox; }
      check(input.name !== 'inbox', 400, 'mailbox_name_reserved');
      const address = `${input.name}@${domain}`;
      check(!this.sql.exec('SELECT id FROM mailboxes WHERE address=?', address).toArray().length, 409, 'mailbox_name_taken');
      const owner = ownerKey(actor);
      const count = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM mailboxes WHERE owner=?', owner).one().n;
      check(count < (actor.kind === 'project' ? 1 : Number(this.env.MAX_MAILBOXES || 5)), 429, 'mailbox_limit');
      const mb: ReservedMailbox = { id: id(), address,
        ownerId: actor.kind === 'project' ? actor.projectId : actor.userId, ownerKind: actor.kind === 'project' ? 'project' : 'user',
        scopeId: actor.kind === 'project' ? owner : `personal:${actor.userId}`, label: input.name as string,
        createdByGrant: actor.kind === 'bot' ? actor.grantId : undefined, members: {}, createdAt: Date.now(), routingPending: true };
      this.sql.exec('INSERT INTO mailboxes(id,address,owner,data) VALUES(?,?,?,?)', mb.id, mb.address, owner, JSON.stringify(mb));
      this.sql.exec('INSERT INTO operations VALUES(?,?,?)', opKey, digest, JSON.stringify(mb));
      return mb;
    });
    // Old idempotency records retain their original long addresses unchanged.
    if (!mb.routingPending) return mb;
    const current = this.creatingRoutes.get(mb.id); if (current) return current;
    const activation = (async () => {
      try {
        await ensureMailboxRoute(this.env, mb.address);
        await this.verifyAccount(actor, true, 'mailboxes:create');
        this.localAuthorize(actor, 'mailboxes:create');
        delete mb.routingPending;
        this.ctx.storage.transactionSync(() => {
          this.sql.exec('UPDATE mailboxes SET data=? WHERE id=?', JSON.stringify(mb), mb.id);
          this.sql.exec('UPDATE operations SET result=? WHERE key=?', JSON.stringify(mb), opKey);
          this.audit(actor, 'mailbox.create', mb.id);
        });
        return mb;
      } catch (error) {
        this.ctx.storage.transactionSync(() => {
          if (this.one<ReservedMailbox>('mailboxes', mb.id)?.routingPending) {
            this.sql.exec('DELETE FROM mailboxes WHERE id=?', mb.id);
            this.sql.exec('DELETE FROM operations WHERE key=?', opKey);
          }
        });
        throw error;
      }
    })();
    this.creatingRoutes.set(mb.id, activation);
    try { return await activation; } finally { this.creatingRoutes.delete(mb.id); }
  }
  resolveAddress(address: string): Mailbox | null {
    const row = this.sql.exec<{ data: string }>('SELECT data FROM mailboxes WHERE address=?', address.toLowerCase()).toArray()[0];
    if (!row) return null;
    const mb = JSON.parse(row.data) as ReservedMailbox;
    return !mb.routingPending ? mb : null;
  }
  async setMembers(actor: Principal, mailboxId: string, members: Record<string, Scope[]>): Promise<Mailbox> {
    check(actor.kind === 'user', 403, 'user_session_required');
    const mb = (await this.authorize(actor, 'messages:read', mailboxId)).mailbox!;
    check(mb.ownerId === actor.userId, 403, 'owner_required');
    check(Object.keys(members).length <= 20, 400, 'too_many_members');
    for (const [userId, scopes] of Object.entries(members)) {
      check(typeof userId === 'string' && userId.length > 0 && Array.isArray(scopes) && scopes.every(s => SCOPES.includes(s) && s !== 'mailboxes:create'), 400, 'invalid_member');
    }
    await Promise.all(Object.keys(members).map(userId => checkAccount(this.env, {kind:'user',userId}, true)));
    this.localAuthorize(actor, 'messages:read', mailboxId);
    mb.members = members; this.sql.exec('UPDATE mailboxes SET data=? WHERE id=?', JSON.stringify(mb), mb.id);
    this.audit(actor, 'mailbox.members', mb.id); return mb;
  }
  async createGrant(actor: Principal, raw: Record<string, unknown>, userToken: string): Promise<{ grant: Omit<Grant, 'tokenHash'> | Omit<BusinessGrant, 'tokenHash'>; token: string }> {
    check(actor.kind === 'user', 403, 'user_session_required'); await this.verifyAccount(actor); this.grant(actor);
    check(typeof raw.name === 'string' && raw.name.length >= 1 && raw.name.length <= 80, 400, 'invalid_bot_name');
    if (raw.purpose === 'business-read') {
      check(Object.keys(raw).every(key => ['name','purpose','scopes','expiresAt'].includes(key)), 400, 'invalid_business_grant');
      check(Array.isArray(raw.scopes) && raw.scopes.length === 1 && raw.scopes[0] === 'business:read', 400, 'invalid_scopes');
      await this.verifyAccount({...actor,kind:'business'});
      const expiresAt = raw.expiresAt ?? Date.now() + 7 * 86400000;
      check(Number.isSafeInteger(expiresAt) && Number(expiresAt) > Date.now() && Number(expiresAt) <= Date.now() + 30 * 86400000, 400, 'invalid_expiry');
      const registered = await accountApi(this.env, 'grants/list', {}, userToken);
      check(Array.isArray(registered.grants),503,'account_integration_unavailable');
      check((registered.grants as {revokedAt?:number;expiresAt:number}[]).filter(g => !g.revokedAt && g.expiresAt > Date.now()).length < 20,429,'grant_limit');
      const grantId = id(), token = `wm_${grantId}.${random()}`;
      const g: BusinessGrant = {id:grantId,ownerId:actor.userId,name:raw.name,purpose:'business-read',scopes:['business:read'],
        tokenHash:await hash(token),expiresAt:Number(expiresAt),createdAt:Date.now()};
      await accountApi(this.env,'grants',{id:g.id,name:g.name,purpose:g.purpose,scopes:g.scopes,expiresAt:g.expiresAt},userToken);
      this.sql.exec('INSERT INTO grants VALUES(?,?,?)', g.id, g.ownerId, JSON.stringify(g)); this.audit(actor,'grant.create',g.id);
      const {tokenHash:_,...safe}=g; return {grant:safe,token};
    }
    check(raw.purpose === undefined, 400, 'invalid_grant_purpose');
    const scopes = (raw.scopes ?? ['mailboxes:create', 'messages:read', 'drafts:write']) as Scope[];
    check(Array.isArray(scopes) && scopes.length > 0 && scopes.every(s => SCOPES.includes(s)), 400, 'invalid_scopes');
    const ids = (raw.mailboxIds ?? []) as string[];
    check(Array.isArray(ids) && ids.length <= 20 && ids.every(x => typeof x === 'string'), 400, 'invalid_mailbox_ids');
    for (const mbId of ids) await this.authorize(actor, 'messages:read', mbId);
    const mode = raw.recipientMode ?? 'reply'; check(['reply', 'allowlist', 'any'].includes(mode as string), 400, 'invalid_recipient_mode');
    check(mode !== 'any' || raw.allowAnyRecipient === true, 400, 'explicit_any_recipient_consent_required');
    const allowed = (raw.recipients ?? []) as string[];
    check(Array.isArray(allowed) && allowed.length <= 100, 400, 'invalid_recipients');
    for (const value of allowed) check(typeof value === 'string' && (value.startsWith('@') ? /^@[a-z0-9.-]+\.[a-z]{2,}$/.test(value) : email(value) === value), 400, 'invalid_recipient_rule');
    check(mode !== 'allowlist' || allowed.length > 0, 400, 'recipient_allowlist_required');
    const limit = raw.dailyLimit ?? 20, expiresAt = raw.expiresAt ?? Date.now() + 7 * 86400000;
    check(Number.isSafeInteger(limit) && Number(limit) > 0 && Number(limit) <= Number(this.env.DAILY_RECIPIENT_LIMIT), 400, 'invalid_daily_limit');
    check(Number.isSafeInteger(expiresAt) && Number(expiresAt) > Date.now() && Number(expiresAt) <= Date.now() + 30 * 86400000, 400, 'invalid_expiry');
    const grantId = id(), token = `wm_${grantId}.${random()}`;
    const tokenHash = await hash(token); this.grant(actor);
    const registered = await accountApi(this.env, 'grants/list', {}, userToken);
    check(Array.isArray(registered.grants),503,'account_integration_unavailable');
    const active = (registered.grants as {revokedAt?:number;expiresAt:number}[]).filter(g => !g.revokedAt && g.expiresAt > Date.now());
    check(active.length < 20, 429, 'grant_limit');
    const g: Grant = { id: grantId, ownerId: actor.userId, name: raw.name, tokenHash, scopes: [...new Set(scopes)], mailboxIds: ids,
      allowCreated: raw.allowCreated !== false, recipientMode: mode as Grant['recipientMode'], recipients: allowed,
      dailyLimit: Number(limit), expiresAt: Number(expiresAt), createdAt: Date.now() };
    const { tokenHash: _secret, ...registration } = g;
    await accountApi(this.env, 'grants', registration, userToken);
    this.grant(actor);
    this.sql.exec('INSERT INTO grants VALUES(?,?,?)', g.id, g.ownerId, JSON.stringify(g)); this.audit(actor, 'grant.create', g.id);
    const { tokenHash: _, ...safe } = g; return { grant: safe, token };
  }
  async revokeGrant(actor: Principal, grantId: string, token: string): Promise<void> {
    check(actor.kind === 'user', 403, 'user_session_required'); await this.verifyAccount(actor); this.grant(actor);
    const g = this.one<StoredGrant>('grants', grantId); check(g && g.ownerId === actor.userId, 404, 'grant_not_found');
    await accountApi(this.env, 'grants/' + grantId + '/revoke', {}, token);
    this.accountChecks.delete(actor.userId + ':' + grantId);
    g.revokedAt = Date.now(); this.sql.exec('UPDATE grants SET data=? WHERE id=?', JSON.stringify(g), g.id); this.audit(actor, 'grant.revoke', g.id);
  }
  private assertNotSystemSender(mailboxId: string): void {
    check(!this.env.W_ID_DELIVERY_MAILBOX_ID || mailboxId !== this.env.W_ID_DELIVERY_MAILBOX_ID, 403, 'system_sender_restricted');
  }
  async reserveSend(actor: Principal, mailboxId: string, jobId: string, payloadHash: string, recipients: string[], replyPeers: string[]): Promise<boolean> {
    this.assertNotSystemSender(mailboxId);
    await this.verifyAccount(actor, false, 'messages:send');
    return this.ctx.storage.transactionSync(() => {
      const { grant,mailbox:mb } = this.localAuthorize(actor, 'messages:send', mailboxId);
      if (grant?.recipientMode === 'reply') check(replyPeers.length > 0 && recipients.every(r => replyPeers.includes(r)), 403, 'reply_only');
      if (grant?.recipientMode === 'allowlist') check(recipients.every(r => grant.recipients.some(rule => rule.startsWith('@') ? r.endsWith(rule) : rule === r)), 403, 'recipient_denied');
      const day = new Date().toISOString().slice(0, 10);
      const quotaOwner = actor.kind === 'project' ? ownerKey(actor) : `user:${actor.userId}`;
      const quotas = [[`${quotaOwner}:${day}`, Number(this.env.DAILY_RECIPIENT_LIMIT)], ...(grant ? [[`grant:${grant.id}:${day}`, grant.dailyLimit]] : [])] as [string, number][];
      if(this.reserveBudget(jobId,payloadHash,recipients.length,quotas))this.audit(actor, 'send.reserve', jobId);
      const old=this.sql.exec<{held:number}>('SELECT held FROM send_admissions WHERE id=?',jobId).toArray()[0];
      if(old)return old.held===1;
      const policy=sendRatePolicy(this.env,mb!),now=Date.now();
      const counts=this.sql.exec<{minute:number;hour:number}>('SELECT COALESCE(SUM(CASE WHEN at>? THEN recipients ELSE 0 END),0) AS minute,COALESCE(SUM(recipients),0) AS hour FROM send_admissions WHERE owner=? AND at>?',now-60000,policy.key,now-3600000).one();
      const held=counts.minute+recipients.length>policy.minuteRecipients || counts.hour+recipients.length>policy.hourRecipients;
      this.sql.exec('INSERT INTO send_admissions VALUES(?,?,?,?,?)',jobId,policy.key,now,recipients.length,held?1:0);
      return held;
    });
  }
  async authorizeSendReview(actor:Principal,mailboxId:string):Promise<Mailbox> {
    check(actor.kind==='user' && !actor.grantId,403,'human_admin_session_required');
    await checkAccount(this.env,{...actor,kind:'business'});
    const mb=this.one<ReservedMailbox>('mailboxes',mailboxId);
    check(mb && !mb.routingPending,404,'mailbox_not_found');
    check(mb.ownerKind!=='project' || fleetProjects(this.env).includes(mb.ownerId),404,'mailbox_not_found');
    return mb;
  }
  async claimSendSlot(actor:Principal,mailboxId:string,recipientCount=1):Promise<number> {
    this.assertNotSystemSender(mailboxId);
    check(Number.isSafeInteger(recipientCount) && recipientCount>=1 && recipientCount<=50,400,'invalid_recipient_count');
    await this.verifyAccount(actor,true,'messages:send');
    const mb=this.localAuthorize(actor,'messages:send',mailboxId).mailbox!;
    return this.ctx.storage.transactionSync(()=>{
      const policy=sendRatePolicy(this.env,mb),now=Date.now();
      const next=this.sql.exec<{next_at:number}>('SELECT next_at FROM send_pacing WHERE owner=?',policy.key).toArray()[0]?.next_at ?? 0;
      if(next>now)return next;
      this.sql.exec('INSERT INTO send_pacing VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET next_at=excluded.next_at',policy.key,now+policy.intervalMs*recipientCount);
      return 0;
    });
  }
  private reserveBudget(jobId:string,payloadHash:string,count:number,quotas:[string,number][]):boolean {
    const previous=this.sql.exec<{payload_hash:string}>('SELECT payload_hash FROM reservations WHERE id=?',jobId).toArray()[0];
    if(previous){check(previous.payload_hash===payloadHash,409,'idempotency_conflict');return false;}
    for(const [key,limit] of quotas){
      const used=this.sql.exec<{count:number}>('SELECT count FROM usage WHERE key=?',key).toArray()[0]?.count ?? 0;
      check(used+count<=limit,429,'daily_recipient_limit');
    }
    for(const [key] of quotas)this.sql.exec('INSERT INTO usage VALUES(?,?) ON CONFLICT(key) DO UPDATE SET count=count+excluded.count',key,count);
    this.sql.exec('INSERT INTO reservations VALUES(?,?)',jobId,payloadHash);return true;
  }
  systemMailbox():Mailbox {
    const mb=this.one<ReservedMailbox>('mailboxes',systemMailboxId(this.env));
    check(mb && !mb.routingPending && mb.ownerKind==='project' && mb.ownerId===W_ID_SENDER_PROJECT && mb.scopeId===`project:${W_ID_SENDER_PROJECT}`,503,'system_sender_unavailable');
    return mb;
  }
  reserveSystemDelivery(jobId:string):Mailbox {
    const mb=this.systemMailbox();
    this.ctx.storage.transactionSync(()=>{
      const quota=`project:${W_ID_SENDER_PROJECT}:${new Date().toISOString().slice(0,10)}`;
      if(this.reserveBudget(jobId,'system-delivery',1,[[quota,Number(this.env.DAILY_RECIPIENT_LIMIT)]]))
        this.sql.exec('INSERT INTO audit(at,actor,action,target) VALUES(?,?,?,?)',Date.now(),'system:w-id','system.send.reserve',JSON.stringify({projectId:W_ID_SENDER_PROJECT,mailboxId:mb.id,jobId}));
    });return mb;
  }
  async checkSend(actor: Principal, mailboxId: string): Promise<void> {
    this.assertNotSystemSender(mailboxId);
    await this.verifyAccount(actor, true, 'messages:send');
    this.localAuthorize(actor, 'messages:send', mailboxId);
  }
  registerProvider(providerId: string, mailboxId: string, jobId: string): void {
    this.sql.exec('INSERT INTO provider_ids VALUES(?,?,?) ON CONFLICT(id) DO NOTHING', providerId, mailboxId, jobId);
  }
  resolveProvider(providerId: string): { mailbox_id: string; job_id: string } | null {
    return this.sql.exec<{ mailbox_id: string; job_id: string }>('SELECT mailbox_id,job_id FROM provider_ids WHERE id=?', providerId).toArray()[0] ?? null;
  }
  async putOAuth(state: string, verifier: string, onboarding = false): Promise<void> {
    await this.ctx.storage.put(`oauth:${state}`, { verifier, onboarding, expiresAt: Date.now() + 600000 });
    await this.ctx.storage.setAlarm(Date.now() + 600000);
  }
  async takeOAuth(state: string): Promise<{verifier:string;onboarding?:boolean} | null> {
    return this.ctx.storage.transaction(async tx => {
      const item = await tx.get<{ verifier: string; onboarding?: boolean; expiresAt: number }>(`oauth:${state}`); await tx.delete(`oauth:${state}`);
      return item && item.expiresAt > Date.now() ? {verifier:item.verifier,onboarding:item.onboarding} : null;
    });
  }
  getSessionIdentity(key: string): SessionIdentity | null {
    const now = Date.now();
    for (const [cachedKey, entry] of this.sessionIdentities) if (entry.expiresAt <= now) this.sessionIdentities.delete(cachedKey);
    return this.sessionIdentities.get(key)?.identity ?? null;
  }
  putSessionIdentity(key: string, identity: SessionIdentity, expiresAt: number): void {
    this.getSessionIdentity(key); // Prune expired entries before applying the bound.
    const now = Date.now();
    const deadline = Math.min(expiresAt, now + 5000);
    if (!Number.isFinite(deadline) || deadline <= now) return;
    if (this.sessionIdentities.size >= 512) {
      const oldest = this.sessionIdentities.keys().next().value;
      if (oldest !== undefined) this.sessionIdentities.delete(oldest);
    }
    this.sessionIdentities.set(key, { identity, expiresAt: deadline });
  }
  async resolveBrowserSession(
    sidHash: string,
    fresh: boolean,
    csrfCheck?: { origin: string | null; token: string | null },
  ): Promise<{ session: Session; accessToken: string; cacheKey: string; identity: SessionIdentity | null; actor?: Principal }> {
    const session = await this.getSession(sidHash);
    check(session, 401, 'session_expired');
    if (csrfCheck) {
      check(csrfCheck.origin === this.env.APP_ORIGIN && csrfCheck.token === session.csrf, 403, 'csrf_failed');
    }
    const accessToken = await open(this.env, session.token);
    const cacheKey = sidHash + ':' + await hash(accessToken);
    const identity = fresh ? null : this.getSessionIdentity(cacheKey);
    if (identity && identity.sub === session.userId) {
      const actor = await userPrincipalFromToken(this.env, accessToken, identity.sub);
      await this.verifyAccount(actor);
      return { session, accessToken, cacheKey, identity, actor };
    }
    return { session, accessToken, cacheKey, identity: null };
  }
  async commitBrowserSession(
    cacheKey: string,
    identity: SessionIdentity,
    expiresAt: number,
    actor: Principal,
    cache: boolean,
  ): Promise<void> {
    if (cache) this.putSessionIdentity(cacheKey, identity, expiresAt);
    await this.verifyAccount(actor);
  }
  async putSession(key: string, session: Session): Promise<void> { await this.ctx.storage.put(`session:${key}`, session); await this.ctx.storage.setAlarm(Date.now() + 600000); }
  async getSession(key: string): Promise<Session | null> {
    const s = await this.ctx.storage.get<Session>(`session:${key}`); return s && s.expiresAt > Date.now() ? s : null;
  }
  async deleteSession(key: string): Promise<void> {
    await this.ctx.storage.delete(`session:${key}`);
    const prefix = key + ':';
    for (const cachedKey of this.sessionIdentities.keys()) {
      if (cachedKey.startsWith(prefix)) this.sessionIdentities.delete(cachedKey);
    }
  }
  async getReconcileCursor(): Promise<string | undefined> { return this.ctx.storage.get<string>('reconcile-cursor'); }
  async setReconcileCursor(cursor: string | undefined): Promise<void> {
    if (cursor) await this.ctx.storage.put('reconcile-cursor', cursor); else await this.ctx.storage.delete('reconcile-cursor');
  }
  async alarm(): Promise<void> {
    try {
      const now = Date.now();
      for (const prefix of ['oauth:', 'session:']) {
        let start: string | undefined;
        do {
          const entries = await this.ctx.storage.list<{ expiresAt: number }>({ prefix, limit: 500, ...(start ? { startAfter: start } : {}) });
          const expired: string[] = [];
          for (const [key, item] of entries) if (item.expiresAt <= now) expired.push(key);
          for (let i = 0; i < expired.length; i += 128) await this.ctx.storage.delete(expired.slice(i, i + 128));
          start = entries.size === 500 ? [...entries.keys()].at(-1) : undefined;
        } while (start);
      }
    } finally { await this.ctx.storage.setAlarm(Date.now() + 600000); }
  }
}
