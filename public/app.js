import { icon } from './icons.js';
import { renderMail } from './reader.js';

const business = new URLSearchParams(location.search).get('view') === 'business';
const $ = id => document.getElementById(id);
const node = (tag, text, cls) => {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
};

let me;
let boxes = [];
let selected;
let tab = 'inbox';
let folder = 'inbox';
let search = '';
let before;
let sendCursor;
let reviewBefore;
let reviewTargetId = '';
let operationKey;
let editingDraft;
let composeSession = 0;
let uncertainSend = null;
let savedFiles = [];
let pendingFiles = [];
let message;
let loadId = 0;
let readId = 0;
let disposeReader = () => {};
let toastTimer;
let preferences = { theme: 'outlook', density: 'comfortable' };
let mailDomain = '';

const names = {
  inbox: '收件箱',
  starred: '星标邮件',
  unread: '未读邮件',
  sent: '已发送',
  archive: '归档',
  trash: '回收站',
  all: '所有邮件',
};

const statusNames = {
  queued: '排队中',
  submitting: '正在提交',
  submitted: '上游已受理',
  unknown: '结果未知 · 请勿重发',
  failed: '发送失败',
  cancelled: '已取消',
  delivered: '收件服务器已接受',
  deferred: '延迟投递',
  bounced: '退信',
  rejected: '拒绝',
  complained: '投诉',
};

const deliveryNames = {
  queued: '等待递送回执',
  delivered: '收件服务器已接受',
  deferred: '暂缓递送',
  bounced: '退信',
  failed: '递送失败',
  rejected: '收件服务器拒绝',
  complained: '投诉',
};

const reviewStateNames = {
  pending: '待管理员审核',
  approved: '审核已批准',
  rejected: '审核已拒绝',
};

const errors = {
  invalid_history_cursor: '分页条件已变化，请重新查询投递历史',
  invalid_history_time: '请选择有效时间范围（结束时间晚于开始时间）',
  invalid_history_limit: '分页条数必须在 1–100 之间',
  business_read_denied: '当前 W-Mail 账户未获业务只读权限，请联系管理员或返回个人邮箱',
  business_read_only: '业务邮箱仅供阅读，不允许发送或修改',
  business_scope_unavailable: '业务邮箱登记清单暂不可用，请稍后重试',
  human_admin_session_required: '发送审核需要当前 W-Mail 管理员的浏览器会话',
  review_not_found: '该审核记录不存在或不属于当前邮箱',
  review_already_decided: '该发送任务已完成审核，无法更改决定',
  review_rejected: '管理员已拒绝该发送任务',
  session_or_grant_inactive: '登录或 BOT 授权已失效，请重新登录或检查授权',
  account_frozen: '账户已冻结，邮件和 BOT 操作已停止。请前往 W 账户恢复访问',
  account_inactive: '账户或 W-Mail 产品访问已停用，请前往 W 账户查看',
  account_integration_unavailable: '账户管理暂时不可用，操作尚未完成，请稍后重试',
  recovery_required: '请先在 W 账户保存恢复码，再继续开通邮箱',
  recent_reauth_required: '请前往 W 账户重新验证身份后继续',
  invalid_mail_domain: '请选择平台提供的邮件域名',
  mailbox_name_taken: '这个邮箱地址已被使用，请换一个名称',
  mailbox_name_reserved: '此名称由系统保留，请换一个名称',
  invalid_mailbox_name: '请使用小写字母开头的 1–32 位字母、数字或连字符',
  mailbox_routing_unavailable: '邮箱地址暂时无法配置，请稍后用相同名称重试',
  login_required: '请先使用 W-ID 登录',
  session_expired: '登录已过期，请重新登录',
  csrf_failed: '页面状态已过期，请刷新后重试',
  scope_denied: '此授权没有执行该操作的权限',
  mailbox_not_found: '邮箱不存在或你没有访问权限',
  daily_recipient_limit: '已达到今日收件人限额',
  mailbox_limit: '已达到邮箱数量上限',
  grant_limit: '已达到有效 BOT 授权数量上限（最多 20 个）',
  invalid_bot_name: '请填写 1–80 字符的 BOT 名称',
  invalid_scopes: '请至少选择一项有效权限',
  invalid_daily_limit: '每日收件人限额超出允许范围',
  invalid_expiry: '授权有效期须在 1–30 天内',
  explicit_any_recipient_consent_required: '向任意收件人发信前须勾选明确确认项',
  recipient_allowlist_required: '指定地址或域名模式须至少填写一条规则',
  invalid_recipient_rule: '收件人规则格式不正确，请使用完整邮箱或 @domain',
  invalid_member: '成员 ID 或权限格式不正确',
  too_many_members: '共享成员数量不能超过 20 人',
  owner_required: '仅邮箱所有者可执行此操作',
  reply_only: '此授权只能回复指定来信的回复地址',
  reply_single_recipient_required: '回复授权仅允许单个收件人',
  automatic_reply_not_allowed: '不能自动回复这封自动消息或列表邮件',
  recipient_denied: '收件人超出授权范围',
  grant_inactive: 'BOT 授权已撤销或过期',
  recipient_required: '请填写收件人',
  too_many_recipients: '单封邮件收件人总数不能超过 50 个',
  invalid_subject: '请填写有效主题',
  body_required: '请填写邮件正文',
  body_limit_256_kib: '正文大小不能超过 256 KiB',
  text_limit_256_kib: '请填写正文，且不超过 256 KiB',
  attachments_limit_3_mib: '附件合计不能超过 3 MiB',
  invalid_attachments: '最多只能添加 10 个附件',
  invalid_filename: '附件文件名不合法',
  invalid_mime_type: '附件类型不合法',
  invalid_email: '邮箱地址格式不正确',
  idempotency_conflict: '本次操作内容已改变。请关闭编辑器后重新打开再提交',
  sending_not_enabled: '发送暂未启用',
  sending_disabled: '发送暂未启用',
  system_sender_restricted: '该邮箱仅限 W-ID 专用安全通道使用，不可通过普通发送接口发信',
  authorization_revoked_or_unavailable: '发送权限已撤销或身份服务不可用，任务已取消',
  pre_submission_check_failed: '发送前检查未通过，任务已取消',
  provider_result_unknown: '发送提供商返回未知状态，请勿自动重发',
  interrupted_submission: '提交过程中断，结果未知，请核对后再决定',
  delivery_expired: '安全投递已超过有效期并取消',
  mailbox_storage_limit: '邮箱存储空间已达上限（500 MiB）',
  identity_unavailable: '身份服务暂时不可用，请稍后重试',
  service_unavailable: '服务暂时不可用，请稍后重试',
};

const historyDate = n => new Date(n).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short',
});

