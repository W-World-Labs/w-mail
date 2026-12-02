import type { Env, Principal, ProjectMailScope, ProjectPrincipal, Scope, RecipientTarget } from './types';
import { PROJECT_MAIL_SCOPES, USER_AGENT } from './types';
import { base64, check, directory, email } from './util';

const encoder = new TextEncoder();

const PROJECT_ACTION_SCOPE: Record<Scope, ProjectMailScope> = {
  'mailboxes:create': 'mail:provision', 'messages:read': 'mail:read',
  'messages:write': 'mail:write', 'drafts:write': 'mail:write', 'messages:send': 'mail:send',
};

export function projectActionScope(actor: ProjectPrincipal, action?: Scope): ProjectMailScope {
  return action ? PROJECT_ACTION_SCOPE[action] : actor.accessScope;
}

export async function authenticateProject(
  env: Env,
  projectId: string | null,
  token: string,
  preferredScope?: ProjectMailScope,
): Promise<ProjectPrincipal> {
  check(projectId && projectId === projectId.trim() && projectId.length <= 200, 400, 'project_id_required');
  check(token.startsWith('wid_sk_') && token.length <= 512, 401, 'project_server_key_required');
  let response: Response;
  try {
    response = await fetch(env.W_ID_SSO_URL + '/api/projects/' + encodeURIComponent(projectId) + '/keys/introspect', {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { apikey: token, 'Content-Type': 'application/json', 'User-Agent': USER_AGENT }, body: '{}',
    });
  } catch { check(false, 503, 'identity_unavailable'); }
  check(response.ok, [400, 401, 403, 404].includes(response.status) ? 401 : 503,
    [400, 401, 403, 404].includes(response.status) ? 'project_key_inactive' : 'identity_unavailable');
  let value: Record<string, unknown>;
  try { value = await response.json() as Record<string, unknown>; }
  catch { check(false, 503, 'identity_unavailable'); }
  check(value && value.kind === 'server' && value.project_id === projectId && typeof value.key_id === 'string' &&
    value.key_id.length > 0 && value.key_id.length <= 200 && Array.isArray(value.scopes), 401, 'project_key_inactive');
  const scopes = value.scopes as unknown[];
  const accessScope = (preferredScope && scopes.includes(preferredScope) ? preferredScope : undefined)
    ?? PROJECT_MAIL_SCOPES.find(scope => scopes.includes(scope));
  check(accessScope, 403, 'project_mail_scope_required');
  const keyDigest = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(token))));
  const actor: ProjectPrincipal = { kind: 'project', projectId, keyId: value.key_id, keyDigest, accessScope };
  await directory(env).verifyAccount(actor);
  return actor;
}

async function checkProject(env: Env, actor: ProjectPrincipal, requiredScope: ProjectMailScope): Promise<void> {
  check(typeof actor.projectId === 'string' && actor.projectId.length > 0 && typeof actor.keyId === 'string' &&
    actor.keyId.length > 0 && /^[A-Za-z0-9_-]{43}$/.test(actor.keyDigest) && PROJECT_MAIL_SCOPES.includes(requiredScope), 401, 'project_key_inactive');
  const state = await accountApi(env, 'projects/check', {
    projectId: actor.projectId, keyId: actor.keyId, keyDigest: actor.keyDigest, requiredScope,
  });
  check(state.projectId === actor.projectId && state.keyId === actor.keyId &&
    typeof state.projectActive === 'boolean' && typeof state.keyActive === 'boolean' &&
    typeof state.scopeAllowed === 'boolean', 503, 'identity_unavailable');
  check(state.projectActive, 403, 'project_inactive');
  check(state.keyActive, 401, 'project_key_inactive');
  check(state.scopeAllowed, 403, 'scope_denied');
  check(state.active === true && typeof state.workspaceId === 'string' && state.workspaceId.length > 0, 503, 'identity_unavailable');
}

