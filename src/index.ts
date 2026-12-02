import { SsoConfig } from '@w-id/sdk';
import { RELEASE, USER_AGENT, type Env, type Principal, type ProjectMailScope, type SessionIdentity, type DeliveryEvent, type SendContent, type SendHistoryOptions } from './types';
import { ApiError, assert, directory, equal, fault, hash, json, mailbox, mailDomains, publicPrincipal, random, seal, sendContent, userPrincipalFromToken } from './util';
import { openapi } from './openapi';
import { trace, child, runtimeSpan, finish, initialize, radarStatus, radarConfig, browserBootstrap } from './telemetry';
import { mcp } from './mcp';
import { accountApi, authenticateProject, resolveRecipient } from './identity';
import { authenticateSystemDelivery, systemDeliveryInput, systemMailboxId } from './delivery';
export { WorkspaceDO } from './workspace';
export { MailboxDO } from './mailbox';

function cookie(request: Request, name: string): string | null {
  return request.headers.get('Cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith(name + '='))?.slice(name.length + 1) ?? null;
}
function setCookie(env: Env, name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${env.APP_ORIGIN.startsWith('https:') ? '; Secure' : ''}`;
}
function sso(env: Env): SsoConfig {
  return new SsoConfig({ ssoUrl: env.W_ID_SSO_URL, clientId: env.W_ID_CLIENT_ID, clientSecret: '',
    redirectUri: env.APP_ORIGIN + '/auth/callback', jwtSecret: '', scopes: ['openid', 'profile', 'email'], requestTimeoutMs: 8000,
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers); headers.set('User-Agent', USER_AGENT);
      // The owning Node SDK includes client_secret. Public PKCE clients must omit
      // the field entirely: W-ID treats even an empty supplied secret as authentication.
      if (String(input).endsWith('/oauth/token') && typeof init?.body === 'string') {
        const form = new URLSearchParams(init.body); if (form.get('client_secret') === '') form.delete('client_secret');
        init = { ...init, body: form.toString() };
      }
      const response = await fetch(input, { ...init, headers });
      if (!response.ok) {
        const data = await response.clone().json().catch(() => ({})) as { error?: unknown };
        console.error(JSON.stringify({ event: 'identity.request.failed', status: response.status,
          code: typeof data.error === 'string' && /^[a-z_]{1,60}$/.test(data.error) ? data.error : 'upstream_error' }));
      }
      return response;
    } });
}
function idempotency(request: Request): string {
  const key = request.headers.get('Idempotency-Key');
  assert(key && /^[A-Za-z0-9_-]{8,128}$/.test(key), 400, 'idempotency_key_required'); return key;
}
async function body(request: Request): Promise<Record<string, unknown>> {
  assert(request.headers.get('Content-Type')?.split(';')[0].trim() === 'application/json', 415, 'json_required');
  // Bound streamed bodies too; Content-Length is not trusted.
  const reader = request.body?.getReader(); assert(reader, 400, 'body_required');
  const chunks: Uint8Array[] = []; let size = 0;
  while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength;
    if (size > 5 * 1024 * 1024) { await reader.cancel(); throw new ApiError(413, 'request_too_large'); } chunks.push(value); }
  const all = new Uint8Array(size); let at = 0; for (const part of chunks) { all.set(part, at); at += part.length; }
  let data: unknown; try { data = JSON.parse(new TextDecoder().decode(all)); } catch { throw new ApiError(400, 'invalid_json'); }
  assert(data && typeof data === 'object' && !Array.isArray(data), 400, 'object_required'); return data as Record<string, unknown>;
}
async function content(request: Request, env: Env, actor: Principal, mailboxId: string, draft: boolean): Promise<SendContent> {
  if (!draft) assert(!env.W_ID_DELIVERY_MAILBOX_ID || mailboxId !== env.W_ID_DELIVERY_MAILBOX_ID, 403, 'system_sender_restricted');
  await directory(env).authorize(actor, draft ? 'drafts:write' : 'messages:send', mailboxId);
  const raw = await body(request);
  assert(raw.recipientTarget===undefined,400,'recipient_target_not_selectable');
  let target;
  if(raw.recipientUserId!==undefined){
    assert(!draft && actor.kind==='project',403,'project_recipient_required');
    assert(raw.to===undefined && raw.cc===undefined && raw.bcc===undefined,400,'recipient_selector_conflict');
    target=await resolveRecipient(env,actor,raw.recipientUserId);
  }
  const parsed = sendContent(target?{...raw,to:[target.address]}:raw,draft);
  if(target)parsed.recipientTarget=target;
  if (raw.attachments === undefined) return parsed;
  assert(Array.isArray(raw.attachments) && raw.attachments.length <= 10, 400, 'invalid_attachments');
  parsed.attachments = []; let total = 0;
  for (const attachment of raw.attachments as Record<string, unknown>[]) {
    assert(attachment && typeof attachment.filename === 'string' && attachment.filename.length > 0 && attachment.filename.length <= 200 && !/[\x00-\x1f\x7f]/.test(attachment.filename), 400, 'invalid_filename');
    assert(typeof attachment.type === 'string' && /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(attachment.type), 400, 'invalid_mime_type');
    let key: string, size: number;
    if (attachment.id !== undefined) {
      assert(typeof attachment.id === 'string' && /^[a-f0-9]{64}$/.test(attachment.id), 400, 'invalid_attachment_id');
      key = `outgoing/${mailboxId}/${attachment.id}`;
      const object = await env.RAW.head(key); assert(object, 404, 'attachment_not_found'); size = object.size;
    } else {
      assert(typeof attachment.content === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(attachment.content) && attachment.content.length % 4 === 0, 400, 'invalid_attachment_base64');
      const bytes = Uint8Array.from(atob(attachment.content), c => c.charCodeAt(0)); size = bytes.byteLength;
      key = `outgoing/${mailboxId}/${await hash(bytes.buffer)}`;
      assert(total + size <= 3 * 1024 * 1024, 413, 'attachments_limit_3_mib');
      await mailbox(env, mailboxId).reserveUpload(actor, mailboxId, key, size, draft);
      await env.RAW.put(key, bytes, { httpMetadata: { contentType: 'application/octet-stream' } });
    }
    total += size;
    assert(total <= 3 * 1024 * 1024, 413, 'attachments_limit_3_mib');
    parsed.attachments.push({ filename: attachment.filename, type: attachment.type, key, size });
  }
  return parsed;
}
// Extract lineage only after W-ID has authenticated this exact bearer token.
// The hash is non-secret revocation metadata, never a replacement for userinfo.
async function userPrincipal(env: Env, accessToken: string, userId: string): Promise<Principal> {
  try { return await userPrincipalFromToken(env, accessToken, userId); }
  catch (e) { throw fault(e); }
}
// Only limits reuse after W-ID validated this exact token; these decoded
// claims never authenticate a token or substitute for the product bridge.
function tokenDeadline(token: string): number {
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return Number.isSafeInteger(claims.exp) && claims.exp > 0 && claims.exp <= Number.MAX_SAFE_INTEGER / 1000 ? claims.exp * 1000 : 0;
  } catch { return 0; }
}
function preferredProjectScope(method: string, path: string): ProjectMailScope | undefined {
  if (path === '/api/v1/mailboxes' && method === 'POST') return 'mail:provision';
  if (/^\/api\/v1\/mailboxes\/[a-f0-9]{32}\/sends(?:\/|$)/.test(path)) return 'mail:send';
  if (/^\/api\/v1\/mailboxes\/[a-f0-9]{32}\/drafts(?:\/|$)/.test(path)) return 'mail:write';
  if (/^\/api\/v1\/mailboxes\/[a-f0-9]{32}\/messages\/[a-f0-9]{32,64}$/.test(path) && method === 'PATCH') return 'mail:write';
  if (/^\/api\/v1\/mailboxes\/[a-f0-9]{32}\/(?:messages|threads)(?:\/|$)/.test(path) && method === 'GET') return 'mail:read';
  return undefined;
}
async function authenticate(request: Request, env: Env): Promise<{ actor: Principal; profile?: { name: string; email: string }; csrf?: string; accessToken?: string }> {
  const url = new URL(request.url);
  const auth = request.headers.get('Authorization');
  if (auth) {
    if (auth.startsWith('Bearer wid_sk_')) {
      assert(!request.headers.has('Origin'), 403, 'project_server_key_browser_denied');
      return { actor: await authenticateProject(env, request.headers.get('X-W-Project-Id'), auth.slice(7), preferredProjectScope(request.method, url.pathname)) };
    }
    assert(auth.startsWith('Bearer wm_'), 401, 'w_mail_bot_token_required');
    return { actor: await directory(env).authenticateBot(auth.slice(7)) };
  }
  const sid = cookie(request, 'wmail_session'); assert(sid, 401, 'login_required');
  const sidHash = await hash(sid);
  const fresh = url.searchParams.get('view') === 'business' || url.pathname.startsWith('/api/v1/admin/') || url.pathname.startsWith('/api/v1/grants');
  const csrfCheck = ['GET', 'HEAD'].includes(request.method)
    ? undefined
    : { origin: request.headers.get('Origin'), token: request.headers.get('X-CSRF-Token') };
  const store = directory(env);
  const resolved = await store.resolveBrowserSession(sidHash, fresh, csrfCheck);
  const { session, accessToken, cacheKey } = resolved;
  if (resolved.identity && resolved.actor) {
    return {
      actor: resolved.actor,
      profile: { name: resolved.identity.name || session.name, email: resolved.identity.email || session.email },
      csrf: session.csrf,
      accessToken,
    };
  }
  const started = Date.now();
  let user: SessionIdentity;
  try { user = await sso(env).fetchUserinfo(accessToken); }
  catch (error) {
    if ([401, 403].includes(Number((error as { status?: number }).status))) {
      await store.deleteSession(sidHash); throw new ApiError(401, 'session_expired');
    }
    throw new ApiError(503, 'identity_unavailable');
  }
  assert(user && user.sub === session.userId, 401, 'session_expired');
  const actor = await userPrincipal(env, accessToken, user.sub);
  const cacheUntil = fresh ? 0 : Math.min(started + 5000, session.expiresAt, tokenDeadline(accessToken));
  await store.commitBrowserSession(cacheKey, { sub: user.sub, name: user.name, email: user.email }, cacheUntil, actor, !fresh);
  return { actor, profile: { name: user.name || session.name, email: user.email || session.email }, csrf: session.csrf, accessToken };
}
async function authRoute(request: Request, env: Env, path: string): Promise<Response | null> {
  const store = directory(env), url = new URL(request.url);
  if (['/auth/login', '/auth/register'].includes(path) && request.method === 'GET') {
    assert(env.SESSION_KEY, 503, 'login_not_configured');
    const login = await sso(env).authorizeUrlPkce(); await store.putOAuth(login.state, login.verifier, path === '/auth/register' || url.searchParams.get('onboarding') === '1');
    if (path === '/auth/register') { const target = new URL(login.url); const register = new URL('/register', env.W_ID_SSO_URL); register.searchParams.set('next', target.pathname + target.search); login.url = register.toString(); }
    return new Response(null, { status: 302, headers: { Location: login.url, 'Set-Cookie': setCookie(env, 'wmail_oauth', login.state, 600), 'Cache-Control': 'no-store' } });
  }
  if (path === '/auth/callback' && request.method === 'GET') {
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    assert(state && code && cookie(request, 'wmail_oauth') === state, 400, 'invalid_oauth_state');
    let verifier;
    try { verifier = await store.takeOAuth(state); }
    catch (e) { console.error(JSON.stringify({ event: 'oauth.state.failed', detail: (e as Error).message?.slice(0, 180) })); throw new ApiError(503, 'oauth_state_unavailable'); }
    assert(verifier, 400, 'oauth_state_expired');
    let result; const exchangeStarted = Date.now();
    try { result = await sso(env).exchangeCodeWithTokens(code, verifier.verifier); }
    catch (e) { console.error(JSON.stringify({ event: 'oauth.exchange.failed', name: (e as Error).name, detail: (e as Error).message?.slice(0, 180) })); throw new ApiError(503, 'oauth_exchange_failed'); }
    let account;
    try { account = await accountApi(env, 'account', {}, result.access_token); }
    catch (error) { if (fault(error).code === 'recovery_required') return new Response(null, {status:303,headers:{Location:env.W_ID_SSO_URL + '/admin/account?setup=mail','Cache-Control':'no-store'}}); throw error; }
    assert(account.sub === result.user.sub && account.status === 'active', 403, 'account_inactive');
    const owned = (await store.listMailboxes(await userPrincipal(env, result.access_token, result.user.sub))).filter(box => box.ownerId === result.user.sub);
    await Promise.all(owned.map(box => accountApi(env, 'mailboxes', {id:box.id,address:box.address}, result.access_token)));
    const sid = random(), now = Date.now();
    const expiresAt = Math.min(exchangeStarted + Math.min(Number(result.expires_in), 3600) * 1000,
      tokenDeadline(result.access_token) || Infinity);
    const ttl = Math.floor((expiresAt - now) / 1000); assert(Number.isFinite(ttl) && ttl > 0, 503, 'invalid_token_expiry');
    await store.putSession(await hash(sid), { userId: result.user.sub, name: result.user.name || result.user.login || '用户',
      email: result.user.email || '', token: await seal(env, result.access_token), csrf: random(), expiresAt });
    const headers = new Headers({ Location: verifier.onboarding ? '/?onboarding=1' : '/', 'Cache-Control': 'no-store' });
    headers.append('Set-Cookie', setCookie(env, 'wmail_session', sid, ttl)); headers.append('Set-Cookie', setCookie(env, 'wmail_oauth', '', 0));
    return new Response(null, { status: 303, headers });
  }
  if (path === '/auth/me' && request.method === 'GET') {
    const identity = await authenticate(request, env);
    const { accessToken: _token, ...publicIdentity } = identity;
    return json({ ...publicIdentity, actor: publicPrincipal(identity.actor), accountUrl: env.W_ID_SSO_URL + '/admin/account',
      ...(identity.actor.kind === 'user' ? { preferences: await store.getPreferences(identity.actor) } : {}) });
  }
  if (path === '/auth/logout' && request.method === 'POST') {
    const sid = cookie(request, 'wmail_session'); assert(sid, 401, 'login_required');
    const sidHash = await hash(sid);
    const session = await store.getSession(sidHash);
    assert(session && request.headers.get('Origin') === env.APP_ORIGIN && request.headers.get('X-CSRF-Token') === session.csrf, 403, 'csrf_failed');
    await store.deleteSession(sidHash);
    return new Response(null, { status: 204, headers: { 'Set-Cookie': setCookie(env, 'wmail_session', '', 0), 'Cache-Control': 'no-store' } });
  }
  return null;
}
async function fetchRoute(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url), path = url.pathname;
  if (path === '/api/health') return json({ radar: radarStatus(env), status: env.SESSION_KEY && (env.W_ID_ACCOUNT_KEY?.length ?? 0) >= 32 ? 'ok' : 'degraded',
    service: 'w-mail', release: RELEASE, versionId: env.VERSION?.id ?? 'local', mailDomain: env.MAIL_DOMAIN, mailDomains: mailDomains(env),
    sendingEnabled: env.SENDING_ENABLED === 'true', loginConfigured: !!env.SESSION_KEY });
  if (path === '/openapi.json') return json(openapi(env.APP_ORIGIN));
  assert(url.origin === env.APP_ORIGIN, 421, 'noncanonical_origin');
  const systemRoute=/^\/api\/v1\/system\/w-id\/sends(?:\/([a-f0-9]{32}))?$/.exec(path);
  if(systemRoute){
    authenticateSystemDelivery(request,env);
    const sender=await directory(env).systemMailbox();
    assert(sender.id===systemMailboxId(env),503,'system_sender_unavailable');
    const target=mailbox(env,sender.id);
    if(request.method==='GET'){
      const selector=systemRoute[1] ?? idempotency(request);
      assert(systemRoute[1]!==undefined || /^mdj_[a-f0-9]{32}$/.test(selector),400,'invalid_delivery_id');
      return json(await target.getSystemDelivery(selector));
    }
    if(request.method==='POST' && !systemRoute[1])return json(await target.deliverSystem(systemDeliveryInput(await body(request),idempotency(request))),202);
    return json({error:'method_not_allowed'},405);
  }
  if (path === '/mcp') {
    assert(!request.headers.has('Origin') || request.headers.get('Origin') === env.APP_ORIGIN, 403, 'mcp_origin_denied');
    const auth = request.headers.get('Authorization');
    assert(auth?.startsWith('Bearer wm_') || auth?.startsWith('Bearer wid_sk_'), 401, 'w_mail_bot_or_project_key_required');
    const {actor} = await authenticate(request, env);
    return mcp(request, env, r => fetchRoute(r, env), body, actor.kind === 'business');
  }
  if (path === '/auth/recover' && request.method === 'GET') return new Response(null, {status:302,headers:{Location:env.W_ID_SSO_URL + '/login/recover','Cache-Control':'no-store'}});
  if (path === '/auth/account' && request.method === 'GET') return new Response(null, {status:302,headers:{Location:env.W_ID_SSO_URL + '/admin/account','Cache-Control':'no-store'}});
  const auth = await authRoute(request, env, path); if (auth) return auth;
  if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
  const identity = await authenticate(request, env), store = directory(env);
  let actor = identity.actor;
  const {accessToken} = identity;
  if (url.searchParams.get('view') === 'business') {
    assert(actor.kind === 'user' || actor.kind === 'business',403,'business_read_required');
    if (actor.kind === 'user') actor = {...actor,kind:'business'};
  }
  const reviewRoute=/^\/api\/v1\/admin\/mailboxes\/([a-f0-9]{32})\/send-reviews(?:\/([a-f0-9]{32}))?$/.exec(path);
  if(reviewRoute){
    assert(identity.actor.kind==='user' && !request.headers.has('Authorization'),403,'human_admin_session_required');
    const target=mailbox(env,reviewRoute[1]);
    if(request.method==='GET' && !reviewRoute[2]){
      const before=url.searchParams.get('before');assert(before===null || /^[1-9][0-9]*$/.test(before),400,'invalid_cursor');
      return json(await target.listSendReviews(identity.actor,reviewRoute[1],before===null?undefined:Number(before)));
    }
    if(request.method==='POST' && reviewRoute[2]){
      const input=await body(request);assert(Object.keys(input).length===1 && ['approve','reject'].includes(input.decision as string),400,'invalid_review_decision');
      return json(await target.decideSendReview(identity.actor,reviewRoute[1],reviewRoute[2],input.decision as 'approve'|'reject'));
    }
    throw new ApiError(405,'method_not_allowed');
  }
  if (path === '/api/v1/domains' && request.method === 'GET') return json({ domains: mailDomains(env), defaultDomain: env.MAIL_DOMAIN });
  if (path === '/api/v1/preferences' && request.method === 'PUT') return json(await store.setPreferences(actor, await body(request)));
  if (path === '/api/v1/mailboxes') {
    if (request.method === 'GET') {
      if (actor.kind === 'business') {
        const before = url.searchParams.get('before');
        assert(before === null || /^[1-9][0-9]*$/.test(before),400,'invalid_cursor');
        return json(await store.listBusinessMailboxes(actor,before === null ? undefined : Number(before)));
      }
      return json({ mailboxes: await store.listMailboxes(actor) });
    }
    if (request.method === 'POST') {
      const box = await store.createMailbox(actor, await body(request), idempotency(request));
      if (actor.kind !== 'project') await accountApi(env, 'mailboxes', {id:box.id,address:box.address,...(actor.grantId?{grantId:actor.grantId}:{})}, accessToken);
      return json(box, 201);
    }
  }
  if (path === '/api/v1/grants') {
    if (request.method === 'GET') { assert(actor.kind === 'user',403,'user_session_required'); return json(await accountApi(env, 'grants/list', {}, accessToken)); }
    if (request.method === 'POST') return json(await store.createGrant(actor, await body(request), accessToken || ''), 201);
  }
  const grantRoute = /^\/api\/v1\/grants\/([a-f0-9]{32})$/.exec(path);
  if (grantRoute && request.method === 'DELETE') { await store.revokeGrant(actor, grantRoute[1], accessToken || ''); return json({ revoked: true }); }
  const route = /^\/api\/v1\/mailboxes\/([a-f0-9]{32})\/(members|messages|threads|drafts|sends)(?:\/([a-f0-9]{32,64})(?:\/(body|raw|attachments)(?:\/(\d+))?)?)?$/.exec(path);
  if (route) {
    const [, mbId, resource, itemId, download, attachmentId] = route, mb = mailbox(env, mbId);
    if (resource === 'threads' && itemId && request.method === 'GET') return json({ messages: await mb.thread(actor, mbId, itemId) });
    if (resource === 'messages' && itemId && request.method === 'PATCH') return json(await mb.updateMessage(actor, mbId, itemId, await body(request)));
    if (resource === 'members' && request.method === 'PUT') {
      const b = await body(request); assert(b.members && typeof b.members === 'object' && !Array.isArray(b.members), 400, 'invalid_members');
      return json(await store.setMembers(actor, mbId, b.members as never));
    }
    if (resource === 'messages' && request.method === 'GET') {
      if (!itemId) {
        const cursor = (key: string) => { const raw = url.searchParams.get(key); if (raw === null) return undefined; const n = Number(raw); assert(Number.isSafeInteger(n) && n >= 0, 400, 'invalid_cursor'); return n; };
        return json(await mb.listMessages(actor, mbId, { before: cursor('before'), after: cursor('after'), folder: url.searchParams.get('folder') || 'all', query: url.searchParams.get('q') || '' }));
      }
      if (download === 'body') return json(await mb.getBody(actor, mbId, itemId));
      const message = await mb.getMessage(actor, mbId, itemId, download === 'raw' ? 'raw' : download === 'attachments' ? 'attachment' : 'message');
      if (download) {
        const file = download === 'raw' ? { key: message.rawKey, name: itemId + '.eml' } : message.attachments.find(a => a.id === attachmentId);
        assert(file?.key, 404, 'attachment_not_found'); const object = await env.RAW.get(file.key); assert(object, 404, 'attachment_not_found');
        return new Response(object.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`, 'Cache-Control': 'no-store' } });
      }
      return json(message);
    }
    if (resource === 'drafts') {
      if (request.method === 'GET') return json({ drafts: await mb.listDrafts(actor, mbId) });
      if (request.method === 'POST' && !itemId) return json(await mb.createDraft(actor, mbId, await content(request, env, actor, mbId, true), idempotency(request)), 201);
      if (request.method === 'PUT' && itemId) { await mb.changeDraft(actor, mbId, itemId, await content(request, env, actor, mbId, true)); return json({ updated: true }); }
      if (request.method === 'DELETE' && itemId) { await mb.changeDraft(actor, mbId, itemId, null); return json({ deleted: true }); }
    }
    if (resource === 'sends') {
      if (request.method === 'GET') {
        if (itemId) return json(await mb.getJob(actor, mbId, itemId));
        if (request.headers.has('Idempotency-Key')) return json(await mb.getJobByIdempotency(actor, mbId, idempotency(request)));
        const options:SendHistoryOptions={};
        for(const key of ['cursor','status','deliveryStatus'] as const)if(url.searchParams.has(key))Object.assign(options,{[key]:url.searchParams.get(key)});
        for(const key of ['limit','createdFrom','createdTo'] as const)if(url.searchParams.has(key)){
          const raw=url.searchParams.get(key)!;assert(/^[0-9]+$/.test(raw),400,'invalid_history_time');options[key]=Number(raw);
        }
        return json(await mb.listJobs(actor,mbId,options));
      }
      if (request.method === 'POST' && !itemId) return json(await mb.enqueue(actor, mbId, await content(request, env, actor, mbId, false), idempotency(request)), 202);
    }
  }
  throw new ApiError(404, 'not_found');
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    initialize(env, ctx);
    const span = trace(request, env);
    const dispatch = child(span, "http.route.dispatch");
    let response: Response;
    let errorCode: string | undefined;
    const url = new URL(request.url);
    try {
      if (url.origin !== env.APP_ORIGIN && env.ORIGIN_KEY && equal(request.headers.get('X-W-Mail-Origin-Key') || '', env.ORIGIN_KEY)) {
        request = new Request(env.APP_ORIGIN + url.pathname + url.search, request);
      }
      response = await fetchRoute(request, env);
    }
    catch (e) { const error = fault(e); response = json({ error: error.code }, error.status);
      if (error.status >= 500) {
        errorCode = error.code;
        console.error(JSON.stringify({ event: 'http.error', status: error.status, code: errorCode, route: span?.spanName }));
      }
    }
    ctx.waitUntil(finish(env, dispatch, response.status, errorCode, false));
    const nonce = random();
    const config = radarConfig(env);
    const bootstrap = browserBootstrap(env, nonce);
    const radarState = radarStatus(env).status;
    const isPage = response.headers.get('Content-Type')?.startsWith('text/html') && !url.pathname.startsWith('/api/');
    if (isPage) response = new HTMLRewriter()
      .on('html', { element(element) { element.setAttribute('data-radar-status', radarState); } })
      .on('script[src="/app.js"]', { element(element) { if (bootstrap) element.setAttribute('nonce', nonce); } })
      .on('head', { element(element) { if (bootstrap) element.prepend(bootstrap, { html: true }); } })
      .transform(response);
    const headers = new Headers(response.headers);
    headers.set('X-W-Mail-Radar-Status', radarState);
    if (isPage) headers.set('Cache-Control', 'no-store');
    if (url.pathname === '/mcp') { headers.set('Cache-Control', 'no-store'); if (response.status === 401) headers.set('WWW-Authenticate', 'Bearer realm="w-mail"'); }
    headers.set('X-Content-Type-Options', 'nosniff'); headers.set('Referrer-Policy', 'same-origin');
    headers.set('Content-Security-Policy', `default-src 'self'; script-src ${isPage && bootstrap ? "'nonce-" + nonce + "' 'strict-dynamic'" : "'self'"}; connect-src 'self'${config ? " " + config.endpoint : ""}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; frame-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    ctx.waitUntil(finish(env, span, response.status, errorCode));
    return new Response(response.body, { status: response.status, headers });
  },
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    initialize(env, ctx);
    const mb = await directory(env).resolveAddress(message.to.toLowerCase());
    if (!mb) { message.setReject('Unknown recipient'); return; }
    // P1 bounds MIME parsing memory below the platform's 25 MiB inbound maximum.
    if (message.rawSize > 5 * 1024 * 1024) { message.setReject('W-Mail P1 inbound limit is 5 MiB'); return; }
    const raw = await new Response(message.raw).arrayBuffer(), digest = await hash(raw);
    const receiptId = await hash(`${mb.id}:${message.from.toLowerCase()}:${message.to.toLowerCase()}:${digest}`);
    const rawKey = `raw/${mb.id}/${receiptId}.eml`, receivedAt = Date.now();
    try {
      await mailbox(env, mb.id).reserveInbound(mb, receiptId, rawKey, message.from, message.to, raw.byteLength);
      await env.RAW.put(rawKey, raw, { customMetadata: { mailboxId: mb.id, from: message.from, to: message.to, receiptId, receivedAt: String(receivedAt) }, httpMetadata: { contentType: 'message/rfc822' } });
      await mailbox(env, mb.id).accept(mb, receiptId, rawKey, message.from, message.to, receivedAt);
    } catch {
      console.error(JSON.stringify({ event: 'mail.receive.failed', mailboxId: mb.id, receiptId }));
      // No claim that throwing guarantees upstream retry. Reject rather than silently acknowledge.
      message.setReject('Mailbox storage temporarily unavailable; contact the recipient');
    }
  },
  async queue(batch: MessageBatch<DeliveryEvent>, env: Env, ctx: ExecutionContext): Promise<void> {
    initialize(env, ctx);
    for (const item of batch.messages) {
      const consume = runtimeSpan(env, "queue.delivery.consume", "consumer");
      try {
        const event = item.body, p = event?.payload;
        assert(event?.source?.type === 'email.sending' && mailDomains(env).includes(event.source.domain) && p &&
          /^[A-Za-z0-9_-]{1,128}$/.test(p.eventId) && typeof p.messageId === 'string' &&
          typeof p.recipient === 'string' && /^cf\.email\.sending\.message\.(delivered|deferred|bounced|failed|rejected|complained)$/.test(event.type), 400, 'invalid_event');
        const mapping = await directory(env).resolveProvider(p.messageId); assert(mapping, 503, 'event_not_correlated');
        const write = child(consume, "mailbox.applyDelivery");
        try {
          await mailbox(env, mapping.mailbox_id).applyDelivery(mapping.job_id, event);
          ctx.waitUntil(finish(env, write, 200));
        } catch (error) {
          ctx.waitUntil(finish(env, write, 500, undefined, false));
          throw error;
        }
        item.ack();
        ctx.waitUntil(finish(env, consume, 200));
      } catch {
        item.retry({ delaySeconds: 60 });
        ctx.waitUntil(finish(env, consume, 503));
      }
    }
  },
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    initialize(env, ctx);
    ctx.waitUntil(finish(env, runtimeSpan(env, "runtime.heartbeat"), 200));
    // Bounded orphan reconciliation. Only project-owned raw objects are inspected.
    const store = directory(env), cursor = await store.getReconcileCursor();
    const page = await env.RAW.list({ prefix: 'raw/', limit: 100, include: ['customMetadata'], ...(cursor ? { cursor } : {}) });
    for (const object of page.objects) {
      const m = object.customMetadata;
      if (!m?.mailboxId || !m.receiptId || !m.to || !m.from) continue;
      const mb = await store.resolveAddress(m.to); if (!mb || mb.id !== m.mailboxId) continue;
      await mailbox(env, mb.id).accept(mb, m.receiptId, object.key, m.from, m.to, Number(m.receivedAt) || object.uploaded.getTime());
    }
    await store.setReconcileCursor(page.truncated ? page.cursor : undefined);
  },
} satisfies ExportedHandler<Env, DeliveryEvent>;
