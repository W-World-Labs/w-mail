import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const distribution = dirname(require.resolve('dompurify'));
mkdirSync('public/vendor', { recursive: true });
copyFileSync(join(distribution, 'purify.es.mjs'), 'public/vendor/purify.mjs');

// Preserve the upstream license choices and copyright with the served sanitizer.
for (const name of ['LICENSE','LICENSE-MPL']) copyFileSync(join(distribution, '..', name), 'public/vendor/DOMPurify-' + name);
copyFileSync(join(distribution, '..', 'src', 'license_header'), 'public/vendor/DOMPurify-NOTICE.txt');

// Exact owning browser runtime: collector configuration remains independent.
copyFileSync('vendor/w-radar-browser-1.5.27/sdk.js', 'public/vendor/radar-sdk.js');
copyFileSync('vendor/w-radar-browser-1.5.27/LICENSE', 'public/vendor/radar-LICENSE');
