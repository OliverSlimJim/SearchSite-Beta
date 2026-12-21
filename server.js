// Sitebrowser server - Search + Content Viewer mode
// Needs Node 18+. No dependencies.
// Run: node server.js   then open http://localhost:3000
//
// Search backends (automatic fallback):
//   1. Marginalia  - set MARGINALIA_API_KEY (or uses "public")
//   2. Tavily      - set TAVILY_API_KEY
//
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
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8',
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

function extractContent(html, url) {
  let cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<svg[\s\S]*?<\/svg>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(cleaned);
  let title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  title = title.slice(0, 200) || url;

  let main = '';
  const mainMatch = /<(article|main)[^>]*>([\s\S]*?)<\/\1>/i.exec(cleaned);
  if (mainMatch) {
    main = mainMatch[2];
  } else {
    const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
    main = bodyMatch ? bodyMatch[1] : cleaned;
  }

  main = main
    .replace(/<(nav|header|footer|aside|form|button|input|select|textarea)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<\/h[1-6]>/gi, '\n\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  if (main.length > 30000) main = main.slice(0, 30000) + '\n\n[Content truncated...]';

  return { title, text: main, url };
}

// ---------- Search backends ----------

async function searchMarginalia(q) {
  const key = process.env.MARGINALIA_API_KEY || 'public';
  const r = await fetch('https://api2.marginalia-search.com/search?count=15&query=' + encodeURIComponent(q), {
    headers: { 'API-Key': key, accept: 'application/json' },
    signal: AbortSignal.timeout(10000)
  });
  if (r.status === 503 || r.status === 429) throw new Error('Marginalia rate limited');
  if (!r.ok) throw new Error('Marginalia failed (' + r.status + ')');
  const j = await r.json();
  return (j.results || [])
    .filter(x => { try { const h = new URL(x.url).hostname; return !BLOCK.some(d => h === d || h.endsWith('.' + d)); } catch { return false; } })
    .map(x => ({ title: x.title || x.url, url: x.url, snippet: x.description || '', source: 'marginalia' }));
}

async function searchTavily(q) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) throw new Error('Tavily key not set');

  const r = await fetch('https://api.tavily.com/search', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + key
    },
    body: JSON.stringify({
      query: q,
      max_results: 12,
      search_depth: 'basic',
      include_answer: false
    }),
    signal: AbortSignal.timeout(12000)
  });

  if (r.status === 429) throw new Error('Tavily rate limited');
  if (!r.ok) throw new Error('Tavily failed (' + r.status + ')');
  const j = await r.json();

  return (j.results || [])
    .filter(x => { try { const h = new URL(x.url).hostname; return !BLOCK.some(d => h === d || h.endsWith('.' + d)); } catch { return false; } })
    .map(x => ({
      title: x.title || x.url,
      url: x.url,
      snippet: x.content || x.snippet || '',
      source: 'tavily'
    }));
}

async function search(q) {
  const backends = [
    { name: 'Marginalia', fn: searchMarginalia },
    { name: 'Tavily', fn: searchTavily }
  ];

  const errors = [];

  for (const backend of backends) {
    try {
      const results = await backend.fn(q);
      if (results && results.length > 0) {
        console.log('Search via', backend.name, '→', results.length, 'results');
        return results;
      }
      errors.push(backend.name + ': no results');
    } catch (err) {
      console.warn(backend.name + ' failed:', err.message);
      errors.push(backend.name + ': ' + err.message);
    }
  }

  throw new Error('All search backends failed. ' + errors.join(' | '));
}

// ---------- Server ----------

const send = (res, code, obj) => {
  if (res.headersSent || res.writableEnded || res.destroyed) return false;
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
  return true;
};

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/page') {
      const p = await loadPage(u.searchParams.get('url') || '');
      const content = extractContent(p.html, p.url);
      return send(res, 200, content);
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
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    send(res, 400, { error: err.message || 'An unexpected error occurred.' });
  }
}).listen(PORT, () => {
  console.log('Sitebrowser (Viewer mode) running at http://localhost:' + PORT);
  console.log('Search backends: Marginalia' + (process.env.TAVILY_API_KEY ? ' + Tavily' : ' (add TAVILY_API_KEY for fallback)'));
});
