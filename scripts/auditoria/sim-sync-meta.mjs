// Simula a busca do Meta em /api/campanhas com Meta e banco falsos (nada real, não
// precisa de senha). Confere que períodos antigos são completados sem buraco, que
// a busca emenda depois de dias parada e que resposta grande demais vira erro.
//   node scripts/auditoria/sim-sync-meta.mjs
import { RAIZ } from "./_comum.mjs";
import { pathToFileURL } from "url";
import path from "path";
const DIA = 86400000;
const ymd = t => new Date(t).toISOString().slice(0, 10);
const hoje = ymd(Date.now() - 3 * 3600e3);

// ---- banco em memória ----
function novoDB() {
  const db = { sync: [], spend: new Map(), conj: new Map() };
  db.prepare = sql => mk(sql, []);
  const mk = (sql, a) => { const st = {
    bind(...x) { return mk(sql, x); },
    async all() {
      if (/FROM ad_spend_conjunto/.test(sql)) return { results: [...db.conj.values()].filter(r => r.date >= a[0] && r.date <= a[1]) };
      if (/FROM ad_spend/.test(sql)) return { results: [...db.spend.values()].filter(r => r.date >= a[0] && r.date <= a[1]) };
      if (/FROM cambio/.test(sql)) return { results: [{ data: '2020-01-01', usd_brl: 5 }] };
      return { results: [] };
    },
    async first() {
      if (/FROM sync_log/.test(sql)) {
        const p = a[0]; const L = db.sync.filter(s => s.platform === p); const ok = L.filter(s => s.status === 'ok');
        const ult = L.slice().sort((x, y) => y.run_at - x.run_at)[0];
        return { ok: ok.length ? Math.max(...ok.map(s => s.run_at)) : null,
          desde: ok.length ? ok.map(s => s.date_from).sort()[0] : null,
          ate: ok.length ? ok.map(s => s.date_to).sort().pop() : null,
          tentativa: ult ? ult.run_at : null, erro: ult ? ult.error : null };
      }
      return null;
    },
    async run() {
      if (/INSERT INTO sync_log/.test(sql)) db.sync.push({ platform: 'meta', status: a[0], date_from: a[2], date_to: a[3], error: a[4], run_at: a[6] });
      return {};
    },
    _ins: () => ({ sql, a }),
  }; return st; };
  db.batch = async stmts => { for (const s of stmts) { const { sql, a } = s._ins();
    if (/INSERT INTO ad_spend_conjunto/.test(sql)) db.conj.set(a[0] + a[3], { platform: 'meta', date: a[0], campaign_id: a[1], campaign_name: a[2], adset_id: a[3], adset_name: a[4], spend_cents: a[5], currency: a[6], impressions: a[7], clicks: a[8] });
    else if (/INSERT INTO ad_spend/.test(sql)) db.spend.set(a[0] + a[1], { platform: 'meta', date: a[0], campaign_id: a[1], campaign_name: a[2], spend_cents: a[3], currency: a[4], impressions: a[5], clicks: a[6] });
  } };
  return db;
}

// ---- Meta falso: 1 campanha e 2 conjuntos por dia, US$ 10/dia ----
let chamadasMeta = 0, paginasDemais = false;
globalThis.fetch = async (u) => {
  u = String(u);
  if (u.includes('olinda.bcb')) return new Response(JSON.stringify({ value: [] }));
  const url = new URL(u);
  if (url.searchParams.get("time_increment")) chamadasMeta++;
  if (paginasDemais) return new Response(JSON.stringify({ data: [], paging: { next: u } }));
  const tr = url.searchParams.get('time_range');
  if (!tr) return new Response(JSON.stringify({ data: [] }));
  const { since, until } = JSON.parse(tr);
  const nivel = url.searchParams.get('level');
  if (!url.searchParams.get('time_increment')) return new Response(JSON.stringify({ data: [] })); // alcance
  const data = [];
  for (let t = Date.parse(since); ymd(t) <= until; t += DIA) {
    if (nivel === 'campaign') data.push({ campaign_id: 'c1', campaign_name: 'RG1 - GUSTAVO / TESTE', spend: '10.00', impressions: '1000', inline_link_clicks: '10', account_currency: 'USD', date_start: ymd(t) });
    else for (const k of ['a', 'b']) data.push({ campaign_id: 'c1', campaign_name: 'RG1 - GUSTAVO / TESTE', adset_id: 's' + k, adset_name: 'TATUÍ ' + k, spend: '5.00', impressions: '500', inline_link_clicks: '5', account_currency: 'USD', date_start: ymd(t) });
  }
  return new Response(JSON.stringify({ data }));
};

