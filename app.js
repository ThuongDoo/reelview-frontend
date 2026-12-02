// ===================== Cấu hình =====================
const SCAN_EVERY_MS = 24 * 3600_000; // tự quét lại page sau 24h
// Mỗi lần quét cập nhật N reels mới nhất (25 reels/lượt gọi -> 100 reels = 4 lượt gọi/page),
// để lượt xem tăng của cả reels cũ cũng được ghi lại cho biểu đồ tăng trưởng.
const MAX_REELS_PER_SCAN = 100;
const CONCURRENCY = 2; // số page quét song song từ trình duyệt này
const MANUAL_COOLDOWN_MS = 10 * 60_000;
const HISTORY_DAYS = 120; // lịch sử: mỗi ngày giữ 1 mốc (lần quét cuối trong ngày), tối đa 120 ngày

// ===================== Tiện ích =====================
const $ = (s) => document.querySelector(s);
const nf = new Intl.NumberFormat('vi-VN');
const fmtNum = (n) => (n == null ? '—' : nf.format(n));
const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString('vi-VN', { dateStyle: 'short', timeStyle: 'short' }) : '—');
const fmtTime = (ms) => new Date(ms).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function download(filename, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ===================== IndexedDB (dữ liệu lưu trên máy người dùng) =====================
const store = (() => {
  let dbPromise;
  const open = () =>
    (dbPromise ??= new Promise((resolve, reject) => {
      const r = indexedDB.open('reelview', 1);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('reels', { keyPath: 'id' }).createIndex('page_id', 'page_id');
        db.createObjectStore('meta', { keyPath: 'id' }); // trạng thái quét của từng page
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }));
  const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const done = (t) => new Promise((res, rej) => { t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); });

  return {
    async getAll(name) { return req((await open()).transaction(name).objectStore(name).getAll()); },
    async get(name, key) { return req((await open()).transaction(name).objectStore(name).get(key)); },
    async reelsOf(pageId) { return req((await open()).transaction('reels').objectStore('reels').index('page_id').getAll(pageId)); },
    async put(name, value) {
      const t = (await open()).transaction(name, 'readwrite');
      t.objectStore(name).put(value);
      return done(t);
    },
    async putMany(name, values) {
      const t = (await open()).transaction(name, 'readwrite');
      const s = t.objectStore(name);
      for (const v of values) s.put(v);
      return done(t);
    },
    /** Lưu reels mới quét, giữ lịch sử số liệu để tính tăng trưởng */
    async saveReels(pageId, reels) {
      const t = (await open()).transaction('reels', 'readwrite');
      const s = t.objectStore('reels');
      const ts = Date.now();
      for (const r of reels) {
        const g = s.get(r.id);
        g.onsuccess = () => {
          const prev = g.result;
          const cur = {
            ...r,
            page_id: pageId,
            views: r.views ?? prev?.views ?? null,
            likes: r.likes ?? prev?.likes ?? null,
            comments: r.comments ?? prev?.comments ?? null,
            updated_at: ts,
          };
          const history = prev?.history ?? [];
          const point = { ts, views: cur.views, likes: cur.likes, comments: cur.comments };
          const last = history.at(-1);
          if (last && new Date(last.ts).toDateString() === new Date(ts).toDateString()) {
            history[history.length - 1] = point; // cùng ngày -> ghi đè, mỗi ngày 1 mốc
          } else {
            history.push(point);
          }
          s.put({ ...cur, history: history.slice(-HISTORY_DAYS) });
        };
      }
      return done(t);
    },
  };
})();

// ===================== API =====================
async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error('unauth'), { unauth: true });
  return { status: res.status, ok: res.ok, body };
}

// ===================== Trạng thái =====================
const STATUS = {
  queued: 'Chờ quét', scanning: 'Đang quét', ok: 'Đã cập nhật', throttled: 'Chờ hạn mức',
  error: 'Lỗi', token_invalid: 'Cần đăng nhập lại', never: 'Chưa quét',
};

let serverPages = []; // danh sách page từ server
const live = new Map(); // pageId -> 'queued' | 'scanning' (chỉ trong phiên này)
const retryTimers = new Map();
const queue = [];
let active = 0;

async function getMeta(id) {
  return (await store.get('meta', id)) ?? { id };
}

function isDue(page, meta) {
  if (page.status === 'token_invalid' || live.has(page.id)) return false;
  if (meta.status === 'throttled' || meta.status === 'error') return (meta.retryAt ?? 0) <= Date.now();
  return !meta.lastScannedAt || Date.now() - meta.lastScannedAt >= SCAN_EVERY_MS;
}

