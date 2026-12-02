import type { Env, Mailbox, Principal, PublicPrincipal, SendContent } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedAesKey: { raw: string; key: Promise<CryptoKey> } | null = null;
let cachedFleetProjects: { raw: string; list: string[] } | null = null;
let cachedRatePolicies: { raw: string; map: Record<string, unknown> } | null = null;

function aesKey(env: Env): Promise<CryptoKey> {
  const raw = env.SESSION_KEY;
  if (cachedAesKey && cachedAesKey.raw === raw) return cachedAesKey.key;
  const key = crypto.subtle.importKey('raw', unbase64(raw), 'AES-GCM', false, ['encrypt', 'decrypt']).catch(err => {
    if (cachedAesKey?.raw === raw) cachedAesKey = null;
    throw err;
  });
  cachedAesKey = { raw, key };
  return key;
}

export function ownerKey(actor: Principal): string {
  return actor.kind === 'project' ? `project:${actor.projectId}` : actor.userId;
}

export function operationActor(actor: Principal): string {
  return actor.kind === 'project' ? ownerKey(actor) : `${actor.userId}:${actor.grantId ?? 'user'}`;
}

export function publicPrincipal(actor: Principal): PublicPrincipal {
  if (actor.kind === 'project') return { kind: 'project', projectId: actor.projectId };
  const { sessionHash: _binding, ...result } = actor;
  return result;
}

export function fleetProjects(env: Env): string[] {
  const raw = env.FLEET_PROJECT_IDS;
  if (!raw) return [];
  if (cachedFleetProjects && cachedFleetProjects.raw === raw) return cachedFleetProjects.list;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { check(false, 503, 'business_scope_unavailable'); }
  check(
    Array.isArray(value) && value.length <= 1000 &&
    value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 200 && id === id.trim()),
    503,
    'business_scope_unavailable',
  );
  const list = [...new Set(value as string[])];
  cachedFleetProjects = { raw, list };
  return list;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}

export function assert(ok: unknown, status: number, code: string): asserts ok {
  if (!ok) throw new ApiError(status, code);
}

export const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });
export const id = () => crypto.randomUUID().replaceAll('-', '');
export const random = () => base64(crypto.getRandomValues(new Uint8Array(32)));

export function bytesToStdBase64(a: Uint8Array): string {
  if (a.length <= 0x8000) return btoa(String.fromCharCode(...a));
  const chunks: string[] = [];
  for (let i = 0; i < a.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...a.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(''));
}

export const base64 = (a: Uint8Array) => bytesToStdBase64(a).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

export function unbase64(s: string): Uint8Array {
  return Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0));
}

export async function hash(s: string | ArrayBuffer): Promise<string> {
  const b = typeof s === 'string' ? encoder.encode(s) : s;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', b))).map(x => x.toString(16).padStart(2, '0')).join('');
}

export function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export function email(value: unknown): string {
  assert(
    typeof value === 'string' && value.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value),
    400,
    'invalid_email',
  );
  return value.toLowerCase();
}

export function sendContent(raw: Record<string, unknown>, draft = false): SendContent {
  const addresses = (v: unknown, required: boolean): string[] => {
    assert(Array.isArray(v) || (!required && v === undefined), 400, 'recipients_must_be_arrays');
    const out = (v as unknown[] | undefined)?.map(email) ?? [];
    assert(!required || draft || out.length > 0, 400, 'recipient_required');
    return out;
  };
  const to = addresses(raw.to, true), cc = addresses(raw.cc, false), bcc = addresses(raw.bcc, false);
  assert(to.length + cc.length + bcc.length <= 50, 400, 'too_many_recipients');
  assert(
    typeof raw.subject === 'string' && (draft || raw.subject.length > 0) && raw.subject.length <= 998 && !/[\r\n\x00]/.test(raw.subject),
    400,
    'invalid_subject',
  );
  for (const value of [raw.text, raw.html]) {
    assert(value === undefined || (typeof value === 'string' && encoder.encode(value).length <= 256 * 1024), 413, 'body_limit_256_kib');
  }
  assert(draft || (typeof raw.text === 'string' && raw.text.length > 0) || (typeof raw.html === 'string' && raw.html.length > 0), 400, 'body_required');
  assert(raw.inReplyTo === undefined || (typeof raw.inReplyTo === 'string' && raw.inReplyTo.length <= 998 && !/[\r\n\x00]/.test(raw.inReplyTo)), 400, 'invalid_reply_id');
  if (raw.context !== undefined) {
    const context = raw.context as Record<string, unknown>;
    assert(
      context && typeof context === 'object' && !Array.isArray(context) && Object.keys(context).length === 3 &&
      ['eventId', 'eventType', 'attemptId'].every(key => typeof context[key] === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(context[key] as string)),
      400,
      'invalid_delivery_context',
    );
  }
  assert(raw.category === undefined && raw.security === undefined, 400, 'delivery_category_not_selectable');
  return {
    to, cc, bcc, subject: raw.subject,
    text: typeof raw.text === 'string' ? raw.text : '',
    ...(raw.html === undefined ? {} : { html: raw.html as string }),
    ...(raw.inReplyTo ? { inReplyTo: raw.inReplyTo as string } : {}),
    ...(raw.context === undefined ? {} : { context: raw.context as SendContent['context'] }),
  };
}

