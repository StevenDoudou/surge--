// ipx.al IP 健康面板 · Surge 面板脚本
// 由 Egern 通用脚本 ipx-widget.js (v18) 改写: 数据逻辑照搬, 仅把 UI 从富视图树改成 Surge 面板纯文本,
// 并把 Egern API 换成 Surge API ($httpClient / $persistentStore / $done)。
// 数据来源:
//   报告: https://ipx.al/api/report/self (当前出口) 或 /api/report/<IP>
//   AI 检测: 与 ipx.al/ai 网页版同款 — 直接请求每家 AI 服务的 /cdn-cgi/trace,
//           读出它们看到的出口 IP 与国家, 再对照不服务地区名单
//           (Gemini 没有 trace 接口, 用 ipinfo.io 按地区推断, 标“推断”)
//   流媒体: 与 ipx.al/stream 网页版同款 — 直接请求各家 favicon 测连通 (6 秒超时),
//           地区按国际出口推断, Crunchyroll / 巴哈姆特动画疯有出口回显接口, 读到的地区标“实测”
// 注意: 网页版检测只能确认连通与出口地区, Netflix 完整解锁还是仅自制剧,
//       需要在服务器上跑 bash <(curl -sL ipx.al/stream.sh) 实测, 面板也一样。
//
// 参数 (面板 argument, 全部可选):
//   POLICY          - 保留兼容; Surge 的 $httpClient 按 Surge 自身分流规则走, 不能像 Egern 那样按请求指定策略组
//   IP              - 指定查某个 IP, 如 149.7.2.120; 留空 = 查当前出口 IP
//   MASK_IP         - "true" (默认) 遮住 IP 中间段, "false" 显示完整 IP
//   REFRESH_MINUTES - 刷新间隔(分钟), 由面板 update-interval 控制, 脚本内不使用
//   LABEL           - 显示在更新行, 默认 "IPX"

// ---------- 参数 ----------
const _args = {};
try {
  const raw = (typeof $argument !== 'undefined' && $argument) ? String($argument) : '';
  raw.split('&').forEach((kv) => {
    const i = kv.indexOf('=');
    if (i > 0) {
      try { _args[decodeURIComponent(kv.slice(0, i))] = decodeURIComponent(kv.slice(i + 1)); } catch (e) {}
    }
  });
} catch (e) {}
const POLICY = (_args.POLICY || '').trim(); // 保留兼容, Surge 下不用于指定策略
const FIXED_IP = (_args.IP || '').trim();
const MASK_IP = (_args.MASK_IP || 'true') !== 'false';
const LABEL = (_args.LABEL || 'IPX').trim() || 'IPX';

const CACHE_KEY = 'ipx-full';

// ---------- 常量 (照搬原脚本) ----------
const COUNTRY = {
  US: '美国', CN: '中国', HK: '香港', TW: '台湾', JP: '日本', KR: '韩国',
  SG: '新加坡', GB: '英国', DE: '德国', FR: '法国', NL: '荷兰', AU: '澳大利亚',
  CA: '加拿大', RU: '俄罗斯', IN: '印度', BR: '巴西', ID: '印度尼西亚',
  MY: '马来西亚', TH: '泰国', VN: '越南', PH: '菲律宾', IT: '意大利',
  ES: '西班牙', SE: '瑞典', CH: '瑞士', NO: '挪威', FI: '芬兰', DK: '丹麦',
  PL: '波兰', TR: '土耳其', AE: '阿联酋', IL: '以色列', NZ: '新西兰',
  MX: '墨西哥', AR: '阿根廷', CL: '智利', ZA: '南非', EG: '埃及',
  UA: '乌克兰', IE: '爱尔兰', AT: '奥地利', BE: '比利时', CZ: '捷克',
  PT: '葡萄牙', GR: '希腊',
};
const TYPE_LABEL = { hosting: '机房/云', residential: '家宽', mobile: '移动', corporate: '企业', unknown: '未知类型' };
const NATIVE_LABEL = { native: '原生', broadcast: '广播', unknown: '未知' };

// ---------- 工具 ----------
function flag(cc) {
  if (!cc || cc.length !== 2) return '';
  return String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
function mask(ip) {
  if (!MASK_IP || !ip) return ip || '—';
  if (ip.includes(':')) {
    const p = ip.split(':').filter(Boolean);
    return p.length > 1 ? p[0] + '::' + p[p.length - 1] : ip;
  }
  const p = ip.split('.');
  return p.length === 4 ? p[0] + '.***.***.' + p[3] : ip;
}
// 更新时间 "12-09 19:14" (本地时间, 静态文字)
function fmtUpdate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// ---------- HTTP (Surge $httpClient, 带超时) ----------
// 返回 { status, data } 或 null (网络错误 / 超时 / 无响应)
function httpRaw(url, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(null); }
    }, timeoutMs);
    $httpClient.get(url, (error, response, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error || !response) { resolve(null); return; }
      const st = response.status || response.statusCode || 0;
      resolve({ status: st, data: data });
    });
  });
}

