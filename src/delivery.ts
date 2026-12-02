import type {Env, SystemDeliveryInput} from './types';
import {base64, check, email, equal, unbase64} from './util';

// This fixed producer is infrastructure, not a user, project key or admin role.
export const W_ID_SENDER_PROJECT = 'w-platform';
export function systemMailboxId(env:Env):string {
  check(typeof env.W_ID_DELIVERY_MAILBOX_ID==='string' && /^[a-f0-9]{32}$/.test(env.W_ID_DELIVERY_MAILBOX_ID),503,'system_delivery_unavailable');
  return env.W_ID_DELIVERY_MAILBOX_ID;
}
export const SYSTEM_EVENT_TTL = {
  'auth.email_verification_code':900000, 'auth.magic_link':900000, 'auth.password_reset':3600000,
  'workspace.invitation':604800000, 'project_auth.invitation.en':604800000, 'project_auth.invitation.zh-CN':604800000,
  'security.password_changed':86400000, 'security.mfa_disabled':86400000, 'security.new_device_login':86400000,
  'security.api_key_created':86400000, 'security.key_revealed':86400000, 'provider_probe':900000,
} as const;
export const PROVIDER_REJECTIONS = ['E_VALIDATION_ERROR', 'E_FIELD_MISSING', 'E_TOO_MANY_RECIPIENTS', 'E_SENDER_NOT_VERIFIED', 'E_RECIPIENT_NOT_ALLOWED', 'E_RECIPIENT_SUPPRESSED', 'E_ACCOUNT_SUSPENDED', 'E_SENDER_DOMAIN_NOT_AVAILABLE', 'E_CONTENT_TOO_LARGE', 'E_HEADER_NOT_ALLOWED', 'E_DAILY_LIMIT_EXCEEDED', 'E_RATE_LIMIT_EXCEEDED'];
export function providerError(error:unknown):string {
  const code = (error as {code?:unknown})?.code;
  return typeof code === 'string' && PROVIDER_REJECTIONS.includes(code) ? code : 'provider_result_unknown';
}
export function authenticateSystemDelivery(request:Request,env:Env):void {
  check(!request.headers.has('Origin'),403,'system_delivery_origin_denied');
  const key=env.W_ID_DELIVERY_KEY;
  check(typeof key==='string' && /^[A-Za-z0-9_-]{43}$/.test(key) &&
    ![env.W_ID_ACCOUNT_KEY,env.SESSION_KEY,env.ORIGIN_KEY,env.ROUTING_API_TOKEN].includes(key),503,'system_delivery_unavailable');
  systemMailboxId(env);
  check(equal(request.headers.get('X-W-Mail-Delivery-Key') || '',key),401,'system_delivery_unauthorized');
}
export function systemDeliveryInput(raw:Record<string,unknown>,operationId:string):SystemDeliveryInput {
  check(/^mdj_[a-f0-9]{32}$/.test(operationId),400,'invalid_delivery_id');
  check(Object.keys(raw).every(key=>['eventId','eventType','attemptId','expiresAt','to','subject','text','html'].includes(key)),400,'invalid_system_delivery');
  check(raw.eventId===operationId && raw.attemptId===operationId,400,'invalid_delivery_context');
  check(typeof raw.eventType==='string' && Object.hasOwn(SYSTEM_EVENT_TTL,raw.eventType),400,'invalid_system_event');
  check(Number.isSafeInteger(raw.expiresAt) && Number(raw.expiresAt)>0 &&
    Number(raw.expiresAt)<=Date.now()+SYSTEM_EVENT_TTL[raw.eventType as keyof typeof SYSTEM_EVENT_TTL],400,'invalid_delivery_expiry');
  check(typeof raw.subject==='string' && raw.subject.length>0 && raw.subject.length<=998 && !/[\r\n\x00]/.test(raw.subject),400,'invalid_subject');
  for(const value of [raw.text,raw.html]) check(value===undefined || (typeof value==='string' && new TextEncoder().encode(value).length<=256*1024),413,'delivery_body_limit');
  check((typeof raw.text==='string' && raw.text.length>0)||(typeof raw.html==='string' && raw.html.length>0),400,'delivery_body_required');
  if(raw.eventType==='provider_probe') check(raw.subject==='W-ID mail delivery probe' && raw.text==='W-ID transactional mail delivery probe.' && raw.html===undefined,400,'invalid_provider_probe');
  return {eventId:operationId,eventType:raw.eventType,attemptId:operationId,expiresAt:Number(raw.expiresAt),to:email(raw.to),subject:raw.subject,
    ...(raw.text===undefined?{}:{text:raw.text as string}),...(raw.html===undefined?{}:{html:raw.html as string})};
}
const encoder = new TextEncoder();
let cachedHmacKey: { raw: string; key: Promise<CryptoKey> } | null = null;

function hmacKey(raw: string): Promise<CryptoKey> {
  if (cachedHmacKey && cachedHmacKey.raw === raw) return cachedHmacKey.key;
  const key = crypto.subtle.importKey('raw', unbase64(raw), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']).catch(err => {
    if (cachedHmacKey?.raw === raw) cachedHmacKey = null;
    throw err;
  });
  cachedHmacKey = { raw, key };
  return key;
}

export async function deliveryFingerprint(env: Env, purpose: 'payload' | 'recipient', value: unknown): Promise<string> {
  // Data verification survives sender-credential revocation/rotation. SESSION_KEY
  // is the existing product data-protection key, not the delivery credential.
  check(env.SESSION_KEY && /^[A-Za-z0-9_-]{43}$/.test(env.SESSION_KEY), 503, 'system_delivery_unavailable');
  const key = await hmacKey(env.SESSION_KEY);
  return base64(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(JSON.stringify(['w-mail-delivery:v1', purpose, value])))));
}
// Both ordinary and fixed-producer mail use this single bounded provider call.
export async function sendProvider(env:Env,message:EmailMessageBuilder):Promise<EmailSendResult> {
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    const result=await Promise.race([env.EMAIL.send(message),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('send_timeout')),15000);})]);
    check(result && typeof result.messageId==='string' && result.messageId.length>0,503,'provider_id_missing');
    return result;
  } finally { if(timer!==undefined)clearTimeout(timer); }
}