export async function resolveRecipient(env:Env,actor:ProjectPrincipal,userId:unknown):Promise<RecipientTarget> {
  check(typeof userId === 'string' && userId.length > 0 && encoder.encode(userId).length <= 128 && !/[\p{White_Space}\p{Cc}]/u.test(userId), 400, 'invalid_recipient_user_id');
  const result=await accountApi(env,'recipients/resolve',{projectId:actor.projectId,keyId:actor.keyId,keyDigest:actor.keyDigest,userId});
  check(result.projectId===actor.projectId && result.userId===userId && typeof result.address==='string' &&
    (result.source==='w-mail' && typeof result.mailboxId==='string' && /^[a-f0-9]{32}$/.test(result.mailboxId) || result.source==='verified-email' && result.mailboxId===null),503,'identity_unavailable');
  let address:string;
  try { address=email(result.address); } catch { check(false,503,'identity_unavailable'); }
  const target:RecipientTarget={userId,address,mailboxId:result.mailboxId as string|null,source:result.source as RecipientTarget['source']};
  if(target.source==='w-mail')await directory(env).verifyRecipientTarget(target);
  return target;
}

// This credential belongs only to the W-Mail account integration. It cannot
// administer W-ID, read other products, or replace the user's OAuth consent.
export async function accountApi(env: Env, path: string, data: unknown, token?: string): Promise<Record<string, unknown>> {
  check((env.W_ID_ACCOUNT_KEY?.length ?? 0) >= 32, 503, 'account_integration_unavailable');
  let response: Response;
  try {
    response = await fetch(env.W_ID_SSO_URL + '/api/products/w-mail/' + path, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json', 'X-W-Mail-Key': env.W_ID_ACCOUNT_KEY!,
        'User-Agent': USER_AGENT, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(data),
    });
  } catch { check(false, 503, 'identity_unavailable'); }
  let result: Record<string, unknown>;
  try { result = await response.json() as Record<string, unknown>; }
  catch { check(false, 503, 'identity_unavailable'); }
  // Do not reflect arbitrary upstream bodies or credentials to the caller.
  if (!response.ok) {
    const known = ['account_frozen', 'account_inactive', 'grant_inactive', 'login_identifier_taken', 'recovery_required', 'recent_reauth_required',
      ...(path==='recipients/resolve'?['project_key_inactive','scope_denied','project_inactive','recipient_inactive','recipient_mail_account_inactive','recipient_unavailable','recipient_mailbox_selection_required']:[])];
    check(false, [400, 401, 403, 409,...(path==='recipients/resolve'?[404]:[])].includes(response.status) ? response.status : 503,
      typeof result.error === 'string' && known.includes(result.error) ? result.error : 'account_integration_unavailable');
  }
  return result;
}

export async function checkAccount(env: Env, actor: Principal, eligibilityOnly = false, action?: Scope): Promise<void> {
  if (actor.kind === 'project') return checkProject(env, actor, projectActionScope(actor, action));
  if (actor.kind === 'business') {
    check(action === undefined || action === 'messages:read', 403, 'business_read_only');
    const human = typeof actor.sessionHash === 'string' && /^[a-f0-9]{64}$/.test(actor.sessionHash);
    const bot = typeof actor.grantId === 'string' && actor.grantId.length > 0;
    check(human !== bot && (human ? actor.grantId === undefined : actor.sessionHash === undefined), 401, 'business_proof_required');
    const state = await accountApi(env, 'check', { userId: actor.userId, requiredScope: 'business:read',
      ...(human ? {sessionHash: actor.sessionHash} : {grantId: actor.grantId}) });
    check(human ? state.sessionActive === true : state.grantActive === true, 401, 'session_or_grant_inactive');
    check(state.active === true && state.businessReadAllowed === true, 403, 'business_read_denied');
    return;
  }
  if (actor.kind === 'user' && !eligibilityOnly) check(typeof actor.sessionHash === 'string' && /^[a-f0-9]{64}$/.test(actor.sessionHash), 401, 'session_expired');
  const state = await accountApi(env, 'check', { userId: actor.userId, ...(actor.grantId ? { grantId: actor.grantId } : {}), ...(actor.sessionHash ? { sessionHash: actor.sessionHash } : {}) });
  if (actor.kind === 'user' && !eligibilityOnly) check(state.sessionActive === true, 401, 'session_expired');
  if (actor.kind === 'bot') check(state.grantActive === true, 401, 'grant_inactive');
  check(state.active === true, 403, state.status === 'frozen' ? 'account_frozen' : 'account_inactive');
}
