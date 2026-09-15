// GET /api/lead-journeys?key=...&days=30&limit=100
//     /api/lead-journeys?key=...&from=2026-08-01&to=2026-08-17&limit=500&offset=500
//
// Lista de "leads cadastrados" — UMA linha por VISITANTE que enviou os dados.
// Fonte: funnel_progress (jornada do quiz, gravada por /funnel — NÃO depende de
// evento de pixel), filtrando `lead_submitted = 1`. JOIN com sessions p/ a
// origem/UTM. Mesmo padrão da api/lead-utms.js. (Antes lia os eventos por caminho
// do event_log; migramos p/ funnel_progress ao enxugar o pixel — só PageView+Lead
// vão pro Meta agora, então os eventos por caminho não existem mais.)

import { resolveRange } from './_range.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const { since, until, days, from, to } = resolveRange(url, env);
  const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500);
  // Paginação: o painel busca página a página até vir menos que `limit`, então
  // período com mais de 500 leads não fica cortado na tabela nem no CSV.
  const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1000000);

  // `withSale` seleciona as colunas do pipeline comercial (migration 0018). Se a
  // migration ainda não foi aplicada, fazemos fallback para NULL — o painel
  // continua carregando os leads normalmente (status no default, valor vazio),
  // sem 500. As colunas ativam sozinhas assim que a migration rodar.
  const query = withSale => `
      SELECT
        fp.session_id,
        fp.updated_at,
        fp.viability,
        fp.nome,
        fp.email,
        fp.telefone,
        ${withSale ? 'fp.status, fp.sale_value,' : 'NULL AS status, NULL AS sale_value,'}
        fp.uso,
        fp.tipo,
        fp.cep,
        fp.bairro,
        fp.cidade,
        fp.uf,
        fp.distance_m,
        fp.contact_clicked,
        s.utm_source,
        s.utm_medium,
        s.utm_campaign,
        s.utm_content,
        s.utm_term,
        s.landing_url
      FROM funnel_progress fp
      LEFT JOIN sessions s ON fp.session_id = s.session_id
      WHERE fp.is_bot = 0
        AND fp.lead_submitted = 1
        AND fp.created_at >= ?
        AND fp.created_at <  ?
      -- Ordem estável p/ paginar: created_at nunca muda (updated_at muda a cada
      -- passo do quiz e embaralharia as páginas). O painel reordena por
      -- updated_at na hora de mostrar.
      ORDER BY fp.created_at DESC, fp.session_id DESC
      LIMIT ? OFFSET ?`;

  try {
    let rows;
    try {
      rows = await env.DB.prepare(query(true)).bind(since, until, limit, offset).all();
    } catch (_) {
      // Provável "no such column: fp.status" (migration 0018 ainda não aplicada).
      rows = await env.DB.prepare(query(false)).bind(since, until, limit, offset).all();
    }
    return json({ days, from, to, leads: rows.results || [] });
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
