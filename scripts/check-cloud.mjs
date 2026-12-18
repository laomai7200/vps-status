#!/usr/bin/env node
/**
 * check-cloud.mjs — Out-of-Band Cloud Watchdog (chạy mỗi 5 phút trên GitHub Actions)
 * - Độc lập hoàn toàn với điện & mạng ở nhà (luôn chạy ngay cả khi cả PC Thùng lẫn Zf4 tắt nguồn)
 * - Chỉ kiểm tra các đầu công khai (0 bí mật, 0 dữ liệu khách hàng, 0 IP nội bộ)
 * - Nhận diện chính xác đang chạy trên PC Thùng (pc-thung), Zf4 5G (zf4-5g), hay CẢ 2 MẤT KẾT NỐI (both-down)
 * - Tự gửi cảnh báo Telegram khẩn cấp khi cả 2 cùng sập và báo lại khi online trở lại
 */
import fs from 'node:fs';
import path from 'node:path';

const STATUS_PATH = path.resolve('docs/status.json');
const MAX_HISTORY = 288; // 24 giờ (mỗi 5 phút = 12 điểm/giờ x 24)
const MAX_INCIDENTS = 25;

const TARGETS = [
  { id: 'web', name: 'Website Trên Tầng Mây', home: '01 · Trên Tầng Mây', url: 'https://trentangmay.com/api/health', fallbackUrl: 'https://trentangmay.com/', parseJson: true, core: true },
  { id: 'power', name: 'Điện & Mặt trời', home: '01 · Trên Tầng Mây', url: 'https://dien.trentangmay.com/api/health', fallbackUrl: 'https://dien.trentangmay.com/', parseJson: true, core: true },
  { id: 'zalo01', name: 'Cầu nối Zalo #01', home: '01 · Trên Tầng Mây', url: 'https://trentangmay.com/api/muse-zalo/ping', accept401: true, core: true },
  { id: 'zalo02', name: 'Cầu nối Zalo #02 (Bản Mây)', home: '02 · Đối tác #02', url: 'https://banmay-zalo.trentangmay.com/api/muse-zalo/health', parseJson: true, core: false },
  { id: 'booking', name: 'App Booking (Cloud Vercel)', home: 'Cloud Độc Lập', url: 'https://homestay-booking-beta.vercel.app/', external: true, core: false },
];