const fullDate = n => new Date(n).toLocaleString('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});

function smartDate(n) {
  const d = new Date(n);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (d.getFullYear() === yesterday.getFullYear() && d.getMonth() === yesterday.getMonth() && d.getDate() === yesterday.getDate()) {
    return '昨天 ' + d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  }
  if (d.getFullYear() === now.getFullYear()) {
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function avatarTone(seed) {
  let h = 0;
  const text = String(seed || 'W');
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return `tone-${Math.abs(h) % 6}`;
}

function avatarText(name) {
  const clean = String(name || 'W').replace(/[^\p{L}\p{N}]/gu, '');
  return (clean || 'W').slice(0, 2).toUpperCase();
}

function statusTone(state) {
  if (state === 'delivered' || state === 'approved') return 'badge-ok';
  if (state === 'submitted' || state === 'queued' || state === 'submitting') return 'badge-info';
  if (state === 'deferred' || state === 'unknown' || state === 'pending') return 'badge-warn';
  return 'badge-err';
}

function badge(text, tone) {
  return node('span', text, `status-badge ${tone}`);
}

async function copyText(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    if (successMsg) notice(successMsg);
    return true;
  } catch {
    notice('无法访问剪贴板，请手动复制');
    return false;
  }
}

function notice(value) {
  const text = errors[value] || value || '';
  $('notice').textContent = text;
  $('notice').hidden = !text;
  clearTimeout(toastTimer);
  if (text) toastTimer = setTimeout(() => { $('notice').hidden = true; }, 8000);
  const dialog = document.querySelector('dialog[open]');
  if (dialog) {
    let error = dialog.querySelector('.dialog-error');
    if (!error) {
      error = node('p', undefined, 'dialog-error');
      error.setAttribute('role', 'status');
      dialog.append(error);
    }
    error.textContent = text;
  }
}

function decorate(root = document) {
  root.querySelectorAll('[data-icon]').forEach(el => {
    el.prepend(icon(el.dataset.icon));
    delete el.dataset.icon;
  });
}

function action(text, svg, fn, filled = false) {
  const button = node('button', text);
  button.type = 'button';
  button.prepend(icon(svg, filled));
  button.onclick = () => Promise.resolve().then(fn).catch(e => notice(e.message));
  return button;
}

function can(scope) {
  if (business) return !!selected && selected.ownerKind === 'project' && scope === 'messages:read';
  return !!selected && (selected.ownerId === me?.actor.userId || selected.members[me?.actor.userId]?.includes(scope));
}

function resourceUrl(path) {
  return business && path.startsWith('/api/v1/mailboxes')
    ? path + (path.includes('?') ? '&' : '?') + 'view=business'
    : path;
}

async function api(path, options = {}) {
  const headers = { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers };
  if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = me?.csrf || '';
  const r = await fetch(resourceUrl(path), { ...options, headers, signal: AbortSignal.timeout(30000) });
  const d = r.status === 204 ? {} : await r.json().catch(() => ({}));
  if (!r.ok) {
    if (business && (r.status === 401 || r.status === 403) && !path.startsWith('/api/v1/admin/')) {
      loadId++;
      clearDetail();
      $('message-list').replaceChildren(node('p', errors[d.error] || '业务读取权限已失效', 'empty'));
    }
    if (r.status === 401) {
      $('workspace').hidden = true;
      $('signed-out').hidden = false;
    }
    const err = new Error(d.error || `请求失败 (${r.status})`);
    err.status = r.status;
    throw err;
  }
  return d;
}

function deliverySummary(job) {
  const counts = {};
  for (const state of Object.values(job.recipients || {})) {
    counts[state.status] = (counts[state.status] || 0) + 1;
  }
  return Object.entries(counts)
    .map(([state, count]) => `${deliveryNames[state] || state} ×${count}`)
    .join(' · ') || '尚无回执';
}

function historyQuery() {
  const q = new URLSearchParams({ limit: '100' });
  const f = $('send-history-filter').elements;
  for (const name of ['status', 'deliveryStatus']) {
    if (f[name].value) q.set(name, f[name].value);
  }
  const fromMs = f.createdFrom.value ? new Date(f.createdFrom.value).getTime() : null;
  const toMs = f.createdTo.value ? new Date(f.createdTo.value).getTime() : null;
  if (fromMs !== null && !Number.isFinite(fromMs)) throw new Error('invalid_history_time');
  if (toMs !== null && !Number.isFinite(toMs)) throw new Error('invalid_history_time');
  if (fromMs !== null && toMs !== null && fromMs >= toMs) throw new Error('invalid_history_time');
  if (fromMs !== null) q.set('createdFrom', String(fromMs));
  if (toMs !== null) q.set('createdTo', String(toMs));
  return q;
}

function on(id, fn) {
  $(id).addEventListener('click', () => Promise.resolve().then(fn).catch(e => notice(e.message)));
}

function submit(id, fn) {
  $(id).addEventListener('submit', event => {
    event.preventDefault();
    const b = event.submitter;
    if (b) b.disabled = true;
    Promise.resolve()
      .then(() => fn(new FormData(event.target)))
      .catch(e => notice(e.message))
      .finally(() => { if (b && b.dataset.frozen !== 'true') b.disabled = false; });
  });
}

function updateSearchUi() {
  const active = search.trim().length > 0;
  $('clear-search').hidden = !$('search-query').value;
  $('search-banner').hidden = !active || tab !== 'inbox';
  if (active) $('search-banner-text').textContent = `搜索：“${search}”`;
}

function clearDetail() {
  readId++;
  disposeReader();
  disposeReader = () => {};
  message = undefined;
  document.body.classList.remove('reading');
  $('archive-message').disabled = true;
  $('trash-message').disabled = true;
  const empty = node('div', undefined, 'reading-empty');
  const mark = node('span');
  mark.append(icon('mail'));
  empty.append(mark, node('h2', '选择邮件进行阅读'), node('p', '你的邮件和会话会显示在这里'));
  $('detail').replaceChildren(empty);
}

function updateSelectedMailboxUi() {
  $('mailbox-address').textContent = selected?.address || (business ? '业务邮箱 · 只读' : '创建你的第一个邮箱');
  $('mailbox-address').title = selected?.address || '';
  $('copy-address').hidden = !selected?.address;
  $('account-avatar').textContent = avatarText(selected?.label || me?.profile?.name || 'W');
  $('compose').disabled = !can('messages:send');
  $('members').disabled = selected?.ownerId !== me?.actor.userId;
}

async function refresh() {
  $('sync-status').textContent = '正在同步…';
  $('refresh').classList.add('spinning');
  try {
    const old = selected?.id;
    if (business) {
      const found = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const data = await api('/api/v1/mailboxes' + (cursor ? '?before=' + cursor : ''));
        found.push(...data.mailboxes);
        if (data.nextBefore === null) { cursor = undefined; break; }
        if (!Number.isSafeInteger(data.nextBefore) || data.nextBefore <= 0 || (cursor && data.nextBefore >= cursor)) {
          throw new Error('业务邮箱目录分页无效');
        }
        cursor = data.nextBefore;
      }
      if (cursor) throw new Error('业务邮箱目录超过读取上限');
      boxes = found;
    } else {
      boxes = (await api('/api/v1/mailboxes')).mailboxes;
    }

    selected = boxes.find(b => b.id === old) || boxes[0];
    const list = $('mailbox-list');
    list.replaceChildren();
    if (boxes.length) {
      const select = node('select');
      select.setAttribute('aria-label', '切换邮箱');
      for (const box of boxes) {
        const option = node('option', box.address);
        option.title = box.address;
        option.value = box.id;
        option.selected = box.id === selected.id;
        select.append(option);
      }
      select.onchange = () => {
        selected = boxes.find(b => b.id === select.value);
        folder = 'inbox';
        tab = 'inbox';
        before = undefined;
        sendCursor = undefined;
        reviewBefore = undefined;
        clearDetail();
        updateSelectedMailboxUi();
        load().catch(e => notice(e.message));
      };
      list.append(select);
    } else {
      list.append(node('p', business ? '暂无已登记项目业务邮箱' : '尚未创建邮箱', 'muted small'));
    }

    if (old !== selected?.id) clearDetail();
    updateSelectedMailboxUi();
    await load();
    $('sync-status').textContent = `已同步 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  } catch (e) {
    $('sync-status').textContent = '同步失败';
    throw e;
  } finally {
    $('refresh').classList.remove('spinning');
  }
}

async function toggleRowStar(item, row, starBtn) {
  const next = !item.starred;
  await api(`/api/v1/mailboxes/${selected.id}/messages/${item.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ starred: next }),
  });
  item.starred = next;
  starBtn.classList.toggle('is-starred', next);
  starBtn.setAttribute('aria-pressed', String(next));
  starBtn.setAttribute('aria-label', next ? '取消星标' : '加星标');
  starBtn.replaceChildren(icon('star', next));
  if (message?.id === item.id) {
    message.starred = next;
    const readerStar = $('detail').querySelector('[data-action="star"]');
    if (readerStar) {
      readerStar.replaceChildren(icon('star', next), document.createTextNode(next ? '取消星标' : '星标'));
    }
  }
  if (folder === 'starred' && !next) {
    row.remove();
    if (message?.id === item.id) clearDetail();
  }
}