export function recipients(content: SendContent): string[] {
  return [...content.to, ...(content.cc ?? []), ...(content.bcc ?? [])];
}

export async function seal(env: Env, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(env);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(value));
  return base64(iv) + '.' + base64(new Uint8Array(encrypted));
}

export async function open(env: Env, value: string): Promise<string> {
  const [iv, data] = value.split('.');
  const key = await aesKey(env);
  return decoder.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64(iv) }, key, unbase64(data)));
}

export async function userPrincipalFromToken(env: Env, accessToken: string, userId: string): Promise<Principal> {
  let claims: Record<string, unknown>;
  try { claims = JSON.parse(atob(accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); }
  catch { rpcError(401, 'session_expired'); }
  check(
    claims && typeof claims === 'object' && claims.sub === userId && claims.aud === env.W_ID_CLIENT_ID &&
    typeof claims.sid === 'string' && claims.sid.length > 0 && claims.sid.length <= 256,
    401,
    'session_expired',
  );
  return { kind: 'user', userId, sessionHash: await hash(claims.sid) };
}

export function directory(env: Env) {
  return env.DIRECTORY.get(env.DIRECTORY.idFromName('fleet-internal'));
}

export function mailDomains(env: Env): string[] {
  return [...new Set([env.MAIL_DOMAIN, ...(env.MAIL_DOMAINS || '').split(',')].map(d => d.trim().toLowerCase()).filter(Boolean))];
}

export function mailbox(env: Env, mailboxId: string) {
  return env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));
}

export function fault(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  // DO RPC preserves messages but not custom Error fields.
  const match = error instanceof Error && /^API:(\d+):([a-z0-9_]+)$/.exec(error.message);
  return match ? new ApiError(Number(match[1]), match[2]) : new ApiError(503, 'service_unavailable');
}

export function rpcError(status: number, code: string): never {
  throw new Error(`API:${status}:${code}`);
}

export function check(ok: unknown, status: number, code: string): asserts ok {
  if (!ok) rpcError(status, code);
}

// Policy keys come only from the directory-owned mailbox, never request content.
export function sendRatePolicy(env: Env, mb: Mailbox): { key: string; minuteRecipients: number; hourRecipients: number; intervalMs: number } {
  const policyScope = mb.ownerKind === 'project' ? `project:${mb.ownerId}` : `w-mail:user:${mb.ownerId}`;
  const raw = env.SEND_RATE_POLICIES || '';
  let policies: Record<string, unknown>;
  if (!raw) {
    policies = {};
  } else if (cachedRatePolicies && cachedRatePolicies.raw === raw) {
    policies = cachedRatePolicies.map;
  } else {
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { check(false, 503, 'invalid_send_rate_policy'); }
    check(parsed && typeof parsed === 'object' && !Array.isArray(parsed), 503, 'invalid_send_rate_policy');
    policies = parsed as Record<string, unknown>;
    cachedRatePolicies = { raw, map: policies };
  }
  const selected = mb.ownerKind === 'project' ? mb.ownerId : 'personal';
  const value = Object.hasOwn(policies, selected) ? policies[selected] : {};
  check(
    value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(k => ['minuteRecipients', 'hourRecipients', 'intervalMs'].includes(k)),
    503,
    'invalid_send_rate_policy',
  );
  const policy = { minuteRecipients: 10, hourRecipients: 100, intervalMs: 6000, ...value };
  check(
    [policy.minuteRecipients, policy.hourRecipients, policy.intervalMs].every(n => Number.isSafeInteger(n) && n >= 1) &&
    policy.intervalMs >= 1000,
    503,
    'invalid_send_rate_policy',
  );
  return { key: policyScope, ...policy };
}
