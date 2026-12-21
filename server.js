// Sitebrowser server. Needs Node 18+. No dependencies.
// Run: node server.js   then open http://localhost:3000   (search uses Marginalia, no key needed)
const http = require('http'), fs = require('fs'), path = require('path');
const dns = require('dns').promises, net = require('net');

const PORT = process.env.PORT || 3000;
const BLOCK = (process.env.BLOCKLIST || '').split(',').map(s => s.trim()).filter(Boolean);
const MAX_BYTES = 5 * 1024 * 1024;

function isPrivate(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const l = ip.toLowerCase();
  return l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80') || l.startsWith('::ffff:');
}

async function checkUrl(u) {
  let x;
  try { x = new URL(u); } catch { throw new Error('That address is not valid.'); }
  if (!/^https?:$/.test(x.protocol)) throw new Error('Only http and https addresses work.');
  if (BLOCK.some(d => x.hostname === d || x.hostname.endsWith('.' + d))) throw new Error('This site is blocked.');
  const addrs = await dns.lookup(x.hostname, { all: true });
  if (addrs.some(a => isPrivate(a.address))) throw new Error('This address is not allowed.');
  return x;
}

async function loadPage(start) {
  let url = start;
  for (let i = 0; i < 5; i++) {
    const x = await checkUrl(url);

    const r = await fetch(x, {
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
        'Accept-Language': 'en-US,en;q=0.9',
        'Accept-Encoding': 'gzip, deflate, br',
        'Cache-Control': 'max-age=0',
        'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        'Sec-Ch-Ua-Mobile': '?0',
        'Sec-Ch-Ua-Platform': '"Windows"',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Sec-Fetch-User': '?1',
        'Upgrade-Insecure-Requests': '1'
      }
    });

    const loc = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && loc) {
      url = new URL(loc, x).href;
      continue;
    }
    if (!/text\/html|application\/xhtml/.test(r.headers.get('content-type') || '')) {
      throw new Error('Only web pages can be shown.');
    }
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('This page is too large.');
    return { url: x.href, html: buf.toString('utf8') };
  }
  throw new Error('Too many redirects.');
}

// Runs inside the sandboxed page: sends link clicks and GET forms to the parent
// so every navigation stays inside Sitebrowser (no new tabs, no window.open).
const INJECT = `<script>
document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[href]');if(!a)return;e.preventDefault();
var raw=a.getAttribute('href')||'';
if(raw.charAt(0)==='#'){var t=document.getElementById(raw.slice(1));if(t)t.scrollIntoView();return}
if(/^https?:/.test(a.href))parent.postMessage({sb:'nav',url:a.href},'*')},true);
document.addEventListener('submit',function(e){e.preventDefault();var f=e.target;
if((f.getAttribute('method')||'get').toLowerCase()!=='get')return;
var u=new URL(f.getAttribute('action')||document.baseURI,document.baseURI);
new FormData(f).forEach(function(v,k){if(typeof v==='string')u.searchParams.set(k,v)});
parent.postMessage({sb:'nav',url:u.href},'*')},true);
</script>`;

function clean(html, url) {
  html = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<(iframe|object|embed)[\s\S]*?<\/\1>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/<meta[^>]+http-equiv=["']?refresh[^>]*>/gi, '');
  const head = '<base href="' + url.replace(/"/g, '%22') + '"><meta name="referrer" content="no-referrer">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src * data:; media-src *; style-src * \'unsafe-inline\'; font-src *; script-src \'unsafe-inline\'">' + INJECT;
  return /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, m => m + head) : head + html;
}

async function search(q) {
  // Marginalia Search: free, no signup. The shared "public" key has a shared rate limit.
  const key = process.env.MARGINALIA_API_KEY || 'public';
  const r = await fetch('https://api2.marginalia-search.com/search?count=15&query=' + encodeURIComponent(q), {
    headers: { 'API-Key': key, accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (r.status === 503 || r.status === 429) throw new Error('Search is busy right now. Wait a few seconds and try again.');
  if (!r.ok) throw new Error('Search failed. Try again.');
  const j = await r.json();
  return (j.results || [])
    .filter(x => { try { const h = new URL(x.url).hostname; return !BLOCK.some(d => h === d || h.endsWith('.' + d)); } catch { return false; } })
    .map(x => ({ title: x.title || x.url, url: x.url, snippet: x.description || '' }));
}

const send = (res, code, obj) => {
  // A request may already have been answered or its connection closed.
  // Never attempt to write a second response.
  if (res.headersSent || res.writableEnded || res.destroyed) return false;

  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8'
  });
  res.end(JSON.stringify(obj));
  return true;
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/page') {
      const p = await loadPage(u.searchParams.get('url') || '');
      const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(p.html);
      return send(res, 200, { url: p.url, title: t ? t[1].trim().slice(0, 120) : p.url, html: clean(p.html, p.url) });
    }
    if (u.pathname === '/api/search') {
      const q = (u.searchParams.get('q') || '').trim();
      if (!q) throw new Error('Type something to search for.');
      return send(res, 200, { results: await search(q) });
    }
    if (u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    }
    send(res, 404, { error: 'Not found.' });
  } catch (err) {
    console.error('Request error:', err);

    // Avoid ERR_HTTP_HEADERS_SENT if the response has already started.
    if (res.headersSent || res.writableEnded || res.destroyed) return;

    send(res, 400, {
      error: err.message || 'An unexpected error occurred.'
    });
  }
}).listen(PORT, () => console.log('Sitebrowser running at http://localhost:' + PORT));