function enqueue(id) {
  if (live.has(id)) return false;
  live.set(id, 'queued');
  queue.push(id);
  pump();
  scheduleRender();
  return true;
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const id = queue.shift();
    active++;
    live.set(id, 'scanning');
    scheduleRender();
    scanPage(id)
      .catch((e) => console.error('scan', id, e))
      .finally(() => {
        active--;
        live.delete(id);
        pump();
        scheduleRender();
      });
  }
}

function retryLater(id, at) {
  clearTimeout(retryTimers.get(id));
  const delay = Math.max(at - Date.now(), 1000);
  if (delay < 2 ** 31 - 1) retryTimers.set(id, setTimeout(() => enqueue(id), delay));
}

/** Quét 1 page: gọi backend từng lô 25 reels, lưu vào IndexedDB */
async function scanPage(id) {
  const meta = await getMeta(id);
  meta.firstScannedAt ??= Date.now(); // mốc bắt đầu theo dõi, dùng cho tính tăng trưởng
  const sinceMs = 0;
  let after = null;
  let count = 0;
  const fail = async (status, error, retryAt = null) => {
    await store.put('meta', { ...meta, status, lastError: error, retryAt });
    if (retryAt) retryLater(id, retryAt);
  };

  try {
    do {
      const { status, ok, body } = await api(`/api/pages/${id}/reels`, {
        method: 'POST',
        body: JSON.stringify({ after, sinceMs }),
      });
      if (status === 429) return fail('throttled', body.error, body.retryAt);
      if (status === 409) {
        const p = serverPages.find((x) => x.id === id);
        if (p) p.status = 'token_invalid';
        return fail('token_invalid', body.error);
      }
      if (!ok) return fail('error', body.error || `Lỗi ${status}`, Date.now() + 3600_000);

      await store.saveReels(id, body.reels);
      count += body.reels.length;
      after = body.after;
      scheduleRender();

      // Dữ liệu lô này vẫn hợp lệ nhưng page gần chạm hạn mức -> dừng, quét tiếp sau
      if (body.throttledUntil) {
        return fail('throttled', `Gần chạm hạn mức Meta, tiếp tục lúc ${fmtTime(body.throttledUntil)}`, body.throttledUntil);
      }
    } while (after && count < MAX_REELS_PER_SCAN);

    await store.put('meta', { ...meta, status: 'ok', lastScannedAt: Date.now(), fullScanned: true, lastError: null, retryAt: null });
  } catch (e) {
    if (e.unauth) return location.reload();
    await fail('error', 'Không kết nối được máy chủ', Date.now() + 15 * 60_000);
  }
}

async function autoScan() {
  for (const p of serverPages) {
    const meta = await getMeta(p.id);
    if (p.throttled_until > Date.now()) {
      if (!live.has(p.id)) retryLater(p.id, p.throttled_until);
      continue;
    }
    if (isDue(p, meta)) enqueue(p.id);
  }
}

// ===================== Giao diện =====================
let currentPage = null;
let reels = [];
let reelSort = { key: 'views', dir: -1 };
let pageSort = { key: 'gain', dir: -1 };
let period = Number(localStorage.getItem('reelview.period')) || 7;
let renderTimer = null;

function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => (currentPage ? renderPageDetail() : renderPages()), 300);
}

function setPeriod(days) {
  period = days;
  localStorage.setItem('reelview.period', String(days));
  currentPage ? renderPageDetail() : renderPages();
}

const byNum = (sort) => (a, b) => ((a[sort.key] ?? -Infinity) - (b[sort.key] ?? -Infinity)) * sort.dir || 0;
const fmtGain = (n) => (n == null ? '—' : n > 0 ? `<span class="up">+${fmtNum(n)}</span>` : fmtNum(n));

function showError(msg) {
  $('#error').textContent = msg;
  $('#error').classList.toggle('hidden', !msg);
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
    const { ok, body } = await api('/api/me');
    if (!ok) throw new Error(body.error);
    const { user, server } = body;
    $('#userbox').innerHTML = `${esc(user.name)} · <a href="#" id="logout">Đăng xuất</a>`;
    $('#logout').onclick = async (e) => {
      e.preventDefault();
      await fetch('/auth/logout', { method: 'POST' });
      location.reload();
    };
    if (server.appPausedUntil) showError(`Ứng dụng đang chạm giới hạn của Meta, tự tiếp tục lúc ${fmtDate(server.appPausedUntil)}`);
    show('#dashboard');
    serverPages = (await api('/api/pages')).body.pages;
    await renderPages();
    await autoScan();
    setInterval(autoScan, 5 * 60_000); // trong lúc mở web, cứ 5 phút kiểm tra page nào đến hạn
    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(scheduleRender, 200);
    });
  } catch (e) {
    if (e.unauth) show('#login');
    else showError('Không kết nối được máy chủ. Máy chủ miễn phí có thể đang khởi động, vui lòng tải lại sau ít phút.');
  }
}

