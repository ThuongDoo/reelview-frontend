const $ = (s) => document.querySelector(s);
const nf = new Intl.NumberFormat('vi-VN');
const fmtNum = (n) => (n == null ? '—' : nf.format(n));
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const STATUS = {
  queued: 'Chờ quét', scanning: 'Đang quét', ok: 'Đã quét', throttled: 'Chờ hạn mức',
  error: 'Lỗi', token_invalid: 'Cần đăng nhập lại',
};

let currentPage = null;
let reels = [];
let sort = { key: 'created_time', dir: -1 };
let refreshTimer = null;

async function api(path, opts) {
  const res = await fetch(path, opts);
  if (res.status === 401) throw Object.assign(new Error('unauth'), { unauth: true });
  return res.json();
}

function showError(msg) {
  const el = $('#error');
  el.textContent = msg;
  el.classList.toggle('hidden', !msg);
}

function show(id) {
  for (const s of ['#login', '#dashboard', '#reels-view']) $(s).classList.toggle('hidden', s !== id);
}

async function init() {
  const err = new URLSearchParams(location.search).get('error');
  if (err) {
    showError(err);
    history.replaceState(null, '', '/');
  }
  try {
    const { user } = await api('/api/me');
    $('#userbox').innerHTML = `${esc(user.name)} · <a href="#" id="logout">Đăng xuất</a>`;
    $('#logout').onclick = async (e) => {
      e.preventDefault();
      await fetch('/auth/logout', { method: 'POST' });
      location.reload();
    };
    show('#dashboard');
    loadPages();
    refreshTimer = setInterval(() => !$('#dashboard').classList.contains('hidden') && loadPages(), 10_000);
  } catch (e) {
    if (e.unauth) show('#login');
    else showError('Không kết nối được server');
  }
}

async function loadPages() {
  const [{ pages }, { scanner }] = await Promise.all([api('/api/pages'), api('/api/me')]);
  $('#page-count').textContent = `(${pages.length})`;
  $('#scanner-note').textContent = scanner.appPausedUntil
    ? `⚠ Ứng dụng đang chạm giới hạn của Meta, tự tiếp tục lúc ${fmtDate(scanner.appPausedUntil)}`
    : `Hệ thống tự quét lại mỗi page khoảng 1 lần/ngày. Đang quét: ${scanner.running} page.`;

  const tbody = $('#pages tbody');
  if (!pages.length) {
    tbody.innerHTML = `<tr><td colspan="8" class="muted">Không có page nào. Hãy bấm "Đồng bộ lại page" và chọn các page cần theo dõi khi Facebook hỏi quyền.</td></tr>`;
    return;
  }
  tbody.innerHTML = pages.map((p) => `
    <tr class="clickable" data-id="${esc(p.id)}" data-name="${esc(p.name)}">
      <td><div class="page-cell">${p.picture ? `<img src="${esc(p.picture)}" alt="">` : ''}<span>${esc(p.name)}</span></div></td>
      <td><span class="badge ${esc(p.status)}" title="${esc(p.last_error || '')}">${STATUS[p.status] || esc(p.status)}</span></td>
      <td class="num">${fmtNum(p.reel_count)}</td>
      <td class="num">${fmtNum(p.total_views)}</td>
      <td class="num">${fmtNum(p.total_likes)}</td>
      <td class="num">${fmtNum(p.total_comments)}</td>
      <td>${fmtDate(p.last_scanned_at)}</td>
      <td><button class="btn small scan" data-id="${esc(p.id)}" ${['scanning', 'queued', 'token_invalid'].includes(p.status) ? 'disabled' : ''}>Quét ngay</button></td>
    </tr>`).join('');
}

$('#pages tbody').addEventListener('click', async (e) => {
  const btn = e.target.closest('button.scan');
  if (btn) {
    e.stopPropagation();
    btn.disabled = true;
    const r = await api(`/api/pages/${btn.dataset.id}/scan`, { method: 'POST' });
    if (!r.queued) alert(r.message);
    loadPages();
    return;
  }
  const row = e.target.closest('tr[data-id]');
  if (row) openPage(row.dataset.id, row.dataset.name);
});

$('#scan-all').onclick = async () => {
  const r = await api('/api/scan-all', { method: 'POST' });
  alert(`Đã đưa ${r.queued}/${r.total} page vào hàng đợi. Các page vừa quét gần đây hoặc đang chờ hạn mức sẽ được bỏ qua.`);
  loadPages();
};

async function openPage(id, name) {
  currentPage = id;
  $('#reels-title').textContent = name;
  $('#csv').href = `/api/pages/${id}/reels.csv`;
  show('#reels-view');
  $('#reels tbody').innerHTML = '<tr><td colspan="6" class="muted">Đang tải…</td></tr>';
  ({ reels } = await api(`/api/pages/${id}/reels`));
  renderReels();
}

function renderReels() {
  const tbody = $('#reels tbody');
  if (!reels.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="muted">Chưa có dữ liệu. Page có thể đang chờ quét.</td></tr>';
    return;
  }
  const sorted = [...reels].sort((a, b) => ((a[sort.key] ?? -1) - (b[sort.key] ?? -1)) * sort.dir);
  tbody.innerHTML = sorted.map((r) => `
    <tr>
      <td>${fmtDate(r.created_time)}</td>
      <td class="desc" title="${esc(r.description)}">${esc(r.description) || '<span class="muted">(không có mô tả)</span>'}</td>
      <td class="num">${fmtNum(r.views)}</td>
      <td class="num">${fmtNum(r.likes)}</td>
      <td class="num">${fmtNum(r.comments)}</td>
      <td>${r.permalink ? `<a href="${esc(r.permalink)}" target="_blank" rel="noopener">Xem</a>` : ''}</td>
    </tr>`).join('');
}

$('#reels thead').addEventListener('click', (e) => {
  const key = e.target.closest('th[data-sort]')?.dataset.sort;
  if (!key) return;
  sort = { key, dir: sort.key === key ? -sort.dir : -1 };
  renderReels();
});

$('#back').onclick = () => {
  currentPage = null;
  show('#dashboard');
  loadPages();
};

init();
