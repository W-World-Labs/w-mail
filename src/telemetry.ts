import { startSpan, startChildSpan, parseTraceparent, recordSpan, captureError, type Span, type XRadarConfig } from '@w/xradar';
import { RELEASE, type Env } from './types';

const routeParts = new Set('api v1 auth health domains preferences mailboxes messages threads drafts sends grants members body raw attachments admin send-reviews system w-id login logout callback me register recover account'.split(' '));
let initializedFor = '';
let delivery: 'pending' | 'ready' | 'failed' = 'pending';

type Config = XRadarConfig & { code: string; endpoint: string; workspaceId: string; projectId: string; region: string; environment: string };
function disabled(env: Env): boolean {
  return ['false', '0', 'no', 'off'].includes(env.W_RADAR_ENABLED?.trim().toLowerCase() || '');
}
export function radarConfig(env: Env): Config | null {
  if (disabled(env)) return null;
  if (env.W_RADAR_ENABLED !== undefined && !['true','1','yes','on'].includes(env.W_RADAR_ENABLED.trim().toLowerCase())) return null;
  if (env.SERVICE_NAME !== undefined && !/^[A-Za-z0-9_.-]{1,100}$/.test(env.SERVICE_NAME)) return null;
  if ([env.W_RADAR_BROWSER_BEHAVIOR, env.W_RADAR_BROWSER_PERFORMANCE, env.W_RADAR_BROWSER_ERRORS, env.W_RADAR_BROWSER_NETWORK].some(value => value !== undefined && !['true', 'false'].includes(value))) return null;
  if (env.W_RADAR_ENVIRONMENT && !/^[a-z0-9_-]{1,40}$/.test(env.W_RADAR_ENVIRONMENT)) return null;
  if (env.W_RADAR_REGION && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(env.W_RADAR_REGION)) return null;
  if (env.W_RADAR_BROWSER_HEARTBEAT_MS && !/^(?:0|[1-9][0-9]{0,8})$/.test(env.W_RADAR_BROWSER_HEARTBEAT_MS)) return null;
  const values = [env.W_RADAR_CODE, env.W_RADAR_WORKSPACE_ID, env.W_RADAR_PROJECT_ID, env.W_RADAR_REGION];
  if (!values.every(value => typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value))) return null;
  try {
    const endpoint = new URL(env.W_RADAR_ENDPOINT || env.W_RADAR_URL || env.W_RADAR_ORIGIN || '');
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') return null;
    if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname))) return null;
    return { code: env.W_RADAR_CODE!, endpoint: endpoint.origin, workspaceId: env.W_RADAR_WORKSPACE_ID!, projectId: env.W_RADAR_PROJECT_ID!, region: env.W_RADAR_REGION!,
      serviceName: env.SERVICE_NAME || 'w-mail', release: RELEASE, environment: env.W_RADAR_ENVIRONMENT || 'production', clientKind: 'server', runtime: 'cloudflare-worker', platform: 'server' };
  } catch { return null; }
}
export function radarStatus(env: Env) {
  if (disabled(env)) return { enabled: false, status: 'disabled' };
  if (!radarConfig(env)) return { enabled: true, status: 'degraded', reason: 'radar_configuration_unavailable' };
  return { enabled: true, status: delivery === 'ready' ? 'enabled' : 'degraded', reason: delivery === 'ready' ? undefined : delivery === 'failed' ? 'radar_collector_unavailable' : 'radar_initializing', region: env.W_RADAR_REGION };
}
export function initialize(env: Env, ctx: ExecutionContext): void {
  const config = radarConfig(env);
  if (!config) return;
  const key = JSON.stringify([config.endpoint, config.code, config.workspaceId, config.projectId, config.region]);
  if (initializedFor === key) return;
  initializedFor = key; delivery = 'pending';
  ctx.waitUntil(finish(env, startSpan('runtime.init', { spanKind: 'internal' }), 200));
}
export function trace(request: Request, env: Env): Span | null {
  if (!radarConfig(env)) return null;
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/api/') && !path.startsWith('/auth/') && path !== '/mcp') return null;
  // Route words only: never export query strings, opaque IDs or user text.
  const route = path.split('/').map(part => !part || routeParts.has(part) ? part : ':id').join('/');
  const incoming = parseTraceparent(request.headers.get('traceparent'));
  const parent = incoming && !/^0+$/.test(incoming.traceId) && !/^0+$/.test(incoming.spanId) ? incoming : null;
  return startSpan(`http.server ${request.method} ${route}`, { spanKind: 'server', parent });
}
export function child(parent: Span | null, spanName: string): Span | null {
  return parent ? startChildSpan(parent, spanName, { spanKind: 'internal' }) : null;
}
export function runtimeSpan(env: Env, spanName: string, spanKind = 'internal'): Span | null {
  return radarConfig(env) ? startSpan(spanName, { spanKind }) : null;
}
export async function finish(env: Env, span: Span | null, status: number, errorCode?: string, reportError = true): Promise<void> {
  const config = radarConfig(env);
  if (!config || !span) return;
  const fetcher: typeof fetch = async (input, init) => {
    try {
      const response = await fetch(input, { ...init, redirect: 'manual', signal: AbortSignal.timeout(3000) });
      const acknowledgement = response.ok ? await response.clone().json().catch(() => null) as { success?: boolean; events_received?: number } | null : null;
      const accepted = response.ok && acknowledgement?.success !== false && acknowledgement?.events_received !== 0;
      delivery = accepted ? 'ready' : 'failed';
      if (!accepted) { initializedFor = ''; console.error(JSON.stringify({ event: 'radar.degraded', status: response.status })); }
      return response;
    } catch {
      delivery = 'failed'; initializedFor = '';
      console.error(JSON.stringify({ event: 'radar.degraded', reason: 'collector_unavailable' }));
      throw new Error('radar_collector_unavailable');
    }
  };
  await recordSpan(config, span, status >= 500 ? 'error' : 'ok', { 'http.status_code': status, region: config.region, project_id: config.projectId, workspace_id: config.workspaceId }, { fetcher, timeoutMs: 3000 });
  if (status >= 500 && reportError) await captureError(config, new Error(`${span.spanName}: ${status}`), { fetcher, timeoutMs: 3000, handled: true,
    context: { error_code: errorCode, trace_id: span.traceId, span_id: span.spanId }, tags: { region: config.region, project_id: config.projectId, workspace_id: config.workspaceId } });
}
export function browserBootstrap(env: Env, nonce: string): string {
  const config = radarConfig(env);
  if (!config) return '';
  const flag = (value: string | undefined) => value === 'false' ? 'false' : 'true';
  return `<script async nonce="${nonce}" crossorigin="anonymous" referrerpolicy="no-referrer" src="/radar.js" data-code="${config.code}" data-endpoint="${config.endpoint}" data-workspace-id="${config.workspaceId}" data-project-id="${config.projectId}" data-region="${config.region}" data-client-kind="w-mail-browser" data-heartbeat-interval-ms="${env.W_RADAR_BROWSER_HEARTBEAT_MS || '30000'}" data-release="${RELEASE}" data-environment="${config.environment}" data-allow-url-query="false" data-track-behavior="${env.W_RADAR_BROWSER_BEHAVIOR === 'true' ? 'true' : 'false'}" data-track-performance="${flag(env.W_RADAR_BROWSER_PERFORMANCE)}" data-capture-global-errors="${flag(env.W_RADAR_BROWSER_ERRORS)}" data-capture-network="${flag(env.W_RADAR_BROWSER_NETWORK)}"></script>`;
}
