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

/* ---------- 博客來 ---------- */
async function srcBooks(isbn, dbg) {
  const s = await get('https://search.books.com.tw/search/query/key/' + isbn + '/cat/all');
  dbg.searchStatus = s.status;
  if (!s.ok) throw new Error('搜尋頁 HTTP ' + s.status);
  const m = s.text.match(/(?:https?:)?\/\/www\.books\.com\.tw\/products\/([0-9A-Za-z]{8,})/);
  if (!m) throw new Error('搜尋結果沒有商品連結（無此書或被擋）');
  const pUrl = 'https://www.books.com.tw/products/' + m[1];
  dbg.product = pUrl;
  const p = await get(pUrl);
  dbg.productStatus = p.status;
  if (!p.ok) throw new Error('商品頁 HTTP ' + p.status);
  const txt = textify(p.text);
  let title = cleanTitle(metaContent(p.text, 'og:title'));
  if (!title) { const h = p.text.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i); title = h ? cleanTitle(textify(h[1])) : ''; }
  let cover = metaContent(p.text, 'og:image');
  if (cover) cover = absUrl(cover, pUrl);
  // 確認是同一本書：頁面文字要含此 ISBN
  if (txt.indexOf(isbn) < 0) dbg.isbnNotOnPage = true;
  return {
    title, author: pick(txt, ['作者']), translator: pick(txt, ['譯者']),
    publisher: pick(txt, ['出版社']), pubdate: normDate(pick(txt, ['出版日期'])), cover, link: pUrl
  };
}

/* ---------- 讀冊 ---------- */
async function srcTaaze(isbn, dbg) {
  const urls = [
    'https://www.taaze.tw/rwd_searchResult.html?keyType%5B%5D=0&keyword%5B%5D=' + isbn,
    'https://www.taaze.tw/search_go.html?keyType%5B%5D=0&keyword%5B%5D=' + isbn
  ];
  let pid = '';
  for (const u of urls) {
    try {
      const s = await get(u);
      dbg['search_' + urls.indexOf(u)] = s.status;
      const m = s.text.match(/products\/(\d{10,12})\.html/) || s.text.match(/[?&](?:pid|sc)=(\d{10,12})/);
      if (m) { pid = m[1]; break; }
    } catch (e) { dbg['search_' + urls.indexOf(u) + '_err'] = String(e.message || e); }
  }
  if (!pid) throw new Error('搜尋結果找不到商品代碼（無此書、頁面改版或需前端執行才有結果）');
  const pUrl = 'https://www.taaze.tw/products/' + pid + '.html';
  dbg.product = pUrl;
  const p = await get(pUrl);
  dbg.productStatus = p.status;
  if (!p.ok) throw new Error('商品頁 HTTP ' + p.status);
  const txt = textify(p.text);
  let title = cleanTitle(metaContent(p.text, 'og:title'));
  let cover = metaContent(p.text, 'og:image');
  if (cover) cover = absUrl(cover, pUrl);
  // 讀冊封面備援（網址規則來自站上圖片連結，若失效會自動退回色塊）
  if (!cover) cover = 'https://media.taaze.tw/showLargeImage.html?sc=' + pid + '&height=400&width=310';
  if (txt.indexOf(isbn) < 0) dbg.isbnNotOnPage = true;
  return {
    title, author: pick(txt, ['作者']), translator: pick(txt, ['譯者']),
    publisher: pick(txt, ['出版社']), pubdate: normDate(pick(txt, ['出版日期', '出版日'])), cover, link: pUrl
  };
}

/* ---------- 國家圖書館 ISBN 書目資訊網 ---------- */
async function srcNcl(isbn, dbg) {
  const urls = [
    'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?&Pact=Search&FO_SearchField0=ISBN&FO_SearchValue0=' + isbn + '&FO_Match0=0',
    'https://isbn.ncl.edu.tw/NEW_ISBNNet/main_DisplayResults.php?&Pact=DisplayAll4Simple&FO_SearchField0=ISBN&FO_SearchValue0=' + isbn
  ];
  let found = null, last = '';
  for (const u of urls) {
    try {
      const r = await get(u);
      dbg['try_' + urls.indexOf(u)] = r.status;
      if (!r.ok) { last = 'HTTP ' + r.status; continue; }
      const txt = textify(r.text);
      if (txt.indexOf(isbn) >= 0 || txt.indexOf(isbn.replace(/^(\d{3})(\d)(\d{4})(\d{4})(\d)$/, '$1-$2-$3-$4-$5')) >= 0) {
        const title = pick(txt, ['書名']);
        if (title) { found = { txt, url: u, title }; break; }
      }
      last = '頁面沒有可辨識的書目欄位';
    } catch (e) { last = String(e.message || e); }
  }
  if (!found) throw new Error(last || '查無資料');
  const t = found.txt;
  return {
    title: found.title, author: pick(t, ['作者']), translator: pick(t, ['譯者']),
    publisher: pick(t, ['出版者', '出版社']), pubdate: normDate(pick(t, ['出版年月', '出版日期'])), cover: '', link: found.url
  };
}

const SOURCES = { ncl: srcNcl, taaze: srcTaaze, books: srcBooks };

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