// ----- Danh sách page + tăng trưởng tổng -----
async function renderPages() {
  const [allReels, metas] = await Promise.all([store.getAll('reels'), store.getAll('meta')]);
  const myIds = new Set(serverPages.map((p) => p.id));
  const mine = allReels.filter((r) => myIds.has(r.page_id));
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const growth = computeGrowth(mine, trackStartsOf(mine, metas), period);

  renderGrowth($('#growth-all'), {
    title: 'Tăng trưởng lượt xem · tất cả page',
    data: growth,
    period,
    onPeriod: setPeriod,
  });

  const agg = new Map();
  for (const r of mine) {
    const a = agg.get(r.page_id) ?? { count: 0, views: 0, likes: 0, comments: 0 };
    a.count++;
    a.views += r.views ?? 0;
    a.likes += r.likes ?? 0;
    a.comments += r.comments ?? 0;
    agg.set(r.page_id, a);
  }

  $('#page-count').textContent = `(${serverPages.length})`;
  const scanning = [...live.values()].filter((v) => v === 'scanning').length;
  $('#status-note').textContent = live.size
    ? `Đang quét ${scanning} page, còn ${live.size - scanning} page chờ. Bạn có thể giữ tab này mở để quét xong.`
    : 'Mỗi lần mở web, các page quá 24 giờ chưa cập nhật sẽ được quét tự động.';

  const tbody = $('#pages tbody');
  if (!serverPages.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted">Không có page nào. Hãy bấm "Đồng bộ lại page" và chọn các page cần theo dõi khi Facebook hỏi quyền.</td></tr>`;
    return;
  }
  const rows = serverPages.map((p) => ({
    ...p,
    ...(agg.get(p.id) ?? { count: 0, views: 0, likes: 0, comments: 0 }),
    gain: growth.gainByPage.get(p.id) ?? 0,
    meta: metaById.get(p.id) ?? {},
  }));
  rows.sort(byNum(pageSort));

  tbody.innerHTML = rows.map((p) => {
    const m = p.meta;
    const status = live.get(p.id) ?? (p.status === 'token_invalid' ? 'token_invalid' : m.status ?? 'never');
    const tip = status === 'throttled' && m.retryAt ? `${m.lastError || ''} (thử lại lúc ${fmtTime(m.retryAt)})` : m.lastError || '';
    const busy = live.has(p.id) || status === 'token_invalid';
    return `
    <tr class="clickable" data-id="${esc(p.id)}" data-name="${esc(p.name)}">
      <td><div class="page-cell">${p.picture ? `<img src="${esc(p.picture)}" alt="">` : ''}<span>${esc(p.name)}</span></div></td>
      <td><span class="badge ${esc(status)}" title="${esc(tip)}">${STATUS[status] || esc(status)}</span></td>
      <td class="num">${fmtNum(p.count)}</td>
      <td class="num">${fmtNum(p.views)}</td>
      <td class="num">${fmtGain(p.gain)}</td>
      <td class="num">${fmtNum(p.likes)}</td>
      <td class="num">${fmtNum(p.comments)}</td>
      <td>${fmtDate(m.lastScannedAt)}</td>
      <td><div class="actions">
        <button class="btn small detail">Chi tiết</button>
        <button class="btn small scan" data-id="${esc(p.id)}" ${busy ? 'disabled' : ''}>Quét ngay</button>
      </div></td>
    </tr>`;
  }).join('');
}

$('#pages thead').addEventListener('click', (e) => {
  const key = e.target.closest('th[data-sort]')?.dataset.sort;
  if (!key) return;
  pageSort = { key, dir: pageSort.key === key ? -pageSort.dir : -1 };
  renderPages();
});

$('#pages tbody').addEventListener('click', async (e) => {
  const btn = e.target.closest('button.scan');
  if (btn) {
    e.stopPropagation();
    const meta = await getMeta(btn.dataset.id);
    if (meta.status === 'throttled' && meta.retryAt > Date.now()) {
      return alert(`Page đang chờ hạn mức của Meta, sẽ tự quét lại lúc ${fmtTime(meta.retryAt)}.`);
    }
    if (meta.lastScannedAt && Date.now() - meta.lastScannedAt < MANUAL_COOLDOWN_MS) {
      return alert('Page vừa được cập nhật, vui lòng thử lại sau ít phút.');
    }
    enqueue(btn.dataset.id);
    return;
  }
  const row = e.target.closest('tr[data-id]');
  if (row) openPage(row.dataset.id, row.dataset.name);
});

