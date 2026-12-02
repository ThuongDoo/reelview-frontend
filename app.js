// ===================== Cấu hình =====================
// Mỗi lần quét cập nhật N reels mới nhất (25 reels/lượt gọi -> 100 reels = 4 lượt gọi/page),
// để lượt xem tăng của cả reels cũ cũng được ghi lại cho biểu đồ tăng trưởng.
const MAX_REELS_PER_SCAN = 100;
const CONCURRENCY = 2; // số page quét song song từ trình duyệt này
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
      const r = indexedDB.open('reelview', 2);
      r.onupgradeneeded = (e) => {
        const db = r.result;
        if (e.oldVersion < 1) {
          db.createObjectStore('reels', { keyPath: 'id' }).createIndex('page_id', 'page_id');
          db.createObjectStore('meta', { keyPath: 'id' }); // trạng thái quét của từng page
        }
        if (e.oldVersion < 2) {
          db.createObjectStore('daily', { keyPath: 'id' }); // lượt xem theo ngày của page: { id, days: { 'YYYY-MM-DD': n } }
        }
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
          // Cùng ngày -> ghi đè mốc cuối (mỗi ngày 1 mốc). Riêng mốc ĐẦU TIÊN luôn được giữ làm mốc gốc,
          // nếu không lượt xem tăng trong ngày đầu theo dõi sẽ luôn bằng 0.
          if (history.length > 1 && new Date(last.ts).toDateString() === new Date(ts).toDateString()) {
            history[history.length - 1] = point;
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
let syncState = { lastSyncAt: null, nextSyncAt: null, cooldownMs: 30 * 60_000 };
const live = new Map(); // pageId -> 'queued' | 'scanning' (trong lần đồng bộ đang chạy)
const queue = [];
let active = 0;
let syncTotal = 0;
let syncDone = 0;

async function getMeta(id) {
  return (await store.get('meta', id)) ?? { id };
}

function enqueue(id) {
  if (live.has(id)) return false;
  live.set(id, 'queued');
  queue.push(id);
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
        syncDone++;
        live.delete(id);
        pump();
        scheduleRender();
        updateSyncButton();
      });
  }
}

/** Dừng các page còn chờ trong lần đồng bộ này (vd phiên đồng bộ hết hạn) */
function stopSync() {
  for (const id of queue.splice(0)) live.delete(id);
}

/** Quét 1 page: gọi backend từng lô 25 reels, lưu vào IndexedDB */
async function scanPage(id) {
  const meta = await getMeta(id);
  meta.firstScannedAt ??= Date.now(); // mốc bắt đầu theo dõi, dùng cho tính tăng trưởng
  let after = null;
  let count = 0;
  const fail = (status, error) => store.put('meta', { ...meta, status, lastError: error });

  try {
    // 1) Lượt xem theo ngày của page (Facebook có sẵn lịch sử 90 ngày)
    {
      const { status, ok, body } = await api(`/api/pages/${id}/daily`, { method: 'POST', body: '{}' });
      if (status === 403 && body.code === 'sync_required') {
        stopSync();
        return showError(body.error);
      }
      if (status === 409) {
        const p = serverPages.find((x) => x.id === id);
        if (p) p.status = 'token_invalid';
        return fail('token_invalid', body.error);
      }
      if (ok) {
        const prev = (await store.get('daily', id)) ?? { id, days: {} };
        for (const d of body.days) prev.days[d.date] = d.views;
        await store.put('daily', { ...prev, metric: body.metric, updatedAt: Date.now() });
      }
      // Lỗi khác (vd page không có Insights) không chặn việc lấy reels
    }

    // 2) Danh sách reels
    do {
      const { status, ok, body } = await api(`/api/pages/${id}/reels`, {
        method: 'POST',
        body: JSON.stringify({ after }),
      });
      if (status === 403 && body.code === 'sync_required') {
        stopSync();
        return showError(body.error);
      }
      if (status === 429) {
        const when = body.retryAt ? ` (hết giới hạn lúc ${fmtTime(body.retryAt)})` : '';
        return fail('throttled', body.error + when);
      }
      if (status === 409) {
        const p = serverPages.find((x) => x.id === id);
        if (p) p.status = 'token_invalid';
        return fail('token_invalid', body.error);
      }
      if (!ok) return fail('error', body.error || `Lỗi ${status}`);

      await store.saveReels(id, body.reels);
      count += body.reels.length;
      after = body.after;
      scheduleRender();

      // Dữ liệu lô này vẫn hợp lệ nhưng page gần chạm hạn mức Meta -> dừng page này
      if (body.throttledUntil) {
        await store.put('meta', { ...meta, status: 'throttled', lastScannedAt: Date.now(),
          lastError: `Gần chạm hạn mức Meta, chỉ lấy được một phần. Đồng bộ lại sau ${fmtTime(body.throttledUntil)}` });
        return;
      }
    } while (after && count < MAX_REELS_PER_SCAN);

    await store.put('meta', { ...meta, status: 'ok', lastScannedAt: Date.now(), lastError: null });
  } catch (e) {
    if (e.unauth) return location.reload();
    await fail('error', 'Không kết nối được máy chủ');
  }
}