// ---------- 检测: AI (ipx.al/ai 同款, 照搬原脚本) ----------
// 每项: {name, short, status: ok|blocked|unreachable|inferred-ok|inferred-blocked|unknown, ip, loc}
const AI_SERVICES = [
  { name: 'ChatGPT', short: 'GPT', url: 'https://chatgpt.com/cdn-cgi/trace', provider: 'openai' },
  { name: 'OpenAI API', short: 'OpenAI', url: 'https://api.openai.com/cdn-cgi/trace', provider: 'openai' },
  { name: 'Claude', short: 'Claude', url: 'https://claude.ai/cdn-cgi/trace', provider: 'anthropic' },
  { name: 'Anthropic API', short: 'Anthropic', url: 'https://api.anthropic.com/cdn-cgi/trace', provider: 'anthropic' },
  { name: 'Grok', short: 'Grok', url: 'https://grok.com/cdn-cgi/trace', provider: 'xai' },
  { name: 'Perplexity', short: 'Pplx', url: 'https://www.perplexity.ai/cdn-cgi/trace', provider: 'perplexity' },
  { name: 'Poe', short: 'Poe', url: 'https://poe.com/cdn-cgi/trace', provider: 'poe' },
  { name: 'Gemini', short: 'Gemini', url: 'ipinfo', provider: 'google' },
];
const AI_BLOCKED = {
  openai: ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU'],
  anthropic: ['CN', 'HK', 'MO', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU'],
  xai: ['CN', 'RU', 'IR', 'KP', 'SY', 'CU'],
  perplexity: ['CN', 'RU', 'IR', 'KP', 'SY', 'CU'],
  poe: ['CN', 'RU', 'IR', 'KP', 'SY', 'CU'],
  google: ['CN', 'RU', 'BY', 'IR', 'KP', 'SY', 'CU'],
};
function parseTrace(text) {
  const o = {};
  String(text || '').split('\n').forEach((l) => {
    const i = l.indexOf('=');
    if (i > 0) o[l.slice(0, i)] = l.slice(i + 1);
  });
  return o.ip ? o : null;
}
async function traceOne(url) {
  const r = await httpRaw(url, 4000);
  if (!r || r.status < 200 || r.status >= 400) return null;
  return parseTrace(r.data);
}
async function checkAI() {
  const jobs = AI_SERVICES.map(async (s) => {
    if (s.url === 'ipinfo') {
      try {
        const r = await httpRaw('https://ipinfo.io/json', 4000);
        let j = null;
        try { j = r ? JSON.parse(r.data) : null; } catch (e) { j = null; }
        if (!j || !j.ip || !j.country) return { ...s, status: 'unknown' };
        const blocked = (AI_BLOCKED[s.provider] || []).includes(j.country);
        return { ...s, status: blocked ? 'inferred-blocked' : 'inferred-ok', ip: j.ip, loc: j.country };
      } catch (e) { return { ...s, status: 'unknown' }; }
    }
    const o = await traceOne(s.url);
    if (!o) return { ...s, status: 'unreachable' };
    const blocked = (AI_BLOCKED[s.provider] || []).includes(o.loc);
    return { ...s, status: blocked ? 'blocked' : 'ok', ip: o.ip, loc: o.loc };
  });
  return Promise.all(jobs);
}
function aiSym(st) {
  if (st === 'ok') return '✓';
  if (st === 'blocked') return '✗';
  if (st === 'unreachable') return '?';
  if (st === 'inferred-ok') return '~';
  if (st === 'inferred-blocked') return '✗';
  return '?';
}

// ---------- 检测: 流媒体 (ipx.al/stream 同款, 照搬原脚本) ----------
// 每项: {name, short, status: ok|unreachable|unknown|blocked, ms, loc, how: 实测|推断}
// mode 'b' = 黑名单(名单内不可看), 'w' = 白名单(只有名单内可看)
const STREAM_SERVICES = [
  { name: 'Netflix', short: 'Netflix', fav: 'https://www.netflix.com/favicon.ico', mode: 'b', list: ['CN', 'RU', 'KP', 'SY'] },
  { name: 'YouTube', short: 'YouTube', fav: 'https://www.youtube.com/favicon.ico', mode: 'b', list: ['CN', 'KP', 'IR', 'TM'] },
  { name: 'Disney+', short: 'Disney+', fav: 'https://www.disneyplus.com/favicon.ico', mode: 'w', list: ['US', 'CA', 'AU', 'NZ', 'JP', 'KR', 'TW', 'HK', 'SG', 'MY', 'TH', 'ID', 'PH', 'MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'EC', 'UY', 'PY', 'BO', 'VE', 'CR', 'PA', 'GT', 'HN', 'SV', 'NI', 'DO', 'JM', 'TT', 'GB', 'IE', 'FR', 'DE', 'IT', 'ES', 'PT', 'NL', 'BE', 'LU', 'AT', 'CH', 'NO', 'SE', 'DK', 'FI', 'IS', 'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'HR', 'SI', 'GR', 'TR', 'IL', 'ZA'] },
  { name: 'Prime Video', short: 'Prime', fav: 'https://www.primevideo.com/favicon.ico', mode: 'b', list: ['CN', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'] },
  { name: 'HBO Max', short: 'Max', fav: 'https://www.hbomax.com/favicon.ico', mode: 'w', list: ['US', 'GB', 'DE', 'FR', 'IT', 'ES', 'NL', 'SE', 'NO', 'DK', 'FI', 'PL', 'PT', 'TR', 'JP', 'KR', 'TW', 'HK', 'SG', 'AU', 'NZ', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'IN', 'ID', 'MY', 'PH', 'TH', 'VN'] },
  { name: 'Hulu', short: 'Hulu', fav: 'https://www.hulu.com/favicon.ico', mode: 'w', list: ['US'] },
  { name: 'Spotify', short: 'Spotify', fav: 'https://open.spotify.com/favicon.ico', mode: 'b', list: ['CN', 'RU', 'BY', 'KP', 'IR', 'SY', 'CU'] },
  { name: 'TikTok', short: 'TikTok', fav: 'https://www.tiktok.com/favicon.ico', mode: 'b', list: ['CN', 'HK', 'IN', 'AF', 'KP'] },
  { name: 'Crunchyroll', short: 'Crunchy', fav: 'https://www.crunchyroll.com/favicon.ico', mode: 'b', list: ['CN', 'RU', 'BY', 'KP'], trace: 'https://www.crunchyroll.com/cdn-cgi/trace' },
  { name: '巴哈姆特动画疯', short: '巴哈', fav: 'https://ani.gamer.com.tw/favicon.ico', mode: 'w', list: ['TW'], trace: 'https://ani.gamer.com.tw/cdn-cgi/trace' },
  { name: 'Abema', short: 'Abema', fav: 'https://abema.tv/favicon.ico', mode: 'w', list: ['JP'] },
  { name: 'BBC iPlayer', short: 'BBC', fav: 'https://www.bbc.co.uk/favicon.ico', mode: 'w', list: ['GB'] },
];
async function reachMs(url) {
  const t0 = Date.now();
  const r = await httpRaw(url + '?_=' + Math.random(), 6000);
  if (!r) return null;
  return Date.now() - t0;
}
async function checkStream(exitLoc) {
  const jobs = STREAM_SERVICES.map(async (s) => {
    const [ms, own] = await Promise.all([
      reachMs(s.fav),
      s.trace ? traceOne(s.trace) : Promise.resolve(null),
    ]);
    const loc = own ? own.loc : exitLoc;
    const how = own ? '实测' : '推断';
    if (ms == null) return { ...s, status: 'unreachable', ms: null, loc, how };
    if (!loc) return { ...s, status: 'unknown', ms, loc, how };
    const inArea = s.mode === 'b' ? !s.list.includes(loc) : s.list.includes(loc);
    return { ...s, status: inArea ? 'ok' : 'blocked', ms, loc, how };
  });
  return Promise.all(jobs);
}
function streamSym(st) {
  if (st === 'ok') return '✓';
  if (st === 'blocked') return '✗';
  return '?';
}

// ---------- 主流程 ----------
async function main() {
  const now = new Date();
  let report = null, ai = null, stream = null, fromCache = false;
  let lastErr = null;
  try {
    const url = FIXED_IP
      ? 'https://ipx.al/api/report/' + encodeURIComponent(FIXED_IP)
      : 'https://ipx.al/api/report/self';
    const [rep, aiRes, ex] = await Promise.all([
      (async () => {
        const r = await httpRaw(url, 15000);
        if (!r || r.status < 200 || r.status >= 300) throw new Error('HTTP ' + (r && r.status));
        let d = null;
        try { d = JSON.parse(r.data); } catch (e) { d = null; }
        if (!d || !d.ip || !d.health) throw new Error('报告为空');
        return d;
      })(),
      checkAI(),
      traceOne('https://www.cloudflare.com/cdn-cgi/trace'),
    ]);
    report = rep;
    ai = aiRes;
    // Gemini 是按地区推断的: ipinfo 没取到时, 用报告里的出口国家推断 (和网页版一个意思)
    const gem = (ai || []).find((x) => x.name === 'Gemini');
    if (gem && gem.status === 'unknown') {
      const cc2 = (rep.location && rep.location.country) || null;
      if (cc2) { gem.status = (AI_BLOCKED.google || []).includes(cc2) ? 'inferred-blocked' : 'inferred-ok'; gem.loc = cc2; }
    }
    const exitLoc = (ex && ex.loc) || (rep.location && rep.location.country) || null;
    stream = await checkStream(exitLoc);
    try { $persistentStore.write(JSON.stringify({ at: now.toISOString(), report, ai, stream }), CACHE_KEY); } catch (e) {}
  } catch (e) {
    lastErr = e;
    try {
      const raw = $persistentStore.read(CACHE_KEY);
      const last = raw ? JSON.parse(raw) : null;
      if (last && last.report) { report = last.report; ai = last.ai || []; stream = last.stream || []; fromCache = true; }
    } catch (e2) {}
    if (!report) {
      $done({
        title: 'ipx.al 加载失败',
        content: String((lastErr && lastErr.message) || lastErr || '加载失败').slice(0, 60),
        icon: 'shield.checkered',
      });
      return;
    }
  }

  const h = report.health || {};
  const score = typeof h.score === 'number' ? h.score : 0;
  const grade = h.grade || '';
  const loc = report.location || {};
  const cc = loc.country || '';
  const city = loc.city || '';
  const countryName = COUNTRY[cc] || cc || '未知地区';
  const place = countryName + (city ? ' · ' + city : '');
  const ipShown = mask(report.ip);
  const asn = report.asn ? 'AS' + report.asn : '';
  const org = (report.org || '').split(' - ')[0];
  const typeLabel = TYPE_LABEL[(report.type && report.type.verdict) || 'unknown'] || '未知类型';
  const nativeLabel = NATIVE_LABEL[(report.native && report.native.verdict) || 'unknown'] || '';
  const humanPct = report.network && typeof report.network.humanPct === 'number' ? report.network.humanPct + '%' : null;
  // 风险行 (和 ipx.al 网页版底部的 "风险: 匿名 1 · 黑名单 1 · 网络 3" 同款, 取自报告 categories 里的 anon / bl / net 三项 hits)
  const cats = Array.isArray(report.categories) ? report.categories : [];
  const catHits = (k) => { const c = cats.find((x) => x && x.key === k); return c && typeof c.hits === 'number' ? c.hits : null; };
  const riskAnon = catHits('anon'), riskBl = catHits('bl'), riskNet = catHits('net');
  const riskLine = (riskAnon !== null && riskBl !== null && riskNet !== null)
    ? '风险：匿名 ' + riskAnon + ' · 黑名单 ' + riskBl + ' · 网络 ' + riskNet : null;
  const fetchedAt = report.generatedAt || now.toISOString();
  const aiOk = (ai || []).filter((x) => x.status === 'ok' || x.status === 'inferred-ok').length;
  const streamOk = (stream || []).filter((x) => x.status === 'ok').length;

  const title = flag(cc) + ' ' + countryName + ' · ' + score + '分' + (grade ? ' ' + grade : '');

  const lines = [];
  lines.push('IP：' + ipShown);
  const asnLine = (asn ? asn + ' ' : '') + org;
  if (asnLine) lines.push('ASN：' + asnLine);
  lines.push(nativeLabel + ' · ' + typeLabel + (humanPct ? ' · 人类 ' + humanPct : ''));
  if (riskLine) lines.push(riskLine);
  lines.push('');
  // AI / 流媒体每行 4 个, 手动断行, 避免 Surge 任意换行把一项拆散
  const aiItems = (ai || []).map((x) => x.short + aiSym(x.status));
  lines.push('AI ' + aiOk + '/' + AI_SERVICES.length);
  for (let i = 0; i < aiItems.length; i += 4) lines.push(aiItems.slice(i, i + 4).join(' '));
  lines.push('');
  const streamItems = (stream || []).map((x) => x.short + streamSym(x.status));
  lines.push('流媒体 ' + streamOk + '/' + STREAM_SERVICES.length);
  for (let i = 0; i < streamItems.length; i += 4) lines.push(streamItems.slice(i, i + 4).join(' '));
  lines.push('');
  lines.push('更新 ' + fmtUpdate(fetchedAt) + ' · ' + LABEL + (fromCache ? ' · 缓存' : ''));

  $done({
    title: title,
    content: lines.join('\n'),
    icon: 'shield.checkered',
  });
}

main().catch((e) => {
  try {
    $done({
      title: 'ipx.al 加载失败',
      content: String((e && e.message) || e || '加载失败').slice(0, 60),
      icon: 'shield.checkered',
    });
  } catch (e2) {}
});
