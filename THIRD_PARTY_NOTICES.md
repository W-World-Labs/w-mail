# Third-party notices

The root MIT license covers original W-Mail application source, credited to its
original contributors. It does not relicense libraries, SDKs, service platforms,
mail/attachments or user data. No protected product plugin, model, dataset,
mailbox content, credential or private runtime is distributed here.

- `@w-id/sdk` is the complete owning **Node/server** SDK from
  [W-ID Node](https://github.com/W-World-Labs/w-id-node), fixed at 1.3.86 and its
  reviewed release archive. It is not the Browser or Rust SDK. Preserve
  `LICENSES/w-id-sdk-MIT.txt` and its original esbuild notice. W-Mail passes an
  explicit issuer; the existing public-PKCE empty-secret omission remains because
  this Node SDK's confidential-client exchange includes the secret field.
- `@w/xradar` remains the owning telemetry SDK, with its named span/error APIs;
  HTTP Web is a separate product and cannot replace it. Exact package pins are
  in the lock. Radar is disabled in the public configuration with an independent startup switch and
  per-region/project collector configuration. No production tracking code or
  collector credential is embedded in the source. The exact browser SDK1.5.27
  from owning commit 176eb690 is self-hosted unmodified with its original MIT
  terms and source/hash provenance in vendor/w-radar-browser-1.5.27. Its native
  sanitizer and credentialless transport remain owned by Radar.
- [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)
  1.32.2 is MIT. Its exact package license is preserved in LICENSES.
- [postal-mime](https://github.com/postalsys/postal-mime) 4.2.0 is MIT-0;
  preserve its original Andris Reinman license text in LICENSES.
- [DOMPurify](https://github.com/cure53/DOMPurify) 3.4.17 offers Apache-2.0 or
  MPL-2.0. This distribution uses the Apache-2.0 alternative and preserves the
  full terms and original copyright notice. `scripts/assets.mjs` also copies
  the upstream license texts/notice with the served sanitizer. DOMPurify itself
  is generated into ignored public/vendor during a build, not relicensed as
  W-Mail or included as original application source.

Other npm build/transitive dependencies retain their original terms, pinned
public sources and integrity in package-lock.json. The Worker release includes
the generated deployment bundle and original installed dependency notices under
LICENSES/npm. Node/npm tooling and node_modules are not distributed in that
archive. Build and isolated acceptance do not establish production Cloudflare
activation, real mail delivery or operator credential activation.

Outlook/Gmail describe the existing visual appearances. No Google/Microsoft logo,
font payload or third-party theme implementation is distributed. The original
20px outline paths and both CSS appearances remain in the application source;
brand names do not imply affiliation or provider feature parity.
