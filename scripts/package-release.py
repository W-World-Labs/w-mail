#!/usr/bin/env python3
"""Package the CI-built Worker and its exact deployment inputs."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tarfile

root = Path(__file__).resolve().parents[1]
source = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
version = json.loads((root / 'package.json').read_text())['version']
browser_source = root / 'vendor/w-radar-browser-1.5.27'
browser_provenance = json.loads((browser_source / 'source.json').read_text())
for name, served in [('sdk.js', 'radar-sdk.js'), ('LICENSE', 'radar-LICENSE')]:
    expected = browser_provenance['files'][name]
    for path in (browser_source / name, root / 'public/vendor' / served):
        if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise SystemExit(f'Browser runtime differs from owning source: {path.name}')
files = {}
for name in subprocess.check_output(['git', 'ls-files', '-z'], cwd=root).decode().split('\0'):
    if name and not name.startswith(('.gitea/', '.github/')):
        files[name] = (root / name).read_bytes()
for folder in ('dist', 'public/vendor'):
    for path in sorted((root / folder).rglob('*')):
        if path.is_file() and path.suffix != '.map' and path.name != 'README.md':
            files[path.relative_to(root).as_posix()] = path.read_bytes()
if 'dist/index.js' not in files or 'public/vendor/purify.mjs' not in files:
    raise SystemExit('Build the Worker and sanitizer before packaging')
# Preserve installed dependency terms with the generated bundle as well as the
# original direct-dependency notices already tracked in LICENSES.
for name in json.loads((root / 'package-lock.json').read_text())['packages']:
    if not name.startswith('node_modules/'):
        continue
    for path in (root / name).glob('*'):
        if path.is_file() and path.name.lower().startswith(('license', 'copying', 'notice')):
            files['LICENSES/npm/' + name.removeprefix('node_modules/') + '/' + path.name] = path.read_bytes()
manifest = {'repository': 'W-World-Labs/w-mail', 'git_hash': source, 'version': version,
            'runtime': 'cloudflare-worker', 'files': {name: hashlib.sha256(raw).hexdigest() for name, raw in sorted(files.items())}}
files['release-manifest.json'] = (json.dumps(manifest, indent=2, sort_keys=True) + '\n').encode()
out = root / 'release'
out.mkdir(exist_ok=True)
if any(out.iterdir()):
    raise SystemExit('release must be empty before packaging')
archive = out / ('w-mail-worker-' + version + '.tar.gz')
with archive.open('wb') as stream, gzip.GzipFile(fileobj=stream, mode='wb', filename='', mtime=0) as compressed, tarfile.open(fileobj=compressed, mode='w') as tar:
    for name, raw in sorted(files.items()):
        item = tarfile.TarInfo('w-mail/' + name)
        item.size = len(raw)
        item.mode = 0o644
        tar.addfile(item, io.BytesIO(raw))
(out / 'release-manifest.json').write_bytes(files['release-manifest.json'])
names = (archive.name, 'release-manifest.json')
(out / 'SHA256SUMS').write_text(''.join(hashlib.sha256((out / name).read_bytes()).hexdigest() + '  ' + name + '\n' for name in names))
print((out / 'SHA256SUMS').read_text(), end='')