/** Người dùng bấm "Đồng bộ dữ liệu": server kiểm tra giới hạn 30 phút rồi mới cho quét */
async function startSync() {
  if (live.size) return;
  $('#sync').disabled = true;
  try {
    const { status, ok, body } = await api('/api/sync', { method: 'POST' });
    if (status === 429) {
      syncState = body;
      return alert(`${body.error}. Bạn có thể đồng bộ lại lúc ${fmtTime(body.nextSyncAt)}.`);
    }
    if (!ok) return alert(body.error || 'Không bắt đầu được đồng bộ');
    syncState = body;
    showError('');
    syncTotal = 0;
    syncDone = 0;
    for (const p of serverPages) {
      if (p.status === 'token_invalid') continue;
      if (p.throttled_until > Date.now()) {
        const meta = await getMeta(p.id);
        await store.put('meta', { ...meta, status: 'throttled', lastError: `Đang chờ hạn mức Meta tới ${fmtTime(p.throttled_until)}` });
        continue;
      }
      if (enqueue(p.id)) syncTotal++;
    }
    pump();
    scheduleRender();
  } catch (e) {
    if (e.unauth) return location.reload();
    alert('Không kết nối được máy chủ');
  } finally {
    updateSyncButton();
  }
}

function updateSyncButton() {
  const btn = $('#sync');
  if (!btn) return;
  if (live.size) {
    btn.disabled = true;
    btn.textContent = `Đang đồng bộ… ${syncDone}/${syncTotal}`;
    return;
  }
  const wait = (syncState.nextSyncAt ?? 0) - Date.now();
  if (wait > 0) {
    const mm = Math.floor(wait / 60_000);
    const ss = String(Math.floor((wait % 60_000) / 1000)).padStart(2, '0');
    btn.disabled = true;
    btn.textContent = `Đồng bộ lại sau ${mm}:${ss}`;
  } else {
    btn.disabled = false;
    btn.textContent = 'Đồng bộ dữ liệu';
  }
}

window.addEventListener('beforeunload', (e) => {
  if (live.size) e.preventDefault(); // cảnh báo khi rời trang lúc đang đồng bộ
});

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
    const { user, server, sync } = body;
    syncState = sync;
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
    updateSyncButton();
    setInterval(updateSyncButton, 1000);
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
  const [allReels, metas, dailies] = await Promise.all([store.getAll('reels'), store.getAll('meta'), store.getAll('daily')]);
  const myIds = new Set(serverPages.map((p) => p.id));
  const mine = allReels.filter((r) => myIds.has(r.page_id));
  const metaById = new Map(metas.map((m) => [m.id, m]));
  const daily = new Map(dailies.filter((d) => myIds.has(d.id)).map((d) => [d.id, d.days]));
  const growth = computeGrowth(mine, trackStartsOf(mine, metas), period, { daily, pageIds: myIds });

  renderGrowth($('#growth-all'), {
    title: 'Lượt xem · tất cả page',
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
  const cooldownMin = Math.round(syncState.cooldownMs / 60_000);
  $('#status-note').textContent = live.size
    ? `Đang đồng bộ: ${scanning} page đang quét, ${live.size - scanning} page chờ. Giữ tab này mở cho tới khi xong.`
    : `Bấm "Đồng bộ dữ liệu" để cập nhật số liệu mới nhất. ${cooldownMin > 0 ? `Mỗi lần đồng bộ cách nhau ít nhất ${cooldownMin} phút.` : "(Chế độ dev: không có thời gian chờ giữa các lần đồng bộ.)"}` +
      (syncState.lastSyncAt ? ` Lần gần nhất: ${fmtDate(syncState.lastSyncAt)}.` : '');

  const tbody = $('#pages tbody');
  if (!serverPages.length) {
    tbody.innerHTML = `<tr><td colspan="9" class="muted">Không có page nào. Hãy bấm "Cập nhật danh sách page" và chọn các page cần theo dõi khi Facebook hỏi quyền.</td></tr>`;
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
    const tip = m.lastError || '';
    return `
    <tr class="clickable" data-id="${esc(p.id)}" data-name="${esc(p.name)}">
      <td><div class="page-cell">${p.picture ? `<img src="${esc(p.picture)}" alt="">` : ''}<span>${esc(p.name)}</span></div></td>
      <td><span class="badge ${esc(status)}" title="${esc(tip)}">${STATUS[status] || esc(status)}</span></td>
      <td class="num">${fmtNum(p.count)}</td>
      <td class="num">${fmtNum(p.views)}</td>
      <td class="num">${fmtNum(p.gain)}</td>
      <td class="num">${fmtNum(p.likes)}</td>
      <td class="num">${fmtNum(p.comments)}</td>
      <td>${fmtDate(m.lastScannedAt)}</td>
      <td><div class="actions">
        <button class="btn small detail">Chi tiết</button>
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
  const row = e.target.closest('tr[data-id]');
  if (row) openPage(row.dataset.id, row.dataset.name);
});

$('#sync').onclick = startSync;

// ----- Xuất / nhập dữ liệu -----
$('#export').onclick = async () => {
  const data = { app: 'reelview', version: 2, exportedAt: Date.now(), reels: await store.getAll('reels'), meta: await store.getAll('meta'), daily: await store.getAll('daily') };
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
    await store.putMany('daily', data.daily ?? []);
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
  const [pageReels, meta, d] = await Promise.all([store.reelsOf(id), store.get('meta', id), store.get('daily', id)]);
  const growth = computeGrowth(pageReels, trackStartsOf(pageReels, meta ? [meta] : []), period, {
    daily: d ? new Map([[id, d.days]]) : new Map(),
    pageIds: new Set([id]),
  });
  renderGrowth($('#growth-page'), {
    title: `Lượt xem · ${esc(name)}`,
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