$('#scan-all').onclick = async () => {
  let n = 0;
  for (const p of serverPages) {
    const m = await getMeta(p.id);
    const recent = m.lastScannedAt && Date.now() - m.lastScannedAt < MANUAL_COOLDOWN_MS;
    const waiting = m.status === 'throttled' && m.retryAt > Date.now();
    if (p.status !== 'token_invalid' && !recent && !waiting && enqueue(p.id)) n++;
  }
  alert(`Đã đưa ${n}/${serverPages.length} page vào hàng đợi. Các page vừa cập nhật, đang chờ hạn mức hoặc cần đăng nhập lại được bỏ qua.`);
};

// ----- Xuất / nhập dữ liệu -----
$('#export').onclick = async () => {
  const data = { app: 'reelview', version: 1, exportedAt: Date.now(), reels: await store.getAll('reels'), meta: await store.getAll('meta') };
  download(`reelview-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data), 'application/json');
};
$('#import').onclick = () => $('#import-file').click();
$('#import-file').onchange = async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'reelview' || !Array.isArray(data.reels)) throw new Error();
    await store.putMany('reels', data.reels);
    await store.putMany('meta', data.meta ?? []);
    alert(`Đã nhập ${data.reels.length} reels.`);
    renderPages();
  } catch {
    alert('File không hợp lệ.');
  }
};

// ----- Chi tiết 1 page: tăng trưởng + danh sách reels -----
function openPage(id, name) {
  currentPage = { id, name };
  $('#reels-title').textContent = name;
  $('#reels tbody').innerHTML = '<tr><td colspan="7" class="muted">Đang tải…</td></tr>';
  show('#reels-view');
  window.scrollTo(0, 0);
  renderPageDetail();
}

async function renderPageDetail() {
  if (!currentPage) return;
  const { id, name } = currentPage;
  const [pageReels, meta] = await Promise.all([store.reelsOf(id), store.get('meta', id)]);
  const growth = computeGrowth(pageReels, trackStartsOf(pageReels, meta ? [meta] : []), period);
  renderGrowth($('#growth-page'), {
    title: `Tăng trưởng lượt xem · ${esc(name)}`,
    data: growth,
    period,
    onPeriod: setPeriod,
  });
  reels = pageReels.map((r) => ({ ...r, gain: growth.gainByReel.get(r.id) ?? 0 }));
  renderReels();
}

function renderReels() {
  const tbody = $('#reels tbody');
  if (!reels.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="muted">Chưa có dữ liệu. Page có thể đang chờ quét.</td></tr>';
    return;
  }
  tbody.innerHTML = [...reels].sort(byNum(reelSort)).map((r) => `
    <tr>
      <td>${fmtDate(r.created_time)}</td>
      <td class="desc" title="${esc(r.description)}">${esc(r.description) || '<span class="muted">(không có mô tả)</span>'}</td>
      <td class="num">${fmtNum(r.views)}</td>
      <td class="num">${fmtGain(r.gain)}</td>
      <td class="num">${fmtNum(r.likes)}</td>
      <td class="num">${fmtNum(r.comments)}</td>
      <td>${r.permalink ? `<a href="${esc(r.permalink)}" target="_blank" rel="noopener">Xem</a>` : ''}</td>
    </tr>`).join('');
}

$('#reels thead').addEventListener('click', (e) => {
  const key = e.target.closest('th[data-sort]')?.dataset.sort;
  if (!key) return;
  reelSort = { key, dir: reelSort.key === key ? -reelSort.dir : -1 };
  renderReels();
});

$('#csv').onclick = () => {
  const label = PERIODS.find((p) => p.days === period)?.label ?? `${period} ngày`;
  const cell = (v) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`);
  const lines = [['Link', 'Mô tả', 'Ngày đăng', 'Thời lượng (s)', 'Lượt xem', `Tăng (${label})`, 'Lượt thích', 'Bình luận'].join(',')];
  for (const r of [...reels].sort(byNum(reelSort))) {
    lines.push([r.permalink, r.description, r.created_time && new Date(r.created_time).toISOString(),
      r.length, r.views, r.gain, r.likes, r.comments].map(cell).join(','));
  }
  download(`reels-${currentPage.name}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8'); // BOM cho Excel
};

$('#back').onclick = () => {
  currentPage = null;
  show('#dashboard');
  renderPages();
};

init();
