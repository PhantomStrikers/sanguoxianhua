// 临时调试脚本：用 GitHub Actions 的 SGS_TOKENS 探查「咸鱼百市-奖励」接口。
// 只读 swagger / 发显式指定的请求，不修改 .state，不输出 token。用完即删。
const { _internal } = require('../sanguosha.js');

const BASE = 'https://api-xh.sanguosha.cn';

function headersOf(account) {
  return {
    Authorization: `Bearer ${account.appToken || account.token}`,
    'User-Agent': 'okhttp/4.12.0',
    'App-System': 'android',
    'App-Version': _internal.CONFIG.APP_MODE.VERSION,
    'AppVersion-Code': String(_internal.CONFIG.APP_MODE.VERSION_CODE),
    platform: 'android',
    'Content-Type': 'application/json',
    Accept: 'application/json'
  };
}

async function main() {
  const task = (process.env.DBG_TASK || 'swagger').trim();
  const filter = (process.env.DBG_FILTER || 'fish|bubble|reward|week|weekend|exchange').trim();
  const pathArg = (process.env.DBG_PATH || '').trim();
  const bodyArg = (process.env.DBG_BODY || '').trim();
  const accounts = _internal.getAccountsFromEnv();
  const account = accounts[0];
  const headers = headersOf(account);
  const payload = account.appToken || account.token || '';
  let payloadMeta = 'missing';
  try {
    const seg = payload.split('.')[1] || '';
    const p = JSON.parse(Buffer.from(seg.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    payloadMeta = JSON.stringify({ exp: p.exp, expText: p.exp ? new Date(p.exp * 1000).toISOString() : null, userId: p.userId });
  } catch (_) { /* ignore */ }
  console.log(`[debug] task=${task} tokenPayload=${payloadMeta}`);

  if (task === 'allswagger') {
    const services = ['auth', 'user', 'plugin', 'sgxh', 'postings', 'ten', 'ol', 'rec', 'card', 'fame', 'task', 'small'];
    const re = new RegExp(filter, 'i');
    const scan = async (label, url, hdrs) => {
      try {
        const r = await fetch(url, { headers: hdrs });
        const tx = await r.text();
        console.log(`[${label}] http=${r.status} bytes=${tx.length}`);
        if (!r.ok) return;
        const doc = JSON.parse(tx);
        for (const [p, item] of Object.entries(doc.paths || {})) {
          for (const [m, info] of Object.entries(item || {})) {
            const blob = `${p} ${(info && info.summary) || ''} ${(info && info.description) || ''} ${((info && info.tags) || []).join(' ')}`;
            if (re.test(blob)) console.log(`  [${label}] ${m.toUpperCase()} ${p} :: ${(info && info.summary) || ''} [${((info && info.tags) || []).join(',')}]`);
          }
        }
      } catch (e) { console.log(`[${label}] ERR ${e.message}`); }
    };
    for (const svc of services) await scan(svc, `${BASE}/${svc}/v3/api-docs`, headers);
    const h5 = { ...headers, 'App-System': 'h5', 'App-Code': '1', 'App-Version': '5.2.1' };
    delete h5['AppVersion-Code']; delete h5['platform'];
    await scan('act', 'https://api-forum-act.sanguosha.cn/act/v3/api-docs', h5);
    return;
  }

  if (task === 'swagger') {
    const res = await fetch(`${BASE}/user/v3/api-docs`, { headers });
    const text = await res.text();
    console.log(`[swagger] http=${res.status} bytes=${text.length}`);
    if (!res.ok) { console.log(text.slice(0, 1000)); return; }
    const doc = JSON.parse(text);
    const re = new RegExp(filter, 'i');
    const paths = Object.keys(doc.paths || {}).filter(p => re.test(p));
    console.log(`[swagger] matched ${paths.length} paths:`);
    for (const p of paths) {
      for (const [m, info] of Object.entries(doc.paths[p] || {})) {
        console.log(`  ${m.toUpperCase()} ${p} :: ${(info && info.summary) || ''} [${(info && info.tags || []).join(',')}]`);
      }
    }
    if (pathArg) {
      console.log(`\n[swagger:detail] ${pathArg}`);
      console.log(JSON.stringify(doc.paths[pathArg] || null, null, 2));
      const refs = new Set();
      const walk = o => {
        if (!o || typeof o !== 'object') return;
        if (o.$ref) refs.add(String(o.$ref).split('/').pop());
        for (const v of Object.values(o)) walk(v);
      };
      walk(doc.paths[pathArg]);
      for (const ref of refs) {
        const schema = doc.components && doc.components.schemas && doc.components.schemas[ref];
        console.log(`\n[swagger:schema] ${ref}`);
        console.log(JSON.stringify(schema || null, null, 2));
      }
    }
    return;
  }

  // 指定请求：DBG_PATH 可以是相对 /user 的路径，也可以是完整 URL（只允许 api-xh）
  let url = pathArg;
  if (!/^https?:\/\//i.test(url)) url = BASE + (url.startsWith('/') ? url : '/' + url);
  if (!url.startsWith(BASE)) throw new Error('only api-xh allowed');
  const method = (process.env.DBG_METHOD || 'GET').toUpperCase();
  const body = bodyArg ? JSON.parse(bodyArg) : undefined;
  let finalUrl = url;
  if (method === 'GET' && body) {
    const qs = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)])).toString();
    finalUrl += (url.includes('?') ? '&' : '?') + qs;
  }
  const res = await fetch(finalUrl, { method, headers, body: method === 'GET' ? undefined : (body ? JSON.stringify(body) : undefined) });
  const text = await res.text();
  console.log(`[call] ${method} ${url} -> http=${res.status} bytes=${text.length}`);
  console.log(text.slice(0, 20000));
}

main().catch(e => { console.error(e && e.stack || e); process.exitCode = 1; });