async function load(append = false) {
  const ticket = ++loadId;
  if (!append) {
    before = undefined;
    sendCursor = undefined;
    reviewBefore = undefined;
  }
  $('send-history-filter').hidden = tab !== 'sends';
  $('review-target-form').hidden = tab !== 'reviews';
  updateSearchUi();

  document.querySelectorAll('[data-folder]').forEach(b => {
    const active = tab === 'inbox' && b.dataset.folder === folder;
    b.classList.toggle('active', active);
    b.setAttribute('aria-current', active ? 'page' : 'false');
  });
  $('tab-drafts').classList.toggle('active', tab === 'drafts');
  $('tab-sends').setAttribute('aria-pressed', String(tab === 'sends'));
  $('tab-reviews').setAttribute('aria-pressed', String(tab === 'reviews'));
  $('tab-inbox').hidden = tab === 'inbox';
  $('mailbox-label').textContent = tab === 'inbox'
    ? names[folder]
    : tab === 'drafts'
      ? '草稿'
      : tab === 'reviews'
        ? '发送审核'
        : '投递状态';

  const reviewBoxId = tab === 'reviews' ? (reviewTargetId || selected?.id || '') : '';
  if (!selected && !reviewBoxId) {
    $('message-list').replaceChildren(node('p', business ? '暂无已登记项目业务邮箱，可输入邮箱 ID 审核或联系运营登记项目。' : '点击左下角“创建邮箱”开始使用。', 'empty'));
    $('load-more').hidden = true;
    $('message-count').textContent = '';
    return;
  }

  const box = tab === 'reviews' ? reviewBoxId : selected.id;
  let url;
  if (tab === 'reviews') {
    url = `/api/v1/admin/mailboxes/${box}/send-reviews` + (reviewBefore ? '?before=' + reviewBefore : '');
  } else {
    const path = `/api/v1/mailboxes/${box}/${tab === 'inbox' ? 'messages' : tab}`;
    if (tab === 'inbox') {
      const q = new URLSearchParams({ folder, q: search });
      if (before) q.set('before', before);
      url = path + '?' + q;
    } else if (tab === 'sends') {
      const sq = historyQuery();
      if (sendCursor) sq.set('cursor', sendCursor);
      url = path + '?' + sq;
    } else {
      url = path;
    }
  }

  const data = await api(url);
  if (ticket !== loadId || (tab !== 'reviews' && box !== selected?.id)) return;

  const rows = data.messages || data.sends || data.drafts || data.reviews || [];
  const list = $('message-list');
  if (!append) list.replaceChildren();
  if (!rows.length && !append) {
    const emptyText = tab === 'reviews'
      ? '当前邮箱没有待审核的发送任务。'
      : search && tab === 'inbox'
        ? '没有找到匹配邮件，试试其他关键词。'
        : tab === 'inbox'
          ? '这里暂无邮件。收到新邮件后会显示在此处。'
          : '这里暂无记录。';
    list.append(node('p', emptyText, 'empty'));
  }

  for (const item of rows) {
    if (tab === 'reviews') {
      const button = node('button', undefined, 'message-row send-row');
      button.type = 'button';
      button.dataset.id = item.id;
      const avatar = node('span', '审', `sender-avatar ${avatarTone(item.platformId)}`);
      const body = node('span', undefined, 'row-content');
      const top = node('span', undefined, 'row-top');
      top.append(
        node('span', `${item.platformId} (${item.ownerKind === 'project' ? '项目' : '个人'})`, 'row-from'),
        node('span', smartDate(item.createdAt), 'row-date'),
      );
      top.lastChild.title = historyDate(item.createdAt);
      const subject = node('strong', `待审核任务 ${item.id.slice(0, 8)} · ${item.recipientCount} 位收件人`, 'row-subject');
      const preview = node('span', undefined, 'row-preview');
      preview.append(badge(reviewStateNames[item.review?.state] || '待审核', statusTone(item.review?.state || 'pending')), document.createTextNode(' 频控触发 · 点击审批或拒绝'));
      body.append(top, subject, preview);
      button.append(avatar, body);
      button.onclick = () => {
        list.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
        button.classList.add('selected');
        showReview(item, box);
      };
      list.append(button);
      continue;
    }

    const content = item.content || item;
    const rowWrap = node('div', undefined, 'message-row-wrap');
    const button = node('button', undefined, 'message-row');
    button.type = 'button';
    const from = item.actor?.kind === 'system'
      ? 'W-ID 安全投递'
      : item.displayName || item.from || (content.to || []).join(', ') || (tab === 'sends' ? '任务 ' + item.id.slice(0, 8) : '未填写收件人');
    button.dataset.id = item.id;
    button.classList.toggle('send-row', tab === 'sends');
    button.setAttribute('aria-label', `${from}，${content.subject || '无主题'}${item.read === false ? '，未读' : ''}`);

    const avatar = node('span', avatarText(item.displayName || item.from || from), `sender-avatar ${avatarTone(item.from || from)}`);
    const body = node('span', undefined, 'row-content');
    const top = node('span', undefined, 'row-top');
    const timeVal = item.receivedAt || item.createdAt || Date.now();
    const dateEl = node('span', tab === 'sends' ? historyDate(item.createdAt) : smartDate(timeVal), 'row-date');
    dateEl.title = fullDate(timeVal);
    top.append(node('span', from, 'row-from'));
    if (tab === 'inbox' && item.attachments?.length) {
      const clip = node('span', undefined, 'row-clip');
      clip.title = `${item.attachments.length} 个附件`;
      clip.append(icon('attachment'));
      top.append(clip);
    }
    top.append(dateEl);

    const subject = node('strong', content.subject || item.context?.eventType || '无主题', 'row-subject');
    let preview;
    if (tab === 'sends') {
      preview = node('span', undefined, 'row-preview send-badges');
      preview.append(badge(statusNames[item.status] || item.status, statusTone(item.status)));
      if (item.review?.state) {
        preview.append(badge(reviewStateNames[item.review.state] || item.review.state, statusTone(item.review.state)));
      }
      preview.append(node('span', deliverySummary(item), 'muted'));
    } else {
      preview = node('span', item.preview || content.text || '', 'row-preview');
    }

    body.append(top, subject, preview);
    button.append(avatar, body);
    button.classList.toggle('unread', item.read === false);
    button.classList.toggle('selected', message?.id === item.id);
    button.onclick = () => {
      list.querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
      button.classList.add('selected');
      show(item).catch(e => notice(e.message));
    };

    if (tab === 'inbox' && !business && can('messages:write')) {
      const starBtn = node('button', undefined, 'row-star' + (item.starred ? ' is-starred' : ''));
      starBtn.type = 'button';
      starBtn.setAttribute('aria-label', item.starred ? '取消星标' : '加星标');
      starBtn.setAttribute('aria-pressed', String(!!item.starred));
      starBtn.append(icon('star', !!item.starred));
      starBtn.onclick = e => {
        e.stopPropagation();
        toggleRowStar(item, rowWrap, starBtn).catch(err => notice(err.message));
      };
      rowWrap.append(button, starBtn);
      list.append(rowWrap);
    } else {
      list.append(button);
    }
  }

  if (tab === 'reviews') {
    reviewBefore = data.nextBefore;
    $('load-more').hidden = !reviewBefore;
  } else {
    before = data.nextBefore;
    sendCursor = data.nextCursor;
    $('load-more').hidden = tab === 'sends' ? !sendCursor : !before || tab !== 'inbox';
  }
  const hasMore = tab === 'sends' ? sendCursor : tab === 'reviews' ? reviewBefore : before;
  const unit = tab === 'sends' || tab === 'reviews' ? '条' : '封';
  $('message-count').textContent = `${list.querySelectorAll('.message-row').length}${hasMore ? '+' : ''} ${unit}`;
}

