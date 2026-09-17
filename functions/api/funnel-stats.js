// GET /api/funnel-stats?key=...&days=30
//     /api/funnel-stats?key=...&from=2026-08-01&to=2026-08-17
//
// Aggregates the lead-quiz journey from funnel_progress (one row per visitor,
// written by functions/funnel.js). Powers the leads dashboard: journey funnel,
// quiz answer breakdowns (uso / tipo / viability), WhatsApp abandonment, and
// top regions. Bots are excluded.

import { resolveRange, tzOffsetSeconds } from './_range.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const { since, until, days, from, to } = resolveRange(url, env);

  try {
    // Visitas REAIS = quem carregou a página e rodou o JS (fireFunnel('start')
    // grava em funnel_progress), excluindo bots. NÃO usar COUNT(sessions): o
    // middleware grava uma sessão em toda requisição HTML server-side, inclusive
    // bots/preview/crawlers, o que inflava muito a métrica.
    const visitorsRow = await env.DB.prepare(
      `SELECT COUNT(*) AS visitors FROM funnel_progress
       WHERE is_bot = 0 AND created_at >= ? AND created_at < ?`
    ).bind(since, until).first();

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
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
    `).bind(since, until).first();

    const usoDist = await env.DB.prepare(`
      SELECT uso AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ? AND uso IS NOT NULL
      GROUP BY uso ORDER BY count DESC
    `).bind(since, until).all();

    const tipoDist = await env.DB.prepare(`
      SELECT tipo AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ? AND tipo IS NOT NULL
      GROUP BY tipo ORDER BY count DESC
    `).bind(since, until).all();

    const viabilityDist = await env.DB.prepare(`
      SELECT viability AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ? AND viability IS NOT NULL
      GROUP BY viability ORDER BY count DESC
    `).bind(since, until).all();

    // WhatsApp abandonment among viable results (hot/warm): reached the result
    // but never clicked through to WhatsApp.
    const abandon = await env.DB.prepare(`
      SELECT
        COUNT(*)             AS reached,
        SUM(contact_clicked) AS contacted
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ? AND viability IN ('hot','warm')
    `).bind(since, until).first();

    // Total de leads e leads por caminho — da jornada interna (funnel_progress,
    // lead_submitted=1), NÃO do event_log. O pixel foi enxugado (só PageView+Lead
    // vão pro Meta), então os eventos por caminho não existem mais. Mesmo padrão
    // da api/lead-utms.js; fica alinhado ao estágio "Virou lead" do funil.
    const leadsTotalRow = await env.DB.prepare(`
      SELECT COUNT(*) AS total FROM funnel_progress
      WHERE is_bot = 0 AND lead_submitted = 1
        AND created_at >= ? AND created_at < ?
    `).bind(since, until).first();

    const leadsByPath = await env.DB.prepare(`
      SELECT viability AS label, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND lead_submitted = 1
        AND created_at >= ? AND created_at < ?
        AND viability IS NOT NULL
      GROUP BY viability ORDER BY count DESC
    `).bind(since, until).all();

    // Vendas + receita na janela: leads marcados como 'venda' pelo comercial
    // (functions/api/update-lead.js). sale_value pode ser NULL → COALESCE p/ 0.
    // Se a migration 0018 ainda não foi aplicada (colunas status/sale_value
    // inexistentes), cai no fallback zero — o resto do painel segue normal.
    //
    // A janela é por `created_at` (data de ENTRADA do lead), igual a todos os
    // outros KPIs da tela — assim os oito cartões falam do mesmo conjunto de
    // leads e o filtro de período move todos juntos. Consequência conhecida:
    // marcar hoje a venda de um lead antigo faz ela contar no período em que o
    // lead entrou, não em hoje. Contar por data de fechamento exigiria uma
    // coluna nova (update-lead.js hoje não registra QUANDO a venda foi marcada).
    let vendasRow = { vendas: 0, receita: 0 };
    try {
      vendasRow = await env.DB.prepare(`
        SELECT COUNT(*) AS vendas, COALESCE(SUM(sale_value), 0) AS receita
        FROM funnel_progress
        WHERE is_bot = 0 AND status = 'venda'
          AND created_at >= ? AND created_at < ?
      `).bind(since, until).first();
    } catch (_) { /* colunas de venda ainda não existem */ }

    const topBairros = await env.DB.prepare(`
      SELECT bairro AS label, cidade, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
        AND bairro IS NOT NULL AND bairro != ''
      GROUP BY bairro, cidade ORDER BY count DESC LIMIT 12
    `).bind(since, until).all();

    // Série diária (visitantes e leads por dia) para o gráfico de evolução da aba
    // Indicadores. O corte do dia usa o MESMO fuso de _range.js — se agrupasse em
    // UTC, a virada da meia-noite jogaria leads para o dia errado e a soma da série
    // não fecharia com os totais acima.
    const tzOffset = tzOffsetSeconds(env.TIMEZONE_OFFSET);
    const daily = await env.DB.prepare(`
      SELECT
        strftime('%Y-%m-%d', created_at + ?, 'unixepoch') AS dia,
        COUNT(*)                                          AS visitantes,
        SUM(lead_submitted)                               AS leads
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
      GROUP BY dia ORDER BY dia
    `).bind(tzOffset, since, until).all();

    const reached = Number(abandon?.reached || 0);
    const contacted = Number(abandon?.contacted || 0);

    return json({
      days,
      from,
      to,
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
      daily: (daily.results || []).map(r => ({
        dia: r.dia,
        visitantes: Number(r.visitantes || 0),
        leads: Number(r.leads || 0),
      })),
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
