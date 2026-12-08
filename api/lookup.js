// 書庫轉接站（Vercel Serverless Function）
// 用法：GET /api/lookup?isbn=9789861753194            → 各來源各自回傳（不合併，由 App 讓你逐欄選擇）
//       GET /api/lookup?isbn=9789861753194&debug=1    → 附上每個來源的狀態與抓到的網址／錯誤，除錯用
// 只接受有效的 ISBN-13，且只會連到下列固定網站，不是萬用代理。

const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const TIMEOUT = 6500;

function ck13(s) { let t = 0; for (let i = 0; i < 12; i++) t += (+s[i]) * (i % 2 ? 3 : 1); return (10 - t % 10) % 10; }
function validIsbn(s) { return /^97[89]\d{10}$/.test(s) && ck13(s) === +s[12]; }

async function get(url, extra) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT);
  try {
    const r = await fetch(url, {
      signal: ac.signal, redirect: 'follow',
      headers: Object.assign({ 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9' }, extra || {})
    });
    const text = await r.text();
    return { ok: r.ok, status: r.status, url: r.url, text };
  } catch (e) {
    const c = e && e.cause ? ' (' + (e.cause.code || e.cause.message || e.cause) + ')' : '';
    throw new Error(String((e && e.message) || e) + c);
  } finally { clearTimeout(t); }
}

const decode = s => String(s || '')
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n))
  .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCharCode(parseInt(n, 16)));

function metaContent(html, prop) {
  const re1 = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']*)["\']', 'i');
  const re2 = new RegExp('<meta[^>]+content=["\']([^"\']*)["\'][^>]*(?:property|name)=["\']' + prop + '["\']', 'i');
  const m = html.match(re1) || html.match(re2);
  return m ? decode(m[1]).trim() : '';
}
function textify(html) {
  return decode(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' '))
    .replace(/[ \t　]+/g, ' ').replace(/\n\s+/g, '\n').trim();
}
// 在純文字中依「標籤：值」取值，遇到下一個標籤就停
const LABELS = ['作者', '譯者', '繪者', '出版社', '出版者', '出版日期', '出版日', '出版年月', '語言', 'ISBN', '裝訂', '規格', '定價', '頁數', '版次', '叢書系列', '分類', '原文作者', '出版商'];
function pick(text, names) {
  const stop = LABELS.join('|');
  for (const n of names) {
    const re = new RegExp(n + '\\s*[:：]\\s*([^\\n]*?)\\s*(?=(?:' + stop + ')\\s*[:：]|\\n|$)');
    const m = text.match(re);
    if (m && m[1] && m[1].trim()) return m[1].trim().replace(/\s+/g, ' ');
  }
  return '';
}
function normDate(s) {
  s = String(s || '').trim();
  let m = s.match(/(\d{4})\s*[\/.\-年]\s*(\d{1,2})(?:\s*[\/.\-月]\s*(\d{1,2}))?/);
  if (!m) { m = s.match(/(\d{4})/); return m ? m[1] : ''; }
  const mm = String(m[2]).padStart(2, '0');
  return m[3] ? m[1] + '-' + mm + '-' + String(m[3]).padStart(2, '0') : m[1] + '-' + mm;
}
function absUrl(u, base) { try { return new URL(u, base).toString(); } catch (e) { return ''; } }
function cleanTitle(t) {
  return String(t || '').replace(/\s*[-｜|–—]\s*(博客來|TAAZE|讀冊|讀冊生活|金石堂|誠品|Books\.com\.tw).*$/i, '')
    .replace(/^\s*(博客來|TAAZE)[^：:]*[：:]\s*/i, '').trim();
}

// 讀冊的網站憑證鏈不完整（缺中繼憑證），Node 預設會拒絕連線，所以只有讀冊這個來源略過憑證驗證。
// 只用於讀取公開的書目網頁，不送出任何帳號或密碼；若不想這樣做，把 srcTaaze 裡的 getInsecure 改回 get 即可。
const https = require('https');
function getInsecure(url, hops) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    if (u.hostname !== 'www.taaze.tw') return reject(new Error('不允許的網站'));
    const req = https.request({
      hostname: u.hostname, port: 443, path: u.pathname + u.search, method: 'GET', rejectUnauthorized: false, timeout: TIMEOUT,
      headers: { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9', 'Accept-Encoding': 'identity' }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && (hops || 0) < 4) {
        res.resume();
        return resolve(getInsecure(new URL(res.headers.location, url).toString(), (hops || 0) + 1));
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, url, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('逾時')));
    req.on('error', e => reject(new Error(e.code || e.message)));
    req.end();
  });
}

