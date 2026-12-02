import { readFileSync, lstatSync, writeFileSync, unlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const release = JSON.parse(readFileSync('release-manifest.json', 'utf8'));
if (release.repository !== 'W-World-Labs/w-mail' || !/^[a-f0-9]{40}$/.test(release.git_hash)) throw new Error('Use the verified GitHub Worker release.');
for (const [path, digest] of Object.entries(release.files)) {
  if (path.startsWith('/') || path.split('/').includes('..') || createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) throw new Error('Release file differs: ' + path);
}

const source = process.env.W_MAIL_RUNTIME_ENV_FILE;
if (!source) throw new Error('Set W_MAIL_RUNTIME_ENV_FILE to a mode-0600 runtime configuration file.');
const sourceStat = lstatSync(source);
if (!sourceStat.isFile() || (sourceStat.mode & 0o777) !== 0o600) throw new Error('Runtime file must be a regular mode-0600 file.');
const runtime = {};
for (const line of readFileSync(source, 'utf8').split('\n')) {
  if (!line.trim() || line.trim().startsWith('#')) continue;
  const split = line.indexOf('=');
  if (split < 1) throw new Error('Invalid runtime environment file.');
  const key = line.slice(0, split), value = line.slice(split + 1);
  runtime[key] = value.startsWith('"') ? JSON.parse(value) : value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value;
}
const domain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const domains = (runtime.MAIL_DOMAINS || '').split(',');
function productionOrigin(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && value === url.origin && !url.hostname.endsWith('.invalid');
  } catch { return false; }
}
if (!productionOrigin(runtime.APP_ORIGIN) || !productionOrigin(runtime.W_ID_SSO_URL) ||
    !domains.includes(runtime.MAIL_DOMAIN) || domains.some(name => !domain.test(name) || name.endsWith('.invalid')) || !runtime.W_ID_ACCOUNT_KEY || !runtime.SESSION_KEY || !runtime.ORIGIN_KEY || !runtime.ROUTING_API_TOKEN ||
    !/^[a-f0-9]{32}$/.test(runtime.ROUTING_ZONE_ID || '')) throw new Error('Missing or noncanonical production configuration.');
// An explicit empty list is safe. Missing registration must not silently erase
// the production business scope when a new Worker version is deployed.
let fleetProjects;
try { fleetProjects = JSON.parse(runtime.FLEET_PROJECT_IDS); }
catch { throw new Error('Production FLEET_PROJECT_IDS must be a registered JSON array.'); }
if (!Array.isArray(fleetProjects) || fleetProjects.length > 1000 || !fleetProjects.every(id =>
    typeof id === 'string' && id.length > 0 && id.length <= 200 && id === id.trim())) throw new Error('Invalid production FLEET_PROJECT_IDS.');
if (['false','0','no','off'].includes((runtime.W_RADAR_ENABLED || '').trim().toLowerCase())) console.log('Radar disabled by independent startup configuration.');
else if (!(runtime.W_RADAR_ENDPOINT || runtime.W_RADAR_URL || runtime.W_RADAR_ORIGIN) || !['W_RADAR_CODE','W_RADAR_WORKSPACE_ID','W_RADAR_PROJECT_ID','W_RADAR_REGION'].every(key => runtime[key])) console.warn('Radar degraded: project/region startup configuration is incomplete; business activation is unchanged.');
const secrets = { SESSION_KEY: runtime.SESSION_KEY, ORIGIN_KEY: runtime.ORIGIN_KEY, ROUTING_API_TOKEN: runtime.ROUTING_API_TOKEN, W_ID_ACCOUNT_KEY: runtime.W_ID_ACCOUNT_KEY };
if(runtime.W_ID_DELIVERY_KEY!==undefined || runtime.W_ID_DELIVERY_MAILBOX_ID!==undefined){
  if(!/^[a-f0-9]{32}$/.test(runtime.W_ID_DELIVERY_MAILBOX_ID || '') || !/^[A-Za-z0-9_-]{43}$/.test(runtime.W_ID_DELIVERY_KEY || '') || Object.values(secrets).includes(runtime.W_ID_DELIVERY_KEY)) throw new Error('Invalid dedicated W-ID delivery key.');
  secrets.W_ID_DELIVERY_KEY=runtime.W_ID_DELIVERY_KEY;
}
for (const value of [secrets.SESSION_KEY,secrets.ORIGIN_KEY]) if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid security key format.');
function run(args, input) {
  const result = spawnSync(args[0], args.slice(1), { input, encoding: 'utf8', env: process.env });
  const scrub = value => Object.values(secrets).reduce((text,secret)=>text.replaceAll(secret,'[private credential]'),value || '');
  process.stdout.write(scrub(result.stdout)); process.stderr.write(scrub(result.stderr));
  if (result.status !== 0) process.exit(result.status || 1);
}
const allowedVars = new Set(['APP_ORIGIN','MAIL_DOMAIN','MAIL_DOMAINS','FLEET_PROJECT_IDS','SEND_RATE_POLICIES','W_ID_SSO_URL','W_ID_CLIENT_ID','W_ID_DELIVERY_MAILBOX_ID','ROUTING_ZONE_ID','SENDING_ENABLED','MAX_MAILBOXES','DAILY_RECIPIENT_LIMIT','SERVICE_NAME','W_RADAR_ENABLED','W_RADAR_WORKSPACE_ID','W_RADAR_PROJECT_ID','W_RADAR_REGION','W_RADAR_ENVIRONMENT','W_RADAR_BROWSER_BEHAVIOR','W_RADAR_BROWSER_PERFORMANCE','W_RADAR_BROWSER_ERRORS','W_RADAR_BROWSER_NETWORK','W_RADAR_BROWSER_HEARTBEAT_MS','W_RADAR_CODE','W_RADAR_ENDPOINT','W_RADAR_URL','W_RADAR_ORIGIN']);
for (const key of Object.keys(runtime)) {
  if (!Object.hasOwn(secrets, key) && !allowedVars.has(key)) throw new Error('Unexpected runtime configuration key: ' + key);
}
const sha = release.git_hash;
const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8'));
config.addresses = ['inbox@' + runtime.MAIL_DOMAIN];
const deployConfig = '.wrangler-release-' + process.pid + '.json';
writeFileSync(deployConfig, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
process.on('exit', () => unlinkSync(deployConfig));
run(['node_modules/.bin/wrangler', 'secret', 'bulk', '--config', deployConfig, '--env='], JSON.stringify(secrets));
const args = ['node_modules/.bin/wrangler', 'deploy', 'dist/index.js', '--no-bundle', '--config', deployConfig, '--env=', '--tag', 'git-' + sha.slice(0, 12), '--message', 'w-mail CI source ' + sha];
for (const [key, value] of Object.entries(runtime)) if (!Object.hasOwn(secrets, key)) args.push('--var', key + ':' + value);
run(args);
