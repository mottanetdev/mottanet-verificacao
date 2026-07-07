// GET /api/funnel-stats?key=...&days=30
//
// Aggregates the lead-quiz journey from funnel_progress (one row per visitor,
// written by functions/funnel.js). Powers the leads dashboard: journey funnel,
// quiz answer breakdowns (uso / tipo / viability), WhatsApp abandonment, and
// top regions. Bots are excluded.

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const days = clampInt(url.searchParams.get('days'), 30, 1, 365);
  const since = Math.floor(Date.now() / 1000) - days * 86400;

  try {
    // Visitas REAIS = quem carregou a página e rodou o JS (fireFunnel('start')
    // grava em funnel_progress), excluindo bots. NÃO usar COUNT(sessions): o
    // middleware grava uma sessão em toda requisição HTML server-side, inclusive
    // bots/preview/crawlers, o que inflava muito a métrica.
    const visitorsRow = await env.DB.prepare(
      `SELECT COUNT(*) AS visitors FROM funnel_progress WHERE is_bot = 0 AND created_at >= ?`
    ).bind(since).first();

    // Funnel stage counts derived from field presence + flags (robust against
    // step-ordering). One row per visitor; bots excluded.
    const funnel = await env.DB.prepare(`
      SELECT
        COUNT(*)                                          AS started,
        SUM(CASE WHEN uso  IS NOT NULL THEN 1 ELSE 0 END) AS answered_uso,
        SUM(CASE WHEN tipo IS NOT NULL THEN 1 ELSE 0 END) AS answered_tipo,
        SUM(CASE WHEN cep  IS NOT NULL THEN 1 ELSE 0 END) AS entered_cep,
        SUM(reached_result)                               AS reached_result,
        SUM(contact_clicked)                              AS contacts,
        SUM(lead_submitted)                               AS leads
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ?
    `).bind(since).first();

    const usoDist = await env.DB.prepare(`
      SELECT uso AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND uso IS NOT NULL
      GROUP BY uso ORDER BY count DESC
    `).bind(since).all();

    const tipoDist = await env.DB.prepare(`
      SELECT tipo AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND tipo IS NOT NULL
      GROUP BY tipo ORDER BY count DESC
    `).bind(since).all();

    const viabilityDist = await env.DB.prepare(`
      SELECT viability AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND viability IS NOT NULL
      GROUP BY viability ORDER BY count DESC
    `).bind(since).all();

    // WhatsApp abandonment among viable results (hot/warm): reached the result
    // but never clicked through to WhatsApp.
    const abandon = await env.DB.prepare(`
      SELECT
        COUNT(*)             AS reached,
        SUM(contact_clicked) AS contacted
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND viability IN ('hot','warm')
    `).bind(since).first();

    // Total de leads e leads por caminho — contados POR ENVIO no event_log
    // (cada envio dispara 1 evento Lead + 1 evento por caminho). Não usar
    // funnel_progress aqui: ele guarda 1 linha por sessão e seria sobrescrito
    // se o mesmo navegador enviar mais de uma vez.
    const leadsTotalRow = await env.DB.prepare(`
      SELECT COUNT(*) AS total FROM event_log
      WHERE is_bot = 0 AND event_name = 'Lead' AND timestamp >= ?
    `).bind(since).first();

    const leadsByPath = await env.DB.prepare(`
      SELECT
        CASE event_name
          WHEN 'LeadQualificado'   THEN 'hot'
          WHEN 'LeadNegociacao'    THEN 'warm'
          WHEN 'LeadInviabilidade' THEN 'cold'
        END AS label,
        COUNT(*) AS count
      FROM event_log
      WHERE is_bot = 0 AND timestamp >= ?
        AND event_name IN ('LeadQualificado', 'LeadNegociacao', 'LeadInviabilidade')
      GROUP BY label ORDER BY count DESC
    `).bind(since).all();

    // Vendas + receita na janela: leads marcados como 'venda' pelo comercial
    // (functions/api/update-lead.js). sale_value pode ser NULL → COALESCE p/ 0.
    // Se a migration 0018 ainda não foi aplicada (colunas status/sale_value
    // inexistentes), cai no fallback zero — o resto do painel segue normal.
    // Total (running) — NÃO filtra por created_at: uma venda pode ser marcada a
    // qualquer momento, inclusive num lead antigo. Contar só as da janela faria a
    // venda "sumir" do KPI. Aqui é o total acumulado de vendas marcadas.
    let vendasRow = { vendas: 0, receita: 0 };
    try {
      vendasRow = await env.DB.prepare(`
        SELECT COUNT(*) AS vendas, COALESCE(SUM(sale_value), 0) AS receita
        FROM funnel_progress
        WHERE is_bot = 0 AND status = 'venda'
      `).first();
    } catch (_) { /* colunas de venda ainda não existem */ }

    const topBairros = await env.DB.prepare(`
      SELECT bairro AS label, cidade, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND bairro IS NOT NULL AND bairro != ''
      GROUP BY bairro, cidade ORDER BY count DESC LIMIT 12
    `).bind(since).all();

    const reached = Number(abandon?.reached || 0);
    const contacted = Number(abandon?.contacted || 0);

    return json({
      days,
      visitors: Number(visitorsRow?.visitors || 0),
      funnel: {
        started: Number(funnel?.started || 0),
        answered_uso: Number(funnel?.answered_uso || 0),
        answered_tipo: Number(funnel?.answered_tipo || 0),
        entered_cep: Number(funnel?.entered_cep || 0),
        reached_result: Number(funnel?.reached_result || 0),
        contacts: Number(funnel?.contacts || 0),
        leads: Number(funnel?.leads || 0),
      },
      uso: usoDist.results || [],
      tipo: tipoDist.results || [],
      viability: viabilityDist.results || [],
      leads_total: Number(leadsTotalRow?.total || 0),
      leads_by_path: leadsByPath.results || [],
      vendas: Number(vendasRow?.vendas || 0),
      receita: Number(vendasRow?.receita || 0),
      whatsapp: {
        reached,
        contacted,
        abandoned: Math.max(0, reached - contacted),
        abandon_rate: reached > 0 ? (reached - contacted) / reached : 0,
      },
      top_bairros: topBairros.results || [],
    });
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw || '', 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
