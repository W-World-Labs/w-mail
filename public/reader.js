import DOMPurify from './vendor/purify.mjs';

function bytesToBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length <= 0x8000) return btoa(String.fromCharCode(...view));
  const chunks = [];
  for (let i = 0; i < view.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...view.subarray(i, i + 0x8000)));
  }
  return btoa(chunks.join(''));
}

// Mail never enters the application DOM. Even sanitized markup lives in an
// opaque-origin, scriptless sandbox under a second, more restrictive CSP.
export async function renderMail(container, body, attachmentUrl, current = () => true) {
  let remote = false;
  let plain = !body.html;

  const bar = document.createElement('div');
  bar.className = 'reader-options';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'text-button';
  const images = document.createElement('button');
  images.type = 'button';
  images.className = 'text-button';
  const status = document.createElement('span');
  status.className = 'muted';
  const host = document.createElement('div');
  host.className = 'mail-content';
  bar.append(toggle, images, status);
  container.append(bar, host);

  const fragment = body.html
    ? DOMPurify.sanitize(body.html, {
        USE_PROFILES: { html: true },
        RETURN_DOM: true,
        WHOLE_DOCUMENT: true,
        ADD_TAGS: ['style'],
        FORBID_TAGS: [
          'script', 'iframe', 'object', 'embed', 'form', 'input', 'button',
          'textarea', 'select', 'meta', 'link', 'base', 'video', 'audio',
          'source', 'template',
        ],
        FORBID_ATTR: ['srcset', 'ping', 'autofocus', 'formaction', 'action', 'background'],
        ALLOW_DATA_ATTR: false,
      })
    : null;

  const safeText = body.text || fragment?.querySelector('body')?.textContent?.trim() || '此邮件没有正文。';
  const cidImages = new Map();
  let remoteCount = 0;

  if (fragment) {
    for (const a of fragment.querySelectorAll('a')) {
      const href = a.getAttribute('href') || '';
      if (!/^(https?:\/\/|mailto:)/i.test(href)) a.removeAttribute('href');
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      a.removeAttribute('download');
    }

    const cidTargets = [];
    const uniqueCids = new Map();
    for (const img of fragment.querySelectorAll('img')) {
      const source = img.getAttribute('src') || '';
      img.setAttribute('referrerpolicy', 'no-referrer');
      img.removeAttribute('loading');
      if (source.toLowerCase().startsWith('cid:')) {
        const cid = source.slice(4);
        const file = (body.inlineImages || []).find(x => x.cid === cid);
        img.removeAttribute('src');
        if (file) {
          cidTargets.push({ img, cid });
          if (!uniqueCids.has(cid) && uniqueCids.size < 10) uniqueCids.set(cid, file);
        }
      } else if (/^https:\/\//i.test(source)) {
        remoteCount++;
        img.dataset.remote = source;
        img.removeAttribute('src');
        img.setAttribute('alt', img.getAttribute('alt') || '远程图片已阻止');
      } else if (!/^data:image\/(png|jpeg|gif|webp|avif);base64,/i.test(source)) {
        img.removeAttribute('src');
      }
    }

    if (uniqueCids.size > 0 && current()) {
      await Promise.all(
        [...uniqueCids.entries()].map(async ([cid, file]) => {
          try {
            const r = await fetch(attachmentUrl(file.attachmentId), { signal: AbortSignal.timeout(10000) });
            if (!r.ok) throw new Error('cid_fetch_failed');
            const bytes = await r.arrayBuffer();
            if (!current()) return;
            cidImages.set(cid, `data:${file.type};base64,${bytesToBase64(bytes)}`);
          } catch {
            // Handled below via alt fallback.
          }
        }),
      );
      if (!current()) return () => { cidImages.clear(); };
      for (const { img, cid } of cidTargets) {
        const dataUrl = cidImages.get(cid);
        if (dataUrl) img.setAttribute('src', dataUrl);
        else img.setAttribute('alt', img.getAttribute('alt') || '内嵌图片暂时无法加载');
      }
    }
  }

  function paint() {
    host.replaceChildren();
    toggle.textContent = plain ? '显示 HTML' : '显示纯文本';
    toggle.hidden = !body.html;
    const hasRemote = !plain && !!body.html && remoteCount > 0;
    images.hidden = !hasRemote;
    bar.hidden = !body.html;

    if (plain) {
      status.textContent = body.html ? '当前显示纯文本版本' : '';
      const pre = document.createElement('pre');
      pre.className = 'mail-text';
      pre.textContent = safeText;
      host.append(pre);
      return;
    }

    const copy = fragment.cloneNode(true);
    for (const img of copy.querySelectorAll('img[data-remote]')) {
      if (remote) img.setAttribute('src', img.dataset.remote);
      img.removeAttribute('data-remote');
    }

    const iframe = document.createElement('iframe');
    iframe.title = '邮件 HTML 正文';
    iframe.className = 'mail-frame';
    iframe.referrerPolicy = 'no-referrer';
    iframe.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    const csp = `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:${remote ? ' https:' : ''}; connect-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
    let head = copy.querySelector('head');
    if (!head) {
      head = document.createElement('head');
      copy.prepend(head);
    }
    for (const [name, value] of [['Content-Security-Policy', csp], ['referrer', 'no-referrer']]) {
      const meta = document.createElement('meta');
      meta.setAttribute(name === 'Content-Security-Policy' ? 'http-equiv' : 'name', name);
      meta.setAttribute('content', value);
      head.prepend(meta);
    }
    const charset = document.createElement('meta');
    charset.setAttribute('charset', 'utf-8');
    head.prepend(charset);
    const baseStyle = document.createElement('style');
    baseStyle.textContent = "html{color-scheme:light}body{margin:16px;font:14px/1.65 'Segoe UI',-apple-system,BlinkMacSystemFont,'PingFang SC',Arial,sans-serif;color:#242424;overflow-wrap:anywhere}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}a{color:#0f6cbd}";
    head.append(baseStyle);
    iframe.srcdoc = '<!doctype html>' + copy.outerHTML;
    host.append(iframe);

    if (remoteCount > 0) {
      status.textContent = remote
        ? '本封邮件允许远程图片；可能向发件方暴露打开信息'
        : `已阻止 ${remoteCount} 张远程图片`;
      images.textContent = remote ? '阻止远程图片' : `显示远程图片 (${remoteCount})`;
    } else {
      status.textContent = '';
    }
  }

  toggle.onclick = () => { plain = !plain; paint(); };
  images.onclick = () => { remote = !remote; paint(); };
  paint();

  if (body.truncated) {
    const note = document.createElement('p');
    note.className = 'inline-notice';
    note.textContent = '正文较长，HTML 展示已截断。可下载原始邮件查看完整内容。';
    container.append(note);
  }

  return () => {
    cidImages.clear();
    host.replaceChildren();
  };
}