const { onRequestGet } = await import(pathToFileURL(path.join(RAIZ, 'functions', 'api', 'campanhas.js')).href);
const pedir = async (env, q) => (await (await onRequestGet({ request: new Request('https://x/api/campanhas?key=k&' + q), env })).json());
const diasComGasto = (db, de, ate) => [...db.spend.values()].filter(r => r.date >= de && r.date <= ate).length;
const menos = n => ymd(Date.parse(hoje) - n * DIA);
let ok = true; const conf = (rot, cond, extra = '') => { ok = ok && cond; console.log((cond ? 'OK  ' : 'ERRO') + ' ' + rot + (extra ? ' — ' + extra : '')); };
const envDe = db => ({ DB: db, DASH_KEY: 'k', META_ADS_ACCESS_TOKEN: 't', META_ADS_ACCOUNT_ID: '1' });

// 1) primeira abertura com 90d: busca 7 dias + completa os 90
{ const db = novoDB(); chamadasMeta = 0;
  const d = await pedir(envDe(db), 'days=90');
  const n = diasComGasto(db, d.data_inicio, d.data_fim);
  conf('1ª abertura 90d cobre o período inteiro', n === 91, n + ' de 91 dias, ' + chamadasMeta + ' chamadas ao Meta');
  const gasto = d.linhas.reduce((s, l) => s + l.gasto, 0);
  conf('gasto = 91 dias × US$10 × 5', Math.abs(gasto - 91 * 50) < 0.01, 'R$ ' + gasto);
  chamadasMeta = 0; await pedir(envDe(db), 'days=90');
  conf('2ª abertura logo depois não busca de novo', chamadasMeta === 0, chamadasMeta + ' chamadas');
}
// 2) período antigo (200 dias atrás): completa em várias aberturas, sem buraco
{ const db = novoDB(); const de = menos(200), ate = menos(170);
  await pedir(envDe(db), 'days=7');
  let aberturas = 0, n = 0;
  for (; aberturas < 5; aberturas++) {
    db.sync.forEach(s => { s.run_at -= 60; }); // passa 1 minuto entre aberturas
    await pedir(envDe(db), `from=${de}&to=${ate}`);
    n = diasComGasto(db, de, ate); if (n === 31) break;
  }
  conf('período de 200 dias atrás completo', n === 31, n + ' de 31 dias após ' + (aberturas + 1) + ' aberturas');
  const todos = [...db.spend.keys()].map(k => k.slice(0, 10)).sort();
  let buracos = 0; for (let i = 1; i < todos.length; i++) if (Date.parse(todos[i]) - Date.parse(todos[i - 1]) > DIA) buracos++;
  conf('nenhum buraco entre hoje e o período antigo', buracos === 0, todos[0] + ' a ' + todos[todos.length - 1]);
}
// 3) 10 dias sem ninguém abrir: a busca recente emenda no último dia buscado
{ const db = novoDB();
  db.sync.push({ platform: 'meta', status: 'ok', date_from: menos(40), date_to: menos(10), error: null, run_at: Math.floor(Date.now() / 1000) - 10 * 86400 });
  await pedir(envDe(db), 'days=7');
  const n = diasComGasto(db, menos(12), hoje);
  conf('após 10 dias parado, busca desde o último dia (sem buraco)', n === 13, n + ' de 13 dias');
}
// 4) resposta maior que o limite de páginas: falha (não corta em silêncio)
{ const db = novoDB(); paginasDemais = true;
  const d = await pedir(envDe(db), 'days=7'); paginasDemais = false;
  const s = db.sync[db.sync.length - 1];
  conf('limite de páginas vira erro registrado', s && s.status === 'error', s && s.error);
  conf('painel continua respondendo', !d.error && Array.isArray(d.linhas));
}
// 5) período anterior (leve=1) também completa o que falta, sem a busca de hora em hora
{ const db = novoDB(); await pedir(envDe(db), 'days=7'); chamadasMeta = 0;
  db.sync.forEach(s => { s.run_at -= 60; });
  await pedir(envDe(db), `from=${menos(20)}&to=${menos(10)}&leve=1`);
  conf('comparação (leve) completa o período anterior', diasComGasto(db, menos(20), menos(10)) === 11, chamadasMeta + ' chamadas');
}
console.log(ok ? '\nTUDO OK' : '\nHÁ ERROS');