function showReview(item, boxId) {
  readId++;
  disposeReader();
  disposeReader = () => {};
  message = undefined;
  document.body.classList.add('reading');
  document.body.classList.remove('folders-open');
  const detail = $('detail');
  const back = action('返回审核列表', 'back', () => document.body.classList.remove('reading'));
  back.className = 'back-to-list';

  const header = node('div', undefined, 'reading-header');
  header.append(node('h2', `发送频控审核 · ${item.id.slice(0, 8)}`));
  const badges = node('div', undefined, 'detail-badges');
  badges.append(
    badge(reviewStateNames[item.review?.state] || '待审核', statusTone(item.review?.state || 'pending')),
    badge(statusNames[item.status] || item.status, statusTone(item.status)),
  );
  header.append(badges);

  const meta = node('div', undefined, 'meta-grid');
  for (const [label, value] of [
    ['平台 ID', item.platformId],
    ['所有者类型', item.ownerKind === 'project' ? '项目邮箱' : '个人邮箱'],
    ['收件人数', `${item.recipientCount} 人`],
    ['任务 ID', item.id],
    ['触发原因', item.review?.reason === 'platform_frequency' ? '超过平台频率阈值' : item.review?.reason],
    ['创建时间', historyDate(item.createdAt)],
    ['请求审核时间', item.review?.requestedAt ? historyDate(item.review.requestedAt) : undefined],
  ]) {
    if (value) {
      const pair = node('div', undefined, 'meta-item');
      pair.append(node('span', label, 'muted small'), node('code', value));
      meta.append(pair);
    }
  }

  const noticeBox = node('p', '审核视图仅展示无内容元数据（不含主题、正文、收件人地址或附件）。批准后将由邮箱队列按平台节奏复核发送权限并提交；拒绝将永久取消任务并保留记录。', 'inline-notice');

  const controls = node('div', undefined, 'review-actions');
  const decide = async decision => {
    approveBtn.disabled = true;
    rejectBtn.disabled = true;
    try {
      const updated = await api(`/api/v1/admin/mailboxes/${boxId}/send-reviews/${item.id}`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      notice(decision === 'approve' ? '已批准发送，队列将按平台节奏复核并提交。' : '已拒绝并取消该发送任务。');
      showReview(updated, boxId);
      await load();
    } catch (e) {
      approveBtn.disabled = false;
      rejectBtn.disabled = false;
      throw e;
    }
  };
  const approveBtn = action('批准发送', 'check', () => decide('approve'));
  approveBtn.className = 'primary';
  const rejectBtn = action('拒绝并取消', 'close', () => decide('reject'));
  const pending = item.review?.state === 'pending' && item.status === 'queued';
  approveBtn.disabled = !pending;
  rejectBtn.disabled = !pending;
  controls.append(approveBtn, rejectBtn);

  detail.replaceChildren(back, header, noticeBox, meta, controls);
}

async function changeMessage(patch) {
  if (!message) return;
  const current = message;
  const updated = await api(`/api/v1/mailboxes/${current.mailboxId}/messages/${current.id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });

  if (Object.keys(patch).length === 1 && 'starred' in patch) {
    if (message?.id === current.id) message.starred = updated.starred;
    const row = document.querySelector(`.message-row[data-id="${CSS.escape(current.id)}"]`);
    const starBtn = row?.parentElement?.querySelector('.row-star');
    if (starBtn) {
      starBtn.classList.toggle('is-starred', updated.starred);
      starBtn.setAttribute('aria-pressed', String(updated.starred));
      starBtn.replaceChildren(icon('star', updated.starred));
    }
    if (message?.id === current.id) {
      const readerStar = $('detail').querySelector('[data-action="star"]');
      if (readerStar) {
        readerStar.replaceChildren(icon('star', updated.starred), document.createTextNode(updated.starred ? '取消星标' : '星标'));
      }
    }
    if (folder === 'starred' && !updated.starred) {
      if (message?.id === current.id) clearDetail();
      await load();
    }
    notice(updated.starred ? '已加星标' : '已取消星标');
    return;
  }

  if (message?.id === current.id) clearDetail();
  await load();
  notice('邮件已更新');
}

function metadataRow(label, value, copyable = false) {
  const row = node('div', undefined, 'meta-item');
  row.append(node('span', label, 'muted small'));
  const valWrap = node('div', undefined, 'meta-value');
  valWrap.append(node('code', value));
  if (copyable) {
    const btn = node('button', undefined, 'mini-icon-button');
    btn.type = 'button';
    btn.setAttribute('aria-label', `复制${label}`);
    btn.title = `复制${label}`;
    btn.append(icon('copy'));
    btn.onclick = () => copyText(value, `${label}已复制`);
    valWrap.append(btn);
  }
  row.append(valWrap);
  return row;
}

async function show(item) {
  const ticket = ++readId;
  const box = selected.id;
  const kind = tab;
  disposeReader();
  disposeReader = () => {};
  message = undefined;
  document.body.classList.add('reading');
  document.body.classList.remove('folders-open');
  const detail = $('detail');
  detail.replaceChildren(node('p', '正在加载邮件…', 'empty'));
  const current = () => ticket === readId && selected?.id === box;
  const prefix = `/api/v1/mailboxes/${box}`;

  const back = action('返回邮件列表', 'back', () => document.body.classList.remove('reading'));
  back.className = 'back-to-list';

  if (kind === 'inbox') {
    // Fetch message metadata and HTML/plaintext body in parallel for fast opening.
    const msgPromise = api(`${prefix}/messages/${item.id}`);
    const bodyPromise = api(`${prefix}/messages/${item.id}/body`).then(
      value => ({ ok: true, value }),
      error => ({ ok: false, error }),
    );
    const msg = await msgPromise;
    if (!current()) return;
    message = { ...msg, mailboxId: box };

    // Start thread fetch immediately while rendering body & inline images.
    const threadPromise = api(`${prefix}/threads/${msg.threadId}`).catch(() => ({ messages: [] }));

    detail.replaceChildren(back);
    $('archive-message').disabled = !can('messages:write');
    $('trash-message').disabled = !can('messages:write');
    if (!msg.read && can('messages:write')) {
      api(`${prefix}/messages/${msg.id}`, { method: 'PATCH', body: JSON.stringify({ read: true }) })
        .then(() => {
          document.querySelector(`.message-row[data-id="${CSS.escape(msg.id)}"]`)?.classList.remove('unread');
          if (message?.id === msg.id) message.read = true;
        })
        .catch(() => {});
    }

    const header = node('div', undefined, 'reading-header');
    header.append(node('h2', msg.subject));
    const line = node('div', undefined, 'sender-line');
    const avatar = node('span', avatarText(msg.displayName || msg.from), `sender-avatar ${avatarTone(msg.from)}`);
    const meta = node('div', undefined, 'sender-meta');
    meta.append(
      node('strong', msg.displayName ? `${msg.displayName} <${msg.from}>` : msg.from),
      node('p', '收件人：' + msg.to.join(', ')),
    );
    if (msg.replyTo?.length && (msg.replyTo.length > 1 || msg.replyTo[0] !== msg.from)) {
      meta.append(node('p', '回复至：' + msg.replyTo.join(', ')));
    }
    if (msg.envelopeFrom && msg.envelopeFrom.toLowerCase() !== msg.from.toLowerCase()) {
      meta.append(node('p', `信封发件人 (SMTP)：${msg.envelopeFrom}`, 'muted'));
    }
    const timeEl = node('time', fullDate(msg.receivedAt));
    timeEl.title = historyDate(msg.receivedAt);
    line.append(avatar, meta, timeEl);
    header.append(line);
    detail.append(header);

    const bar = node('div', undefined, 'reading-toolbar');
    const replyTargets = msg.replyTo?.length ? msg.replyTo : [msg.from];
    const reply = action('回复', 'reply', () => compose({
      to: replyTargets,
      subject: msg.subject.startsWith('Re:') ? msg.subject : 'Re: ' + msg.subject,
      text: '',
      inReplyTo: msg.messageId,
    }));
    reply.title = '回复 (R)';
    reply.disabled = !can('messages:send') || !replyTargets.length;

    const seenPeers = new Set([selected.address.toLowerCase()]);
    const allPeers = [];
    for (const addr of [...replyTargets, ...msg.to]) {
      const lower = addr.toLowerCase();
      if (!seenPeers.has(lower)) { seenPeers.add(lower); allPeers.push(addr); }
    }
    const replyLower = new Set(replyTargets.map(a => a.toLowerCase()));
    const forward = action('转发', 'forward', () => compose({
      to: [],
      subject: msg.subject.startsWith('Fwd:') ? msg.subject : 'Fwd: ' + msg.subject,
      text: `\n\n---------- 转发邮件 ----------\n发件人：${msg.from}\n时间：${fullDate(msg.receivedAt)}\n主题：${msg.subject}\n\n${msg.text}`,
    }));
    forward.disabled = !can('messages:send');
    bar.append(reply);
    if (allPeers.length > 1) {
      const replyAll = action('全部回复', 'replyAll', () => compose({
        to: replyTargets,
        cc: allPeers.filter(a => !replyLower.has(a.toLowerCase())),
        subject: msg.subject.startsWith('Re:') ? msg.subject : 'Re: ' + msg.subject,
        text: '',
        inReplyTo: msg.messageId,
      }));
      replyAll.disabled = !can('messages:send');
      bar.append(replyAll);
    }
    bar.append(forward);

    const starAction = action(msg.starred ? '取消星标' : '星标', 'star', () => changeMessage({ starred: !message.starred }), !!msg.starred);
    starAction.dataset.action = 'star';
    starAction.title = '星标 (S)';
    starAction.disabled = !can('messages:write');
    bar.append(starAction);

    const otherActions = [
      ['标为未读', 'unread', { read: false }, '标为未读 (U)'],
      [msg.folder === 'archive' ? '移回收件箱' : '归档', 'archive', { folder: msg.folder === 'archive' ? 'inbox' : 'archive' }, '归档 (E)'],
      [msg.folder === 'trash' ? '恢复到收件箱' : '移入回收站', 'trash', { folder: msg.folder === 'trash' ? 'inbox' : 'trash' }, '移入回收站 (#)'],
    ];
    for (const [label, svg, patch, tip] of otherActions) {
      const b = action(label, svg, () => changeMessage(patch));
      b.title = tip;
      b.disabled = !can('messages:write');
      bar.append(b);
    }
    if (!business) detail.append(bar);

    const attachments = node('div', undefined, 'attachment-list');
    for (const file of msg.attachments) {
      const a = node('a', undefined, 'attachment-chip');
      a.append(icon('attachment'), node('span', file.name), node('small', formatSize(file.size)));
      a.href = resourceUrl(`${prefix}/messages/${msg.id}/attachments/${file.id}`);
      attachments.append(a);
    }
    if (msg.rawKey) {
      const a = node('a', '下载原始邮件 (.eml)', 'attachment-chip');
      a.prepend(icon('mail'));
      a.href = resourceUrl(`${prefix}/messages/${msg.id}/raw`);
      attachments.append(a);
    }
    if (attachments.childNodes.length) detail.append(attachments);

    const bodyHost = node('div');
    detail.append(bodyHost);
    const bodyResult = await bodyPromise;
    if (!current()) return;
    if (bodyResult.ok) {
      const cleanup = await renderMail(bodyHost, bodyResult.value, id => resourceUrl(`${prefix}/messages/${msg.id}/attachments/${id}`), current);
      if (!current()) { cleanup(); return; }
      disposeReader = cleanup;
    } else {
      if (business) throw bodyResult.error;
      bodyHost.append(
        node('p', 'HTML 正文暂时无法加载，显示已保存的纯文本。', 'inline-notice'),
        node('pre', msg.text, 'mail-text'),
      );
    }

    const thread = await threadPromise;
    if (!current()) return;
    if (thread.messages?.length > 1) {
      detail.append(node('h3', `同一会话 · ${thread.messages.length} 封`));
      for (const prev of thread.messages.filter(x => x.id !== msg.id)) {
        const section = node('details', undefined, 'thread-item');
        const summary = node('summary', `${prev.displayName || prev.from} · ${fullDate(prev.receivedAt)} · ${prev.subject}`);
        const openBtn = action('在阅读窗打开', 'mail', () => {
          $('message-list').querySelectorAll('.selected').forEach(x => x.classList.remove('selected'));
          document.querySelector(`.message-row[data-id="${CSS.escape(prev.id)}"]`)?.classList.add('selected');
          return show(prev);
        });
        openBtn.className = 'text-button thread-open';
        section.append(summary, node('pre', prev.text, 'mail-text'), openBtn);
        detail.append(section);
      }
    }
  } else if (kind === 'sends') {
    const job = await api(`${prefix}/sends/${item.id}`);
    if (!current()) return;
    const header = node('div', undefined, 'reading-header');
    header.append(node('h2', job.content?.subject || (job.actor?.kind === 'system' ? '安全投递 · ' + job.context.eventType : '投递任务 ' + job.id.slice(0, 8))));
    const badges = node('div', undefined, 'detail-badges');
    badges.append(badge('发送：' + (statusNames[job.status] || job.status), statusTone(job.status)));
    if (job.review?.state) {
      badges.append(badge(reviewStateNames[job.review.state] || job.review.state, statusTone(job.review.state)));
    }
    header.append(badges);
    detail.replaceChildren(back, header);

    detail.append(node('p', `${job.actor?.kind === 'system' ? '建档' : '入队'}：${historyDate(job.createdAt)} · 最近状态：${historyDate(job.updatedAt)}`, 'muted small'));
    if (job.actor?.kind === 'system') detail.append(node('p', '安全邮件正文不保存在 W-Mail，仅永久保留投递元数据。', 'inline-notice'));
    if (job.status === 'unknown') detail.append(node('p', '结果未知，历史查看不会重新发送。请先核对原操作与提供商记录。', 'inline-notice'));
    if (job.review?.state === 'pending') {
      detail.append(node('p', '此任务因超过平台发送频率阈值暂停，等待管理员审核后按平台节奏提交。', 'inline-notice'));
      if (job.status === 'queued') {
        const reviewBar = node('div', undefined, 'review-actions');
        const decideFromSend = async decision => {
          approveBtn.disabled = true;
          rejectBtn.disabled = true;
          try {
            await api(`/api/v1/admin/mailboxes/${box}/send-reviews/${job.id}`, {
              method: 'POST',
              body: JSON.stringify({ decision }),
            });
            notice(decision === 'approve' ? '已批准发送，队列将按平台节奏复核并提交。' : '已拒绝并取消该发送任务。');
            await show(item);
            await load();
          } catch (e) {
            approveBtn.disabled = false;
            rejectBtn.disabled = false;
            throw e;
          }
        };
        const approveBtn = action('管理员批准发送', 'check', () => decideFromSend('approve'));
        approveBtn.className = 'primary';
        const rejectBtn = action('管理员拒绝并取消', 'close', () => decideFromSend('reject'));
        reviewBar.append(approveBtn, rejectBtn);
        detail.append(reviewBar);
      }
    }
    if (job.error) detail.append(node('p', errors[job.error] || job.error, 'inline-notice'));

    const meta = node('div', undefined, 'meta-grid');
    for (const [label, value, copyable] of [
      ['项目', job.actor?.projectId, false],
      ['任务 ID', job.id, true],
      ['原操作 ID', job.operationId, true],
      ['事件类型', job.context?.eventType, false],
      ['事件 ID', job.context?.eventId, true],
      ['尝试 ID', job.context?.attemptId, true],
      ['提供商 ID', job.providerId, true],
      ['审核时间', job.review?.decidedAt ? historyDate(job.review.decidedAt) : undefined, false],
    ]) {
      if (value) meta.append(metadataRow(label, value, copyable));
    }
    if (meta.childNodes.length) detail.append(meta);

    detail.append(node('h3', '收件服务器递送状态'), node('p', '上游受理仅说明发送提供商接受任务。以下回执单独表示递送结果。', 'muted small'));
    const recList = node('div', undefined, 'recipient-status-list');
    for (const [recipient, state] of Object.entries(job.recipients || {})) {
      const row = node('div', undefined, 'recipient-status-row');
      row.append(
        node('span', job.actor?.kind === 'system' ? '收件人（已隐藏）' : recipient, 'recipient-addr'),
        badge(deliveryNames[state.status] || state.status, statusTone(state.status)),
        node('span', historyDate(state.at), 'muted small'),
      );
      recList.append(row);
    }
    detail.append(recList);
    if (job.content) detail.append(node('h3', '正文'), node('pre', job.content.text, 'mail-text'));
  } else {
    if (!current()) return;
    const header = node('div', undefined, 'reading-header');
    header.append(
      node('h2', item.content.subject || '无主题'),
      node('p', '收件人：' + ((item.content.to || []).join(', ') || '尚未填写'), 'muted small'),
    );
    const bar = node('div', undefined, 'reading-toolbar');
    bar.append(
      action('编辑草稿', 'compose', () => compose(item.content, item.id)),
      action('删除草稿', 'trash', async () => {
        await api(`${prefix}/drafts/${item.id}`, { method: 'DELETE' });
        clearDetail();
        await load();
        notice('草稿已删除');
      }),
    );
    detail.replaceChildren(back, header, bar, node('pre', item.content.text || '（空正文）', 'mail-text'));
  }
}

function navigate(nextFolder, nextTab = 'inbox') {
  folder = nextFolder;
  tab = nextTab;
  before = undefined;
  sendCursor = undefined;
  reviewBefore = undefined;
  clearDetail();
  document.body.classList.remove('folders-open');
  return load();
}

function renderComposeFiles() {
  const list = $('compose-file-list');
  list.replaceChildren();
  let totalSize = 0;

  savedFiles.forEach((f, idx) => {
    totalSize += f.size || 0;
    const chip = node('span', undefined, 'attachment-chip');
    chip.append(icon('attachment'), node('span', f.filename));
    if (f.size) chip.append(node('small', formatSize(f.size)));
    const rm = node('button', '×', 'chip-remove');
    rm.type = 'button';
    rm.setAttribute('aria-label', `移除 ${f.filename}`);
    rm.onclick = () => { savedFiles.splice(idx, 1); renderComposeFiles(); };
    chip.append(rm);
    list.append(chip);
  });

  pendingFiles.forEach((f, idx) => {
    totalSize += f.size;
    const chip = node('span', undefined, 'attachment-chip');
    chip.append(icon('attachment'), node('span', f.name), node('small', formatSize(f.size)));
    const rm = node('button', '×', 'chip-remove');
    rm.type = 'button';
    rm.setAttribute('aria-label', `移除 ${f.name}`);
    rm.onclick = () => { pendingFiles.splice(idx, 1); renderComposeFiles(); };
    chip.append(rm);
    list.append(chip);
  });

  const count = savedFiles.length + pendingFiles.length;
  $('compose-hint').textContent = count > 0
    ? `发送纯文本邮件 · 已选 ${count}/10 个附件（${formatSize(totalSize)} / 3 MiB）`
    : '发送纯文本邮件 · 附件合计不超过 3 MiB · 支持拖拽文件到此处';
}

function addComposeFiles(fileList) {
  const incoming = [...fileList];
  if (!incoming.length) return;
  if (savedFiles.length + pendingFiles.length + incoming.length > 10) {
    notice('最多只能添加 10 个附件');
    return;
  }
  const existingSize = savedFiles.reduce((n, f) => n + (f.size || 0), 0) + pendingFiles.reduce((n, f) => n + f.size, 0);
  const nextSize = existingSize + incoming.reduce((n, f) => n + f.size, 0);
  if (nextSize > 3 * 1024 * 1024) {
    notice('附件合计不能超过 3 MiB');
    return;
  }
  pendingFiles.push(...incoming);
  renderComposeFiles();
}

function compose(content = {}, draftId) {
  composeSession++;
  uncertainSend = null;
  const form = $('compose-form');
  $('compose-title').textContent = draftId ? '编辑草稿' : content.inReplyTo ? '回复邮件' : '新邮件';
  $('compose-from-address').textContent = selected?.address || '';
  $('cc-fields').open = !!(content.cc?.length || content.bcc?.length);
  for (const name of ['subject', 'text', 'inReplyTo']) form.elements[name].value = content[name] || '';
  for (const name of ['to', 'cc', 'bcc']) form.elements[name].value = (content[name] || []).join(', ');
  editingDraft = draftId;
  savedFiles = (content.attachments || []).map(f => ({
    id: f.key.split('/').at(-1),
    filename: f.filename,
    type: f.type,
    size: f.size,
  }));
  pendingFiles = [];
  $('compose-files').value = '';
  $('compose-uncertain').hidden = true;
  delete $('compose-send').dataset.frozen;
  $('compose-send').disabled = false;
  $('save-draft').disabled = false;
  renderComposeFiles();
  operationKey = crypto.randomUUID();
  $('compose-dialog').querySelector('.dialog-error')?.remove();
  $('compose-dialog').showModal();
  (content.to?.length ? form.elements.text : form.elements.to).focus();
}

async function composeContent() {
  const f = $('compose-form').elements;
  const result = {
    subject: f.subject.value,
    text: f.text.value,
    ...(f.inReplyTo.value ? { inReplyTo: f.inReplyTo.value } : {}),
  };
  for (const name of ['to', 'cc', 'bcc']) {
    result[name] = f[name].value.split(/[,;，；]/).map(x => x.trim()).filter(Boolean);
  }
  const totalCount = savedFiles.length + pendingFiles.length;
  if (totalCount > 10) throw new Error('invalid_attachments');
  const totalBytes = savedFiles.reduce((n, x) => n + (x.size || 0), 0) + pendingFiles.reduce((n, x) => n + x.size, 0);
  if (totalBytes > 3 * 1024 * 1024) throw new Error('attachments_limit_3_mib');

  result.attachments = savedFiles.map(({ id, filename, type }) => ({ id, filename, type }));
  for (const file of pendingFiles) {
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('无法读取附件'));
      reader.readAsDataURL(file);
    });
    result.attachments.push({ filename: file.name, type: file.type || 'application/octet-stream', content });
  }
  return result;
}

$('compose-files').addEventListener('change', event => {
  addComposeFiles(event.target.files);
  event.target.value = '';
});

$('compose-dialog').addEventListener('dragover', event => {
  event.preventDefault();
  $('compose-dialog').classList.add('drag-over');
});
$('compose-dialog').addEventListener('dragleave', event => {
  if (event.target === $('compose-dialog')) $('compose-dialog').classList.remove('drag-over');
});
$('compose-dialog').addEventListener('drop', event => {
  event.preventDefault();
  $('compose-dialog').classList.remove('drag-over');
  if (event.dataTransfer?.files?.length) addComposeFiles(event.dataTransfer.files);
});
$('compose-form').addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    $('compose-form').requestSubmit();
  }
});

async function finalizeAcceptedSend(snapshot, messageText) {
  if (snapshot.draftId) {
    await api(`/api/v1/mailboxes/${snapshot.boxId}/drafts/${snapshot.draftId}`, { method: 'DELETE' }).catch(() => {});
  }
  if (composeSession === snapshot.sessionId) {
    uncertainSend = null;
    $('compose-uncertain').hidden = true;
    $('compose-dialog').close();
  }
  notice(messageText);
  if (selected?.id === snapshot.boxId) {
    clearDetail();
    tab = 'sends';
    await load();
  }
}

async function reconcileSendOnce(boxId, opKey) {
  try {
    const job = await api(`/api/v1/mailboxes/${boxId}/sends`, {
      method: 'GET',
      headers: { 'Idempotency-Key': opKey },
    });
    return { state: 'found', job };
  } catch (e) {
    if (e.status === 404) return { state: 'not_found' };
    return { state: 'error', error: e };
  }
}

function freezeUncertainSend(snapshot, reasonText) {
  if (composeSession !== snapshot.sessionId) return;
  uncertainSend = snapshot;
  $('compose-send').dataset.frozen = 'true';
  $('compose-send').disabled = true;
  $('save-draft').disabled = true;
  $('compose-uncertain-text').textContent = `${reasonText} 原操作键：${snapshot.opKey}。404 或超时均不证明原请求未提交；为防止重复发送，已冻结本次提交，请仅使用只读查询核对投递状态。`;
  $('compose-uncertain').hidden = false;
}

on('reconcile-send', async () => {
  if (!uncertainSend) return;
  const snapshot = uncertainSend;
  const btn = $('reconcile-send');
  btn.disabled = true;
  try {
    const result = await reconcileSendOnce(snapshot.boxId, snapshot.opKey);
    if (result.state === 'found') {
      await finalizeAcceptedSend(snapshot, '已通过只读对账确认邮件已入队，可在投递状态查看。');
    } else if (result.state === 'not_found') {
      freezeUncertainSend(snapshot, '当前只读查询返回未找到（404）。');
      notice('暂未查询到已提交记录（404 不保证原请求未执行），请稍后重试只读查询或检查投递状态。');
    } else {
      freezeUncertainSend(snapshot, '只读对账请求失败。');
      notice(result.error?.message || '只读查询暂时不可用');
    }
  } finally {
    btn.disabled = false;
  }
});

submit('compose-form', async () => {
  if (uncertainSend) {
    notice('当前操作结果未确认，请点击“只读查询此操作状态”核对，勿重复提交。');
    return;
  }
  const snapshot = {
    boxId: selected.id,
    draftId: editingDraft,
    opKey: operationKey,
    sessionId: composeSession,
  };
  const payload = await composeContent();
  try {
    await api(`/api/v1/mailboxes/${snapshot.boxId}/sends`, {
      method: 'POST',
      headers: { 'Idempotency-Key': snapshot.opKey },
      body: JSON.stringify(payload),
    });
    await finalizeAcceptedSend(snapshot, '邮件已进入发送队列，可在投递状态查看进度。');
  } catch (err) {
    const definite = typeof err.status === 'number' && err.status >= 400 && err.status < 500;
    if (definite) throw err;
    // Ambiguous outcome (network/timeout/5xx): bounded read-only GET reconciliation with original key.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await new Promise(r => setTimeout(r, 1200));
      const check = await reconcileSendOnce(snapshot.boxId, snapshot.opKey);
      if (check.state === 'found') {
        await finalizeAcceptedSend(snapshot, '发送响应丢失，已通过只读对账确认邮件已入队。');
        return;
      }
    }
    freezeUncertainSend(snapshot, '发送响应丢失且自动只读对账尚未确认结果。');
    notice('发送结果暂未确认，已冻结重复提交，请通过只读查询核对投递状态。');
  }
});

on('save-draft', async () => {
  if (uncertainSend) return;
  const snapshot = {
    boxId: selected.id,
    draftId: editingDraft,
    opKey: operationKey,
    sessionId: composeSession,
  };
  const btn = $('save-draft');
  btn.disabled = true;
  try {
    await api(`/api/v1/mailboxes/${snapshot.boxId}/drafts${snapshot.draftId ? '/' + snapshot.draftId : ''}`, {
      method: snapshot.draftId ? 'PUT' : 'POST',
      headers: { 'Idempotency-Key': snapshot.opKey },
      body: JSON.stringify(await composeContent()),
    });
    if (composeSession === snapshot.sessionId) $('compose-dialog').close();
    notice('草稿已保存。');
    if (selected?.id === snapshot.boxId) {
      tab = 'drafts';
      await load();
    }
  } finally {
    if (composeSession === snapshot.sessionId && !uncertainSend) btn.disabled = false;
  }
});

submit('create-form', async data => {
  selected = await api('/api/v1/mailboxes', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'web-mailbox-' + String(data.get('domain')).replaceAll('.', '_') + '-' + data.get('name') },
    body: JSON.stringify({ name: data.get('name'), domain: data.get('domain') }),
  });
  clearDetail();
  before = undefined;
  tab = 'inbox';
  folder = 'inbox';
  $('create-dialog').close();
  $('create-form').reset();
  notice(`邮箱已创建：${selected.address}，可在 W 账户中管理登录地址`);
  await refresh();
});

function syncGrantFormVisibility() {
  const form = $('grant-form');
  const sendEnabled = form.querySelector('input[name="scope"][value="messages:send"]').checked;
  const mode = form.elements.recipientMode.value;
  $('grant-send-policy').hidden = !sendEnabled;
  $('grant-recipients-wrap').hidden = !sendEnabled || mode !== 'allowlist';
  $('grant-any-wrap').hidden = !sendEnabled || mode !== 'any';
}

$('grant-form').addEventListener('change', syncGrantFormVisibility);

const modeLabels = { reply: '仅回复来信', allowlist: '指定白名单', any: '任意收件人' };

async function grants() {
  const data = await api('/api/v1/grants');
  const list = $('grant-list');
  list.replaceChildren();
  const visible = (data.grants || []).filter(g => (business ? g.purpose === 'business-read' : g.purpose !== 'business-read'));
  if (!visible.length) {
    list.append(node('p', business ? '尚未创建业务只读 BOT 授权。' : '尚未创建个人 BOT 授权。', 'muted small'));
  }
  const now = Date.now();
  for (const g of visible) {
    const expired = g.expiresAt <= now;
    const row = node('div', undefined, 'grant-row');
    const revoke = node('button', g.revokedAt ? '已撤销' : expired ? '已过期' : '撤销');
    revoke.type = 'button';
    revoke.disabled = !!g.revokedAt || expired;
    revoke.onclick = () => {
      revoke.disabled = true;
      api(`/api/v1/grants/${g.id}`, { method: 'DELETE' })
        .then(() => { notice('授权已撤销'); return grants(); })
        .catch(e => { revoke.disabled = false; notice(e.message); });
    };
    const titleLine = node('div', undefined, 'grant-title');
    titleLine.append(
      node('strong', g.name),
      badge(g.revokedAt ? '已撤销' : expired ? '已过期' : '有效', g.revokedAt || expired ? 'badge-err' : 'badge-ok'),
    );
    const detailText = g.purpose === 'business-read'
      ? `${g.scopes.join(' · ')}\n有效期至 ${fullDate(g.expiresAt)} · 舰队业务邮箱只读`
      : `${g.scopes.join(' · ')}\n有效期至 ${fullDate(g.expiresAt)} · ${modeLabels[g.recipientMode] || g.recipientMode || ''} · 每日 ${g.dailyLimit} 收件人`;
    row.append(revoke, titleLine, node('small', detailText));
    list.append(row);
  }
  const targets = $('grant-mailboxes');
  targets.replaceChildren();
  for (const box of boxes) {
    const label = node('label', undefined, 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.name = 'mailboxId';
    input.value = box.id;
    label.append(input, document.createTextNode(box.address));
    targets.append(label);
  }
  syncGrantFormVisibility();
}

submit('grant-form', async data => {
  const scopes = data.getAll('scope');
  const sendEnabled = scopes.includes('messages:send');
  const grant = {
    name: data.get('name'),
    scopes,
    mailboxIds: data.getAll('mailboxId'),
    allowCreated: data.has('allowCreated'),
    recipientMode: sendEnabled ? data.get('recipientMode') : 'reply',
    recipients: sendEnabled ? String(data.get('recipients')).split(/[,;，；]/).map(x => x.trim().toLowerCase()).filter(Boolean) : [],
    dailyLimit: Number(data.get('dailyLimit')),
    expiresAt: Date.now() + Number(data.get('days')) * 86400000,
    allowAnyRecipient: sendEnabled ? data.has('allowAnyRecipient') : false,
  };
  const result = await api('/api/v1/grants', { method: 'POST', body: JSON.stringify(grant) });
  $('bots-dialog').close();
  $('token-value').value = result.token;
  $('token-info').textContent = `${result.grant.name} · ${result.grant.scopes.join(' · ')}`;
  $('copy-token').textContent = '复制 token';
  $('token-dialog').showModal();
  await grants();
});

submit('business-grant-form', async data => {
  const result = await api('/api/v1/grants', {
    method: 'POST',
    body: JSON.stringify({
      name: data.get('name'),
      purpose: 'business-read',
      scopes: ['business:read'],
      expiresAt: Date.now() + Number(data.get('days')) * 86400000,
    }),
  });
  $('bots-dialog').close();
  $('token-value').value = result.token;
  $('token-info').textContent = result.grant.name + ' · 舰队业务邮箱只读';
  $('copy-token').textContent = '复制 token';
  $('token-dialog').showModal();
  await grants();
});

$('token-dialog').addEventListener('close', () => {
  $('token-value').value = '';
  $('token-info').textContent = '';
  $('copy-token').textContent = '复制 token';
});

on('copy-token', async () => {
  if (await copyText($('token-value').value)) $('copy-token').textContent = '已复制';
});

async function members() {
  const list = $('member-list');
  list.replaceChildren();
  const entries = Object.entries(selected.members || {});
  if (!entries.length) {
    list.append(node('p', '当前邮箱尚未共享给其他成员。', 'muted small'));
  }
  for (const [uid, scopes] of entries) {
    const row = node('div', undefined, 'member-row');
    const remove = node('button', '移除');
    remove.type = 'button';
    remove.onclick = async () => {
      remove.disabled = true;
      try {
        const next = { ...selected.members };
        delete next[uid];
        selected = await api(`/api/v1/mailboxes/${selected.id}/members`, { method: 'PUT', body: JSON.stringify({ members: next }) });
        await members();
        notice('成员已移除');
      } catch (e) { remove.disabled = false; notice(e.message); }
    };
    row.append(remove, node('p', uid, 'small'), node('p', scopes.join(' · '), 'muted small'));
    list.append(row);
  }
}

submit('member-form', async data => {
  const next = { ...selected.members, [data.get('userId')]: data.getAll('permission') };
  selected = await api(`/api/v1/mailboxes/${selected.id}/members`, { method: 'PUT', body: JSON.stringify({ members: next }) });
  $('member-form').reset();
  await members();
  notice('成员权限已更新');
});

async function settings() {
  if (!me) { notice('请先使用 W-ID 登录'); return; }
  $('bots-dialog').querySelector('.dialog-error')?.remove();
  $('bots-dialog').showModal();
  $('mcp-url').value = location.origin + '/mcp';
  $('mcp-config').textContent = JSON.stringify({
    mcpServers: {
      'w-mail': {
        type: 'http',
        url: location.origin + '/mcp',
        headers: { Authorization: 'Bearer <W_MAIL_BOT_TOKEN>' },
      },
    },
  }, null, 2);
  await grants();
}

for (const id of ['show-bots', 'header-settings', 'rail-settings', 'compose-settings']) on(id, settings);
on('copy-mcp-url', () => copyText($('mcp-url').value, 'MCP 地址已复制'));
on('copy-address', () => { if (selected?.address) return copyText(selected.address, `已复制 ${selected.address}`); });

function applyPreferences(value) {
  preferences = value;
  document.documentElement.dataset.theme = value.theme;
  document.body.classList.toggle('compact', value.density === 'compact');
  $('density').value = value.density;
  document.querySelectorAll('input[name=theme]').forEach(input => { input.checked = input.value === value.theme; });
}

async function saveAppearance() {
  const previous = preferences;
  const next = { theme: document.querySelector('input[name=theme]:checked').value, density: $('density').value };
  const controls = [...document.querySelectorAll('input[name=theme]'), $('density')];
  applyPreferences(next);
  controls.forEach(input => { input.disabled = true; });
  $('appearance-status').textContent = '正在保存外观…';
  try {
    applyPreferences(await api('/api/v1/preferences', { method: 'PUT', body: JSON.stringify(next) }));
    $('appearance-status').textContent = '已保存到你的账号';
  } catch (e) {
    applyPreferences(previous);
    $('appearance-status').textContent = '保存失败，已恢复原来的外观。' + (errors[e.message] || e.message);
  } finally {
    controls.forEach(input => { input.disabled = false; });
  }
}

$('density').onchange = saveAppearance;
document.querySelectorAll('input[name=theme]').forEach(input => { input.onchange = saveAppearance; });

on('rail-mail', () => navigate('inbox'));
on('members', async () => { await members(); $('members-dialog').showModal(); });

function previewMailboxName() {
  $('create-address').textContent = ($('create-form').elements.name.value || 'name') + '@' + ($('create-domain').value || mailDomain);
}
$('create-form').elements.name.addEventListener('input', previewMailboxName);
$('create-domain').onchange = previewMailboxName;

on('show-create', () => { previewMailboxName(); $('create-dialog').showModal(); });
on('compose', () => compose());
on('refresh', refresh);
on('load-more', async () => {
  const btn = $('load-more');
  btn.disabled = true;
  try { await load(true); }
  finally { btn.disabled = false; }
});
on('tab-inbox', () => navigate('inbox'));
on('tab-drafts', () => navigate('inbox', 'drafts'));
on('tab-sends', () => navigate('inbox', 'sends'));
on('tab-reviews', () => navigate('inbox', 'reviews'));
on('archive-message', () => changeMessage({ folder: 'archive' }));
on('trash-message', () => changeMessage({ folder: 'trash' }));

document.querySelectorAll('[data-folder]').forEach(b => {
  b.onclick = () => navigate(b.dataset.folder).catch(e => notice(e.message));
});

on('toggle-folders', () => {
  if (matchMedia('(max-width:760px)').matches) document.body.classList.toggle('folders-open');
  else document.body.classList.toggle('folder-collapsed');
});

function clearSearchQuery() {
  $('search-query').value = '';
  search = '';
  before = undefined;
  updateSearchUi();
  clearDetail();
  return load();
}

$('search-query').addEventListener('input', () => { $('clear-search').hidden = !$('search-query').value; });
on('clear-search', clearSearchQuery);
on('search-banner-clear', clearSearchQuery);

submit('send-history-filter', () => { sendCursor = undefined; clearDetail(); return load(); });
on('clear-history-filter', () => { $('send-history-filter').reset(); sendCursor = undefined; clearDetail(); return load(); });
submit('review-target-form', data => {
  reviewTargetId = String(data.get('mailboxId') || '').trim().toLowerCase();
  reviewBefore = undefined;
  clearDetail();
  return load();
});
on('reset-review-target', () => {
  reviewTargetId = '';
  $('review-mailbox-id').value = '';
  reviewBefore = undefined;
  clearDetail();
  return load();
});
submit('search-form', () => { search = $('search-query').value.trim(); before = undefined; tab = 'inbox'; clearDetail(); return load(); });

for (const id of ['logout', 'logout-settings']) {
  on(id, async () => { await api('/auth/logout', { method: 'POST' }); location.reload(); });
}

document.querySelectorAll('[data-close]').forEach(b => {
  b.onclick = () => {
    const d = b.closest('dialog');
    d.querySelector('.dialog-error')?.remove();
    d.close();
  };
});

// Power-user keyboard navigation (inactive inside inputs or open modal dialogs).
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (document.body.classList.contains('folders-open')) {
      document.body.classList.remove('folders-open');
    } else if (!document.querySelector('dialog[open]') && document.body.classList.contains('reading')) {
      document.body.classList.remove('reading');
    }
    return;
  }
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (document.querySelector('dialog[open]')) return;
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return;
  if (!me || $('workspace').hidden) return;

  if (event.key === '/') {
    event.preventDefault();
    $('search-query').focus();
    $('search-query').select();
  } else if (event.key === 'c' && !business && can('messages:send')) {
    event.preventDefault();
    compose();
  } else if (event.key === 'j' || event.key === 'k') {
    const items = [...$('message-list').querySelectorAll('.message-row')];
    if (!items.length) return;
    event.preventDefault();
    const currentIdx = items.findIndex(el => el.classList.contains('selected'));
    const nextIdx = event.key === 'j'
      ? Math.min(items.length - 1, currentIdx + 1)
      : Math.max(0, currentIdx === -1 ? 0 : currentIdx - 1);
    items[nextIdx].scrollIntoView({ block: 'nearest' });
    items[nextIdx].click();
  } else if (message && tab === 'inbox' && !business) {
    if (event.key === 'r' && can('messages:send')) {
      event.preventDefault();
      const targets = message.replyTo?.length ? message.replyTo : [message.from];
      if (targets.length) {
        compose({
          to: targets,
          subject: message.subject.startsWith('Re:') ? message.subject : 'Re: ' + message.subject,
          text: '',
          inReplyTo: message.messageId,
        });
      }
    } else if (event.key === 'e' && can('messages:write')) {
      event.preventDefault();
      changeMessage({ folder: 'archive' }).catch(e => notice(e.message));
    } else if (event.key === '#' && can('messages:write')) {
      event.preventDefault();
      changeMessage({ folder: 'trash' }).catch(e => notice(e.message));
    } else if (event.key === 's' && can('messages:write')) {
      event.preventDefault();
      changeMessage({ starred: !message.starred }).catch(e => notice(e.message));
    } else if (event.key === 'u' && can('messages:write')) {
      event.preventDefault();
      changeMessage({ read: false }).catch(e => notice(e.message));
    }
  }
});

async function start() {
  decorate();
  $('view-title').textContent = business ? '项目业务邮箱' : '我的邮箱';
  $('business-banner').hidden = !business;
  $('view-switch').textContent = business ? '返回个人邮箱' : '项目业务邮箱 · 只读';
  $('view-switch').href = business ? '/' : '/?view=business';
  $('settings-view-switch').href = $('view-switch').href;
  $('settings-view-switch').textContent = $('view-switch').textContent;
  for (const id of ['compose', 'archive-message', 'trash-message', 'tab-drafts', 'show-create', 'members']) {
    $(id).hidden = business;
  }
  $('tab-reviews').hidden = !business;
  $('grant-form').hidden = business;
  $('business-grant-form').hidden = !business;
  $('grant-intro').textContent = business
    ? '业务授权只读所有当前及后续登记的舰队项目业务邮箱，不含个人邮箱，不允许发信、删除、修改邮件或共享权限。每次读取复核你的业务管理员资格。'
    : '每个授权独立生效。BOT 创建的邮箱属于你，不能增发授权或修改共享权限。';

  const health = await api('/api/health');
  mailDomain = health.mailDomain;
  for (const domain of health.mailDomains || [mailDomain]) {
    const option = node('option', domain);
    option.value = domain;
    option.selected = domain === mailDomain;
    $('create-domain').append(option);
  }
  previewMailboxName();
  $('release').textContent = 'v' + health.release;
  $('domain-info').textContent = `邮件域：${(health.mailDomains || [health.mailDomain]).join(', ')} · ${health.sendingEnabled ? '发送已启用' : '发送暂未启用'}`;

  try {
    me = await api('/auth/me');
    applyPreferences(me.preferences || preferences);
    $('identity').textContent = me.profile?.name || '我的账号';
    $('logout').hidden = false;
    $('workspace').hidden = false;
    await refresh();
    if (!boxes.length && !business) {
      previewMailboxName();
      $('create-dialog').showModal();
    }
    if (location.search === '?onboarding=1') history.replaceState(null, '', '/');
  } catch (e) {
    if (!me) $('signed-out').hidden = false;
    else if (business) $('message-list').replaceChildren(node('p', errors[e.message] || e.message, 'empty'));
    if (!['login_required', 'session_expired'].includes(e.message)) notice(e.message);
  }
}

start().catch(e => notice(e.message));
