import type { Env } from './types';
import { USER_AGENT } from './types';
import { check, mailDomains } from './util';

interface Rule {
  name?: string; enabled?: boolean; source?: string;
  matchers?: { type: string; field?: string; value?: string }[];
  actions?: { type: string; value?: string[] }[];
}
interface Result { success?: boolean; result?: Rule | Rule[]; result_info?: { total_pages?: number }; errors?: { code?: number }[] }

// Only new literal recipients on this product's domain are provisioned. Never
// update/delete rules, alter catch-all/DNS, or reuse deployment credentials here.
export async function ensureMailboxRoute(env: Env, address: string): Promise<void> {
  const [namePart, domain] = address.split('@');
  check(/^[a-z][a-z0-9-]{0,31}$/.test(namePart) && namePart !== 'inbox' && mailDomains(env).includes(domain)
    && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain), 400, 'invalid_mailbox_name');
  if (env.APP_ORIGIN === 'http://localhost:8787') return; // Local routing is simulated, like sending.
  const configured = !!env.ROUTING_API_TOKEN && /^[a-f0-9]{32}$/.test(env.ROUTING_ZONE_ID || '');
  if (!configured) console.error(JSON.stringify({event:'mailbox.routing.unconfigured',hasToken:!!env.ROUTING_API_TOKEN,validZone:/^[a-f0-9]{32}$/.test(env.ROUTING_ZONE_ID || '')}));
  check(configured, 503, 'mailbox_routing_unavailable');
  const base = `https://api.cloudflare.com/client/v4/zones/${env.ROUTING_ZONE_ID}/email/routing/rules`;
  const name = `W-Mail mailbox ${address}`, deadline = Date.now() + 18000;
  const owns = (r: Rule) => r.name === name && r.enabled === true && (!r.source || r.source === 'api')
    && r.matchers?.length === 1 && r.matchers[0].type === 'literal' && r.matchers[0].field === 'to' && r.matchers[0].value === address
    && r.actions?.length === 1 && r.actions[0].type === 'worker' && r.actions[0].value?.length === 1 && r.actions[0].value[0] === 'w-mail';
  async function api(query: string, method = 'GET', body?: unknown): Promise<Result> {
    check(Date.now() < deadline, 503, 'mailbox_routing_unavailable');
    try {
      // Workers supports manual/follow, not the Fetch standard's error mode.
      // Manual keeps authorization on this fixed origin; redirects fail below.
      const r = await fetch(base + query, { method, redirect: 'manual', signal: AbortSignal.timeout(Math.min(6000, deadline - Date.now())),
        headers: { Authorization: 'Bearer ' + env.ROUTING_API_TOKEN, 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      if (!r.ok) console.error(JSON.stringify({event:'mailbox.routing.http_error',status:r.status,contentType:r.headers.get('Content-Type')}));
      const value = await r.json() as Result;
      if (!r.ok || value.success !== true) console.error(JSON.stringify({ event:'mailbox.routing.failed', status:r.status, codes:value.errors?.map(e=>e.code) }));
      check(r.ok && value.success === true, 503, 'mailbox_routing_unavailable'); return value;
    } catch (error) { console.error(JSON.stringify({event:'mailbox.routing.request_failed',kind:error instanceof Error ? error.name : 'unknown'})); check(false, 503, 'mailbox_routing_unavailable'); }
  }
  async function find(): Promise<boolean> {
    // Rules are zone-wide, but the provider's default limit is200 per domain
    // across30 domains. Scan at most6000 rules plus a terminal page when
    // pagination metadata is absent. The shared deadline still fails closed.
    const matches: Rule[] = [];
    for (let page = 1; page <= 121; page++) {
      const value = await api(`?page=${page}&per_page=50`);
      check(Array.isArray(value.result), 503, 'mailbox_routing_unavailable');
      matches.push(...value.result.filter(r => r.matchers?.some(m => m.type === 'literal' && m.field === 'to' && m.value?.toLowerCase() === address)));
      const pages = value.result_info?.total_pages;
      if (value.result.length < 50 || (Number.isSafeInteger(pages) && Number(pages) >= page && pages === page)) {
        if (!matches.length) return false;
        check(matches.length === 1 && owns(matches[0]), 409, 'mailbox_name_taken'); return true;
      }
    }
    check(false, 503, 'mailbox_routing_unavailable');
  }
  if (await find()) return;
  try {
    const value = await api('', 'POST', { name, enabled: true, source: 'api',
      matchers: [{ type: 'literal', field: 'to', value: address }], actions: [{ type: 'worker', value: ['w-mail'] }] });
    check(value.result && !Array.isArray(value.result) && owns(value.result), 503, 'mailbox_routing_unavailable');
  } catch (error) {
    // A lost POST response may still have created the rule. Reconcile once;
    // never blindly repeat the mutation or take over someone else's address.
    if (!(await find())) throw error;
  }
}
