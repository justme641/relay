// 書庫轉接站「探測版」：只用來測試各網站能不能從 Vercel 連上、頁面上有沒有這個 ISBN。
// 用法：/api/probe?isbn=9786267771648
// 不會回傳書目資料，只回報除錯資訊，也不會影響原本的 /api/lookup。
const https = require('https');
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';
const TIMEOUT = 7000;
const HOSTS = ['isbn.ncl.edu.tw', 'www.taaze.tw', 'www.sanmin.com.tw', 'www.kingstone.com.tw', 'readmoo.com'];

function ck13(s) { let t = 0; for (let i = 0; i < 12; i++) t += (+s[i]) * (i % 2 ? 3 : 1); return (10 - t % 10) % 10; }
function validIsbn(s) { return /^97[89]\d{10}$/.test(s) && ck13(s) === +s[12]; }
function hyphenIsbn(s) { return s.replace(/^(\d{3})(\d)(\d{4})(\d{4})(\d)$/, '$1-$2-$3-$4-$5'); }
const decode = s => String(s || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
function textify(html) {
  return decode(html.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// 手動追蹤轉址、保留 cookie；strict=false 時略過憑證驗證（只用在固定的書店網站、只讀公開頁面）
function fetchPage(url, strict, jar, hops) {
  jar = jar || {}; hops = hops || 0;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error('網址無效')); }
    if (HOSTS.indexOf(u.hostname) < 0) return reject(new Error('不允許的網站'));
    const h = { 'User-Agent': UA, 'Accept': 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-TW,zh;q=0.9', 'Accept-Encoding': 'identity' };
    const ck = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    if (ck) h.Cookie = ck;
    const req = https.request({ hostname: u.hostname, port: 443, path: u.pathname + u.search, method: 'GET', headers: h, rejectUnauthorized: strict, timeout: TIMEOUT }, res => {
      (res.headers['set-cookie'] || []).forEach(c => { const m = String(c).match(/^\s*([^=;\s]+)=([^;]*)/); if (m) jar[m[1]] = m[2]; });
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 6) {
        res.resume();
        return resolve(fetchPage(new URL(res.headers.location, url).toString(), strict, jar, hops + 1).then(r => { r.hops = (r.hops || 0) + 1; return r; }));
      }
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size < 2000000) chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode, url, type: res.headers['content-type'] || '', text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('逾時')));
    req.on('error', e => reject(new Error(e.code || e.message)));
    req.end();
  });
}

async function probe(name, url, isbn) {
  const t0 = Date.now();
  const out = { name, url };
  let r = null;
  try { r = await fetchPage(url, true); }
  catch (e) {
    out.strictError = String(e.message || e);
    if (/CERT|SIGNATURE|ISSUER|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(out.strictError)) {
      try { r = await fetchPage(url, false); out.usedInsecure = true; } catch (e2) { out.error = String(e2.message || e2); }
    } else out.error = out.strictError;
  }
  out.ms = Date.now() - t0;
  if (!r) return out;
  const html = r.text, txt = textify(html);
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  out.responded = true;
  out.status = r.status; out.redirects = r.hops || 0; out.contentType = r.type.slice(0, 40);
  out.length = html.length; out.textLength = txt.length;
  out.title = title ? textify(title).slice(0, 80) : '';
  out.hasIsbn = html.indexOf(isbn) >= 0 || txt.indexOf(hyphenIsbn(isbn)) >= 0;
  out.hasIsbnInText = txt.indexOf(isbn) >= 0 || txt.indexOf(hyphenIsbn(isbn)) >= 0;
  out.hints = {
    nextData: /__NEXT_DATA__/.test(html), nuxt: /__NUXT__/.test(html), jsonLd: /application\/ld\+json/.test(html),
    ogTitle: /property=["']og:title["']/.test(html), botBlock: /captcha|access denied|cloudflare|are you a robot|驗證您是人類/i.test(html.slice(0, 20000))
  };
  const links = [];
  for (const m of html.matchAll(/href=["']([^"']*(?:product|item|book|detail|isbn)[^"']*)["']/gi)) {
    if (links.indexOf(m[1]) < 0) links.push(m[1]);
    if (links.length >= 5) break;
  }
  out.sampleLinks = links;
  out.snippet = txt.slice(0, 160);
  return out;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const isbn = String((req.query || {}).isbn || '').replace(/[-\s]/g, '');
  if (!validIsbn(isbn)) { res.statusCode = 400; return res.end(JSON.stringify({ error: '需要有效的 ISBN-13' })); }
  const targets = [
    ['國圖', 'https://isbn.ncl.edu.tw/NEW_ISBNNet/H30_SearchBooks.php?Pact=Search&Pval=' + isbn],
    ['讀冊', 'https://www.taaze.tw/rwd_searchResult.html?keyType%5B%5D=0&keyword%5B%5D=' + isbn],
    ['三民', 'https://www.sanmin.com.tw/search/index/?qu=' + isbn],
    ['金石堂', 'https://www.kingstone.com.tw/search/key/' + isbn],
    ['讀墨', 'https://readmoo.com/search/keyword?q=' + isbn]
  ];
  const results = await Promise.all(targets.map(t => probe(t[0], t[1], isbn).catch(e => ({ name: t[0], error: String(e.message || e) }))));
  res.statusCode = 200;
  res.end(JSON.stringify({ isbn, results }));
};