async function probeTarget(t) {
  const t0 = Date.now();
  try {
    const res = await fetch(t.url, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
    const ms = Date.now() - t0;
    const ok = t.accept401 ? (res.status >= 200 && res.status < 500) : (res.status >= 200 && res.status < 400);
    let node = null;
    if (ok && t.parseJson) {
      try {
        const j = await res.json();
        if (j && typeof j.node === 'string') node = j.node;
      } catch {}
    }
    if (!ok && t.fallbackUrl) {
      const f0 = Date.now();
      const fres = await fetch(t.fallbackUrl, { signal: AbortSignal.timeout(10_000), redirect: 'manual' });
      const fok = fres.status >= 200 && fres.status < 400;
      return { id: t.id, name: t.name, home: t.home, ok: fok, status: fres.status, ms: Date.now() - f0, node: fok ? 'unknown' : null, external: Boolean(t.external) };
    }
    return { id: t.id, name: t.name, home: t.home, ok, status: res.status, ms, node, external: Boolean(t.external) };
  } catch (err) {
    return { id: t.id, name: t.name, home: t.home, ok: false, status: 0, ms: Date.now() - t0, node: null, error: err.name === 'TimeoutError' ? 'Timeout' : 'Mất kết nối', external: Boolean(t.external) };
  }
}

async function sendTelegram(text) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 3500) }),
      signal: AbortSignal.timeout(10_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function readPrev() {
  try {
    if (fs.existsSync(STATUS_PATH)) return JSON.parse(fs.readFileSync(STATUS_PATH, 'utf8'));
  } catch {}
  return { mode: 'unknown', history: [], incidents: [] };
}

function vnTime(iso) {
  return new Date(iso).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

async function main() {
  const prev = readPrev();
  const nowIso = new Date().toISOString();
  const services = await Promise.all(TARGETS.map(probeTarget));
  const byId = Object.fromEntries(services.map(s => [s.id, s]));

  const coreUp = [byId.web, byId.power, byId.zalo01].filter(s => s && s.ok).length;
  const detectedNode = byId.web?.node || byId.power?.node || byId.zalo02?.node || null;

  let mode = 'both-down';
  if (coreUp === 0 && !byId.zalo02?.ok) {
    mode = 'both-down';
  } else if (detectedNode === 'zf4-5g') {
    mode = coreUp === 3 ? 'zf4-failover' : 'degraded';
  } else if (detectedNode === 'pc-thung') {
    mode = coreUp === 3 ? 'pc-primary' : 'degraded';
  } else if (coreUp === 3) {
    mode = 'pc-primary';
  } else {
    mode = 'degraded';
  }

  const prevMode = prev.mode || 'unknown';
  const incidents = Array.isArray(prev.incidents) ? [...prev.incidents] : [];
  const history = Array.isArray(prev.history) ? [...prev.history] : [];

  history.push({
    at: nowIso,
    mode,
    node: detectedNode || 'offline',
    webMs: byId.web?.ok ? byId.web.ms : null,
    coreUp,
  });
  while (history.length > MAX_HISTORY) history.shift();

  const labelOf = (m) => {
    if (m === 'pc-primary') return 'PC Thùng (Chính)';
    if (m === 'zf4-failover') return 'Zf4 Dự phòng (4G/5G)';
    if (m === 'both-down') return 'MẤT KẾT NỐI CẢ PC & ZF4';
    return 'Cảnh báo một phần';
  };

  if (prevMode !== mode && prevMode !== 'unknown') {
    incidents.unshift({
      at: nowIso,
      from: prevMode,
      to: mode,
      message: `Chuyển trạng thái: ${labelOf(prevMode)} → ${labelOf(mode)}`,
    });
    while (incidents.length > MAX_INCIDENTS) incidents.pop();
  } else if (incidents.length === 0) {
    incidents.unshift({
      at: nowIso,
      from: 'init',
      to: mode,
      message: `Khởi tạo Cloud Watchdog — hiện đang chạy trên ${labelOf(mode)}`,
    });
  }

  // Cảnh báo Telegram KHẨN CẤP TỪ ĐÁM MÂY khi CẢ PC LẪN ZF4 CÙNG SẬP (chống spam: chỉ gửi khi chuyển trạng thái hoặc nhắc sau 30 phút)
  const lastAlertAt = prev.lastDownAlertAt ? Date.parse(prev.lastDownAlertAt) : 0;
  let lastDownAlertAt = prev.lastDownAlertAt || null;

  if (mode === 'both-down') {
    const shouldAlert = prevMode !== 'both-down' || (Date.now() - lastAlertAt >= 30 * 60_000);
    if (shouldAlert) {
      const sent = await sendTelegram(
        `🆘 [CLOUD WATCHDOG · KHẨN CẤP]\n` +
        `CẢ PC THÙNG LẪN ZF4 5G ĐỀU KHÔNG PHẢN HỒI (${vnTime(nowIso)})!\n` +
        `• Website: HTTP ${byId.web?.status || 'ERR'}\n` +
        `• Điện Mặt Trời: HTTP ${byId.power?.status || 'ERR'}\n` +
        `• Zalo #01: HTTP ${byId.zalo01?.status || 'ERR'}\n` +
        `• Zalo #02 Bản Mây: HTTP ${byId.zalo02?.status || 'ERR'}\n` +
        `• App Booking (Cloud): ${byId.booking?.ok ? 'Vẫn XANH' : 'Lỗi'}\n` +
        `👉 Theo dõi 24/24: https://laomai7200.github.io/vps-status/`
      );
      if (sent) lastDownAlertAt = nowIso;
    }
  } else if (prevMode === 'both-down' && (mode === 'pc-primary' || mode === 'zf4-failover')) {
    await sendTelegram(
      `✅ [CLOUD WATCHDOG · ĐÃ ONLINE TRỞ LẠI]\n` +
      `Hệ thống đã hoạt động trở lại trên ${labelOf(mode)} lúc ${vnTime(nowIso)}!\n` +
      `👉 https://laomai7200.github.io/vps-status/`
    );
    lastDownAlertAt = null;
  }

  const upPoints = history.filter(h => h.mode === 'pc-primary' || h.mode === 'zf4-failover').length;
  const uptime24hPct = history.length ? Number(((upPoints / history.length) * 100).toFixed(2)) : 100;

  const out = {
    checkedAt: nowIso,
    mode,
    activeNode: detectedNode || 'offline',
    uptime24hPct,
    lastPcSeenAt: detectedNode === 'pc-thung' ? nowIso : (prev.lastPcSeenAt || null),
    lastZf4SeenAt: detectedNode === 'zf4-5g' ? nowIso : (prev.lastZf4SeenAt || null),
    lastDownAlertAt,
    services,
    incidents,
    history,
  };

  fs.mkdirSync(path.dirname(STATUS_PATH), { recursive: true });
  fs.writeFileSync(STATUS_PATH, JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`CLOUD_CHECK_DONE mode=${mode} node=${detectedNode || 'offline'} coreUp=${coreUp}/3 uptime24h=${uptime24hPct}%`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
