// ===================== Tăng trưởng lượt xem =====================
// Tính từ lịch sử số liệu mỗi reel (reel.history: [{ ts, views, likes, comments }], mỗi ngày 1 mốc).
const DAY_MS = 86400_000;
const PERIODS = [
  { days: 1, label: 'Hôm nay' },
  { days: 3, label: '3 ngày' },
  { days: 7, label: '7 ngày' },
  { days: 30, label: '30 ngày' },
  { days: 90, label: '90 ngày' },
];

function startOfDay(t) {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Thời điểm bắt đầu theo dõi mỗi page. Reel đăng TRƯỚC mốc này: lượt xem cũ không tính là "tăng"
 * (tránh lần quét đầu tiên cộng dồn cả lượt xem trọn đời vào 1 ngày).
 */
function trackStartsOf(reels, metas) {
  const out = new Map();
  const fromMeta = new Set();
  for (const m of metas) {
    if (m.firstScannedAt) {
      out.set(m.id, m.firstScannedAt);
      fromMeta.add(m.id);
    }
  }
  // Dữ liệu cũ chưa có firstScannedAt: lấy mốc lịch sử sớm nhất của page
  for (const r of reels) {
    if (fromMeta.has(r.page_id)) continue;
    const t = r.history?.[0]?.ts;
    if (t != null) out.set(r.page_id, Math.min(out.get(r.page_id) ?? Infinity, t));
  }
  return out;
}

/** Lượt xem của 1 reel tại các mốc thời gian `times` (tăng dần) */
function viewsAtTimes(r, times, trackStart) {
  const h = r.history?.length ? r.history : [{ ts: r.updated_at ?? 0, views: r.views }];
  const out = [];
  let i = 0;
  let cur = null;
  for (const t of times) {
    while (i < h.length && h[i].ts <= t) {
      cur = h[i].views ?? cur;
      i++;
    }
    if (i === 0) {
      // Trước lần quét đầu tiên của reel: reel mới đăng sau khi bắt đầu theo dõi thì tính từ 0,
      // reel có từ trước thì coi như chưa tăng.
      out.push(r.created_time >= (trackStart ?? 0) ? 0 : h[0].views ?? 0);
    } else out.push(cur ?? 0);
  }
  return out;
}

const pad2 = (n) => String(n).padStart(2, '0');
const ymd = (t) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

/**
 * Lượt xem theo ngày cho biểu đồ và các kỳ.
 *  - Mỗi page: ưu tiên số liệu theo ngày của Facebook (daily: Map pageId -> { 'YYYY-MM-DD': views }).
 *  - Ngày Facebook chưa có số (hôm nay, vì Facebook chỉ trả ngày đã kết thúc) hoặc page không có
 *    số liệu theo ngày: dùng lượt xem tăng tính từ các lần đồng bộ (lịch sử từng reel).
 *  - Cột "+ Trong kỳ" của từng reel luôn tính từ các lần đồng bộ (Facebook không có số theo ngày cho reel).
 *
 * @returns {{ days: {start:number, gain:number, inPeriod:boolean}[], periodGain:number,
 *   periodViews:number, newReels:number, gainByReel:Map, gainByPage:Map, hasDaily:boolean }}
 */
function computeGrowth(reels, trackStarts, periodDays, { daily = new Map(), pageIds = null } = {}) {
  const now = Date.now();
  const today = startOfDay(now);
  const chartDays = Math.max(periodDays, 7);
  const chartStart = today - (chartDays - 1) * DAY_MS;
  const times = [];
  for (let k = 0; k < chartDays; k++) times.push(chartStart + k * DAY_MS);
  times.push(now);
  const pIdx = chartDays - periodDays;
  const periodStart = times[pIdx];
  const zeros = () => new Array(chartDays).fill(0);

  // 1) Lượt xem tăng theo ngày tính từ lịch sử đồng bộ, gom theo page
  const snapByPage = new Map();
  const gainByReel = new Map();
  let newReels = 0;
  let periodViews = 0; // tổng lượt xem của các reel đăng trong kỳ
  for (const r of reels) {
    const v = viewsAtTimes(r, times, trackStarts.get(r.page_id));
    const pg = snapByPage.get(r.page_id) ?? zeros();
    for (let k = 0; k < chartDays; k++) pg[k] += v[k + 1] - v[k];
    snapByPage.set(r.page_id, pg);
    gainByReel.set(r.id, v[chartDays] - v[pIdx]);
    if (r.created_time >= periodStart) {
      newReels++;
      periodViews += r.views ?? 0;
    }
  }

  // 2) Ghép với số liệu theo ngày của Facebook
  const keys = times.slice(0, chartDays).map(ymd);
  const pages = pageIds ?? new Set([...snapByPage.keys(), ...daily.keys()]);
  const gains = zeros();
  const gainByPage = new Map();
  for (const pid of pages) {
    const d = daily.get(pid);
    const snap = snapByPage.get(pid) ?? zeros();
    let sum = 0;
    for (let k = 0; k < chartDays; k++) {
      const val = d && keys[k] in d ? d[keys[k]] : snap[k];
      gains[k] += val;
      if (k >= pIdx) sum += val;
    }
    gainByPage.set(pid, sum);
  }

  return {
    days: gains.map((gain, k) => ({ start: times[k], gain, inPeriod: k >= pIdx })),
    periodGain: gains.slice(pIdx).reduce((a, b) => a + b, 0),
    periodViews,
    newReels,
    gainByReel,
    gainByPage,
    hasDaily: [...pages].some((p) => daily.has(p)),
  };
}

// ---------- Hiển thị ----------
const nfG = new Intl.NumberFormat('vi-VN');
const signed = (n) => (n > 0 ? '+' : '') + nfG.format(n);
// Nhãn trục: cùng một kiểu cho cả trục, theo giá trị lớn nhất (0 / 3.000 / 6.000 hoặc 0 / 3K / 6K)
function axisLabel(v, max) {
  if (v === 0) return '0';
  if (max >= 1e6) return +(v / 1e6).toFixed(1) + 'M';
  if (max >= 1e4) return +(v / 1e3).toFixed(1) + 'K';
  return nfG.format(v);
}
function niceCeil(v) {
  if (v <= 0) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.6, 2, 2.4, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
const dayLabel = (t) => { const d = new Date(t); return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`; };
const dayLong = (t) => new Date(t).toLocaleDateString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });

/**
 * Vẽ khung tăng trưởng vào `el`.
 * opts: { title, data (kết quả computeGrowth), period, onPeriod(days) }
 */
function renderGrowth(el, { title, data, period, onPeriod }) {
  const periodLabel = PERIODS.find((p) => p.days === period)?.label ?? `${period} ngày`;
  const showTable = el.dataset.table === '1';
  el.innerHTML = `
    <div class="growth-head">
      <h3>${title}</h3>
      <div class="seg" role="group" aria-label="Chọn khoảng thời gian">
        ${PERIODS.map((p) => `<button data-days="${p.days}" class="${p.days === period ? 'on' : ''}">${p.label}</button>`).join('')}
      </div>
    </div>
    <div class="tiles">
      <div class="tile hero"><div class="label">Lượt xem · ${periodLabel.toLowerCase()}</div><div class="value">${nfG.format(data.periodGain)}</div></div>
      <div class="tile"><div class="label" title="Tổng lượt xem của các reel đăng trong kỳ">Tổng lượt xem · reels đăng ${period === 1 ? "hôm nay" : "trong " + periodLabel}</div><div class="value">${nfG.format(data.periodViews)}</div></div>
      <div class="tile"><div class="label">Reels mới · ${periodLabel.toLowerCase()}</div><div class="value">${nfG.format(data.newReels)}</div></div>
    </div>
    <div class="chart-wrap" ${showTable ? 'hidden' : ''}></div>
    ${showTable ? tableHtml(data.days) : ''}
    <div class="growth-foot">
      <span class="note">${data.hasDaily
        ? 'Lượt xem video (gồm reels) mỗi ngày theo số liệu của Facebook. Facebook chỉ có số của ngày đã kết thúc, nên số hôm nay tính từ các lần đồng bộ trong ngày.'
        : 'Lượt xem tăng mỗi ngày, tính từ các lần đồng bộ.'}</span>
      <button class="linkbtn toggle">${showTable ? 'Xem biểu đồ' : 'Xem dạng bảng'}</button>
    </div>`;

  el.querySelectorAll('.seg button').forEach((b) => (b.onclick = () => onPeriod(Number(b.dataset.days))));
  el.querySelector('.toggle').onclick = () => {
    el.dataset.table = showTable ? '' : '1';
    renderGrowth(el, { title, data, period, onPeriod });
  };
  if (showTable) return;
  const wrap = el.querySelector('.chart-wrap');
  if (data.days.every((d) => d.gain <= 0)) {
    wrap.innerHTML = '<div class="chart-empty">Chưa có số liệu lượt xem trong khoảng này. Bấm "Đồng bộ dữ liệu" để tải số liệu theo ngày từ Facebook.</div>';
    return;
  }
  drawChart(wrap, data.days);
}

function tableHtml(days) {
  return `<table><thead><tr><th>Ngày</th><th class="num">Lượt xem</th></tr></thead><tbody>
    ${[...days].reverse().map((d) => `<tr><td>${dayLong(d.start)}</td><td class="num">${nfG.format(d.gain)}</td></tr>`).join('')}
  </tbody></table>`;
}

function drawChart(wrap, days) {
  const W = wrap.clientWidth || 800;
  const H = 200;
  const m = { l: 48, r: 8, t: 12, b: 24 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;
  const n = days.length;
  const max = niceCeil(Math.max(0, ...days.map((d) => d.gain)));
  const y = (v) => m.t + ph - (Math.max(0, v) / max) * ph;
  const band = pw / n;
  const bw = Math.max(2, Math.min(24, band - 2)); // tối đa 24px, chừa khe 2px giữa các cột
  const every = Math.ceil(n / Math.max(1, Math.floor(pw / 48)));

  let svg = '';
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    const yy = Math.round(y(v)) + 0.5;
    svg += `<line class="${i ? 'grid' : 'base'}" x1="${m.l}" x2="${W - m.r}" y1="${yy}" y2="${yy}"/>`;
    svg += `<text class="axis" x="${m.l - 8}" y="${yy + 4}" text-anchor="end">${axisLabel(v, max)}</text>`;
  }
  days.forEach((d, i) => {
    const cx = m.l + band * i + band / 2;
    svg += `<rect class="band" data-i="${i}" x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ph}"/>`;
    if (d.gain > 0) {
      const x = cx - bw / 2;
      const top = y(d.gain);
      const base = m.t + ph;
      const r = Math.min(4, base - top, bw / 2);
      svg += `<path class="bar" ${d.inPeriod ? '' : 'fill-opacity="0.35"'} pointer-events="none" d="M${x},${base} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${base} Z"/>`;
    }
    if ((n - 1 - i) % every === 0) {
      svg += `<text class="axis" x="${cx}" y="${H - 6}" text-anchor="middle">${dayLabel(d.start)}</text>`;
    }
  });

  wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="Biểu đồ lượt xem mỗi ngày">${svg}</svg><div class="tooltip" hidden></div>`;

  const tip = wrap.querySelector('.tooltip');
  let hovered = null;
  wrap.querySelector('svg').addEventListener('mousemove', (e) => {
    const rect = e.target.closest('rect.band');
    if (!rect) return;
    hovered?.classList.remove('hover');
    hovered = rect;
    rect.classList.add('hover');
    const d = days[rect.dataset.i];
    const cx = m.l + band * Number(rect.dataset.i) + band / 2;
    tip.innerHTML = `${dayLong(d.start)}<br><b>${nfG.format(d.gain)}</b> lượt xem`;
    tip.style.left = `${Math.min(Math.max(cx, 90), W - 90)}px`;
    tip.style.top = `${y(Math.max(d.gain, 0))}px`;
    tip.hidden = false;
  });
  wrap.querySelector('svg').addEventListener('mouseleave', () => {
    hovered?.classList.remove('hover');
    tip.hidden = true;
  });
}