/* ---------- 金石堂 ---------- */
async function srcKingstone(isbn, dbg) {
  const s = await get('https://www.kingstone.com.tw/search/key/' + isbn);
  dbg.searchStatus = s.status; dbg.searchUrl = s.url;
  if (!s.ok) throw new Error('搜尋頁 HTTP ' + s.status);
  const cands = [];
  if (/\/basic\/\d+/.test(s.url)) cands.push(s.url);
  for (const m of s.text.matchAll(/(?:https?:\/\/www\.kingstone\.com\.tw)?\/basic\/(\d{6,})/g)) {
    const u = 'https://www.kingstone.com.tw/basic/' + m[1];
    if (cands.indexOf(u) < 0) cands.push(u);
  }
  dbg.candidates = cands.slice(0, 5);
  if (!cands.length) throw new Error('搜尋結果沒有商品連結（無此書或頁面結構不同）');
  for (const pUrl of cands.slice(0, 4)) {
    let p;
    try { p = await get(pUrl); } catch (e) { continue; }
    if (!p.ok) continue;
    const txt = textify(p.text);
    if (txt.indexOf(isbn) < 0 && p.text.indexOf(isbn) < 0) continue;   // 確認是同一本書，避免帶入推薦商品
    let title = cleanTitle(metaContent(p.text, 'og:title'));
    if (!title) { const h = p.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i); title = h ? cleanTitle(textify(h[1])) : ''; }
    let cover = metaContent(p.text, 'og:image');
    if (cover) cover = absUrl(cover, pUrl);
    dbg.product = pUrl;
    return {
      title, author: pick(txt, ['作者']), translator: pick(txt, ['譯者']),
      publisher: pick(txt, ['出版社']), pubdate: normDate(pick(txt, ['出版日期'])), cover, link: pUrl
    };
  }
  dbg.isbnNotOnPage = true;
  throw new Error('找不到 ISBN 相符的商品頁，已略過以免帶入錯誤資料');
}

/* ---------- 讀冊 ---------- */
async function srcTaaze(isbn, dbg) {
  const urls = [
    'https://www.taaze.tw/rwd_searchResult.html?keyType%5B%5D=0&keyword%5B%5D=' + isbn,
    'https://www.taaze.tw/search_go.html?keyType%5B%5D=0&keyword%5B%5D=' + isbn
  ];
  const pids = [];
  for (const u of urls) {
    try {
      const s = await getInsecure(u);
      dbg['search_' + urls.indexOf(u)] = s.status;
      for (const m of s.text.matchAll(/products\/(\d{10,12})\.html|[?&](?:pid|sc)=(\d{10,12})/g)) {
        const id = m[1] || m[2];
        if (id && pids.indexOf(id) < 0) pids.push(id);
      }
      if (!pids.length) dbg.snippet = textify(s.text).slice(0, 200);
    } catch (e) { dbg['search_' + urls.indexOf(u) + '_err'] = String(e.message || e); }
    if (pids.length) break;
  }
  dbg.pids = pids.slice(0, 6);
  if (!pids.length) throw new Error('搜尋結果找不到商品連結（結果可能由前端載入，或此書不在讀冊）');
  // 搜尋頁可能夾帶推薦商品，所以逐一檢查商品頁，只接受頁面上真的出現這個 ISBN 的
  for (const pid of pids.slice(0, 5)) {
    const pUrl = 'https://www.taaze.tw/products/' + pid + '.html';
    let p;
    try { p = await getInsecure(pUrl); } catch (e) { continue; }
    if (!p.ok) continue;
    const txt = textify(p.text);
    if (txt.indexOf(isbn) < 0) continue;
    dbg.product = pUrl;
    let cover = metaContent(p.text, 'og:image');
    if (cover) cover = absUrl(cover, pUrl);
    if (!cover) cover = 'https://media.taaze.tw/showProdImage.html?sc=' + pid + '&width=200&height=283';
    return {
      title: cleanTitle(metaContent(p.text, 'og:title')), author: pick(txt, ['作者']), translator: pick(txt, ['譯者']),
      publisher: pick(txt, ['出版社']), pubdate: normDate(pick(txt, ['出版日期', '出版日'])), cover, link: pUrl
    };
  }
  throw new Error('搜尋結果裡沒有這本書的商品頁（ISBN 對不上，已略過以免帶入錯誤資料）');
}

