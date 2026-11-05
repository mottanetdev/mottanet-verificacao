// POST /api/sync/google-ads
//
// Recebe do Script do Google Ads (docs/google-ads-script.js, colado em
// Ferramentas → Scripts na conta e agendado a cada hora) o gasto, as impressões
// e os cliques do Google por campanha e por grupo de anúncios, dia a dia, e grava
// em ad_spend (campanha) e ad_spend_conjunto (grupo de anúncios = "conjunto"; os
// grupos levam o nome da cidade, como os conjuntos do Meta). Caminho escolhido
// porque a API do Google Ads exige um token de desenvolvedor aprovado pelo Google;
// o script roda dentro da conta e não precisa disso.
//
// Auth:  header `x-sync-secret: <env.SYNC_SECRET>` (o mesmo segredo de
//        /api/sync/*; NUNCA o DASH_KEY). Errado/ausente → 401.
// Body:  { conta, moeda, campanhas: [{ date, campaign_id, campaign_name,
//          cost_micros, impressions, clicks }],
//          grupos: [{ date, campaign_id, campaign_name, ad_group_id,
//          ad_group_name, cost_micros, impressions, clicks }] }
//        `cost_micros` = custo × 1.000.000 (padrão do Google).

import { timingSafeEqual } from '../../webhook/_utils.js';

const MAX_LINHAS = 20000;
const DATA = /^\d{4}-\d{2}-\d{2}$/;

export async function onRequestPost({ request, env }) {
  const segredo = request.headers.get('x-sync-secret') || '';
  if (!env.SYNC_SECRET || !timingSafeEqual(segredo, env.SYNC_SECRET)) {
    return json({ error: 'Unauthorized' }, 401);
  }
  let body;
  try { body = await request.json(); } catch (_) { return json({ error: 'JSON inválido' }, 400); }

  const moeda = /^[A-Z]{3}$/.test(String(body.moeda || '')) ? body.moeda : 'BRL';
  const campanhas = (Array.isArray(body.campanhas) ? body.campanhas : []).filter(r => DATA.test(String(r.date || '')) && r.campaign_id);
  const grupos = (Array.isArray(body.grupos) ? body.grupos : []).filter(r => DATA.test(String(r.date || '')) && r.ad_group_id);
  if (campanhas.length + grupos.length > MAX_LINHAS) return json({ error: 'linhas demais' }, 413);

  const inicio = Date.now();
  const agora = Math.floor(inicio / 1000);
  const centavos = r => Math.round(Number(r.cost_micros || 0) / 10000); // micros → centavos
  const inteiro = v => parseInt(v || '0', 10) || 0;
  let erro = null;
  try {
    const stmtCamp = env.DB.prepare(`
      INSERT INTO ad_spend
        (platform, date, campaign_id, campaign_name, ad_id, ad_name, spend_cents, currency, impressions, clicks, synced_at)
      VALUES ('google', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, date, campaign_id, COALESCE(ad_id, ''))
      DO UPDATE SET campaign_name = excluded.campaign_name, spend_cents = excluded.spend_cents,
        currency = excluded.currency, impressions = excluded.impressions, clicks = excluded.clicks,
        synced_at = excluded.synced_at
    `);
    const stmtGrupo = env.DB.prepare(`
      INSERT INTO ad_spend_conjunto
        (platform, date, campaign_id, campaign_name, adset_id, adset_name, spend_cents, currency, impressions, clicks, synced_at)
      VALUES ('google', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(platform, date, adset_id) DO UPDATE SET
        campaign_id = excluded.campaign_id, campaign_name = excluded.campaign_name, adset_name = excluded.adset_name,
        spend_cents = excluded.spend_cents, currency = excluded.currency, impressions = excluded.impressions,
        clicks = excluded.clicks, synced_at = excluded.synced_at
    `);
    const lote = [
      ...campanhas.map(r => stmtCamp.bind(r.date, String(r.campaign_id), String(r.campaign_name || ''), centavos(r), moeda, inteiro(r.impressions), inteiro(r.clicks), agora)),
      ...grupos.map(r => stmtGrupo.bind(r.date, String(r.campaign_id || ''), String(r.campaign_name || ''), String(r.ad_group_id), String(r.ad_group_name || ''), centavos(r), moeda, inteiro(r.impressions), inteiro(r.clicks), agora)),
    ];
    // D1 aceita lotes grandes, mas em pedaços fica mais leve
    for (let i = 0; i < lote.length; i += 500) await env.DB.batch(lote.slice(i, i + 500));
  } catch (e) {
    erro = e.message || String(e);
  }

  const datas = campanhas.concat(grupos).map(r => r.date).sort();
  try {
    await env.DB.prepare(`
      INSERT INTO sync_log (platform, status, rows_upserted, date_from, date_to, error_message, duration_ms, run_at)
      VALUES ('google', ?, ?, ?, ?, ?, ?, ?)
    `).bind(erro ? 'error' : 'ok', campanhas.length + grupos.length, datas[0] || null, datas[datas.length - 1] || null, erro, Date.now() - inicio, agora).run();
  } catch (_) { /* registro é best-effort */ }

  if (erro) return json({ ok: false, error: erro }, 500);
  return json({ ok: true, campanhas: campanhas.length, grupos: grupos.length });
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