/* ---------- 國家圖書館 全國新書資訊網（需要 session cookie，手動追蹤轉址）---------- */
async function getWithCookies(url, dbg) {
  const jar = {};
  let cur = url;
  for (let i = 0; i < 6; i++) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), TIMEOUT);
    let r;
    try {
      const h = { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9' };
      const ck = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
      if (ck) h.Cookie = ck;
      r = await fetch(cur, { signal: ac.signal, redirect: 'manual', headers: h });
    } catch (e) {
      const c = e && e.cause ? ' (' + (e.cause.code || e.cause.message || e.cause) + ')' : '';
      throw new Error(String((e && e.message) || e) + c);
    } finally { clearTimeout(t); }
    let sc = [];
    if (typeof r.headers.getSetCookie === 'function') sc = r.headers.getSetCookie();
    else if (r.headers.get('set-cookie')) sc = String(r.headers.get('set-cookie')).split(/,(?=\s*[^;,]+=)/);
    sc.forEach(c => { const m = String(c).match(/^\s*([^=;\s]+)=([^;]*)/); if (m) jar[m[1]] = m[2]; });
    dbg['hop' + i] = r.status;
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get('location');
      if (!loc) throw new Error('轉址缺少 Location');
      cur = new URL(loc, cur).toString();
      continue;
    }
    return { ok: r.ok, status: r.status, url: cur, text: await r.text() };
  }
  throw new Error('轉址次數過多');
}
function nclDate(s) {
  s = String(s || '').trim();
  const m = s.match(/(\d{2,4})\s*[\/.\-年]\s*(\d{1,2})(?:\s*[\/.\-月]\s*(\d{1,2}))?/);
  if (!m) return normDate(s);
  let y = +m[1]; if (y < 1000) y += 1911;                 // 民國年轉西元
  const mm = String(m[2]).padStart(2, '0');
  return m[3] ? y + '-' + mm + '-' + String(m[3]).padStart(2, '0') : y + '-' + mm;
}
function nclTitle(t) { return String(t || '').replace(/\s*=\s*.*$/, '').trim(); }            // 去掉「= 英文並列書名」
function nclPeople(raw) {
  const s = String(raw || '').replace(/\s*\([A-Za-z][^()]*\)/g, '').replace(/\s*（[A-Za-z][^（）]*）/g, '');
  const au = [], tr = [];
  s.split(/\s*[;；]\s*/).map(x => x.trim()).filter(Boolean).forEach(p => {
    if (/(譯者|譯)$/.test(p)) tr.push(p.replace(/(譯者|譯)$/, '').trim());
    else au.push(p.replace(/(編著|主編|合著|著)$/, '').trim());
  });
  return { author: au.filter(Boolean).join('、'), translator: tr.filter(Boolean).join('、') };
}
async function srcNcl(isbn, dbg) {
  const url = 'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?Pact=Search&Pval=' + encodeURIComponent(isbn);
  const r = await getWithCookies(url, dbg);
  dbg.status = r.status;
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const cnt = r.text.match(/找到\s*(\d+)\s*筆/);
  if (cnt) dbg.count = +cnt[1];
  if (cnt && +cnt[1] === 0) return null;
  const tm = r.text.match(/<table[^>]*table-searchbooks[^>]*>([\s\S]*?)<\/table>/i);
  if (!tm) { dbg.snippet = textify(r.text).slice(0, 300); throw new Error('找不到書目表格（頁面改版或需要登入）'); }
  const rows = [...tm[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map(x => x[1]);
  let head = null, data = null;
  for (const row of rows) {
    const ths = [...row.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map(x => textify(x[1]));
    const tds = [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => x[1]);
    if (ths.length && !head) head = ths;
    else if (tds.length && !data) data = tds;
  }
  if (!head || !data) { dbg.rows = rows.length; throw new Error('表格沒有可辨識的欄位'); }
  const col = name => head.findIndex(h => h.indexOf(name) >= 0);
  const txt = name => { const i = col(name); return i >= 0 && data[i] != null ? textify(data[i]) : ''; };
  let cover = '';
  const ci = col('封面');
  if (ci >= 0 && data[ci]) {
    const im = data[ci].match(/<img[^>]+src=["']([^"']+)["']/i);
    if (im && !/no_cover/i.test(im[1])) cover = absUrl(decode(im[1]), r.url);
  }
  dbg.head = head;
  const ppl = nclPeople(txt('作者'));
  return {
    title: nclTitle(txt('書名')), author: ppl.author, translator: ppl.translator,
    publisher: txt('出版者') || txt('出版社'), pubdate: nclDate(txt('日期')), cover, link: url
  };
}

const SOURCES = { ncl: srcNcl, taaze: srcTaaze, kingstone: srcKingstone };

module.exports = async (req, res) => {
  const origin = process.env.ALLOW_ORIGIN || '*';           // 可在 Vercel 環境變數設成你的網站，例如 https://yourname.github.io
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'public, s-maxage=86400, stale-while-revalidate=604800');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  const q = req.query || {};
  const isbn = String(q.isbn || '').replace(/[-\s]/g, '');
  if (!validIsbn(isbn)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    return res.end(JSON.stringify({ error: '需要有效的 ISBN-13（978 或 979 開頭）' }));
  }
  const debug = q.debug === '1';
  const out = { isbn, sources: {}, status: {} };
  if (debug) out.debug = {};

  await Promise.all(Object.entries(SOURCES).map(async ([name, fn]) => {
    const dbg = {};
    try {
      const r = await fn(isbn, dbg);
      const has = r && (r.title || r.author || r.publisher || r.cover);
      out.sources[name] = has ? r : null;
      out.status[name] = has ? 'ok' : 'none';
    } catch (e) {
      out.sources[name] = null;
      out.status[name] = 'error: ' + String((e && e.message) || e).slice(0, 160);
    }
    if (debug) out.debug[name] = dbg;
  }));

  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(out));
};
