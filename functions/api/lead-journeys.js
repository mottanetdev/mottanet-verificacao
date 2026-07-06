// GET /api/lead-journeys?key=...&days=30&limit=100
//
// Lista de "leads cadastrados" — UMA linha por ENVIO (não por visitante). Fonte:
// event_log nos eventos por caminho (LeadQualificado/LeadNegociacao/
// LeadInviabilidade), que disparam exatamente uma vez por envio e já carregam o
// caminho no nome. Faz JOIN com funnel_progress (jornada/contato do quiz) e com
// sessions (origem/UTM). Assim cada envio conta separado mesmo no mesmo
// navegador (funnel_progress guarda 1 linha por sessão e seria sobrescrito).

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const days = clampInt(url.searchParams.get('days'), 30, 1, 365);
  const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500);
  const since = Math.floor(Date.now() / 1000) - days * 86400;

  // `withSale` seleciona as colunas do pipeline comercial (migration 0018). Se a
  // migration ainda não foi aplicada, fazemos fallback para NULL — o painel
  // continua carregando os leads normalmente (status no default, valor vazio),
  // sem 500. As colunas ativam sozinhas assim que a migration rodar.
  const query = withSale => `
      SELECT
        e.session_id,
        e.timestamp AS updated_at,
        CASE e.event_name
          WHEN 'LeadQualificado'   THEN 'hot'
          WHEN 'LeadNegociacao'    THEN 'warm'
          WHEN 'LeadInviabilidade' THEN 'cold'
        END AS viability,
        fp.nome,
        COALESCE(NULLIF(e.raw_email, ''), fp.email) AS email,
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
      FROM event_log e
      LEFT JOIN funnel_progress fp ON e.session_id = fp.session_id
      LEFT JOIN sessions s ON e.session_id = s.session_id
      WHERE e.is_bot = 0
        AND e.event_name IN ('LeadQualificado', 'LeadNegociacao', 'LeadInviabilidade')
        AND e.timestamp >= ?
      ORDER BY e.timestamp DESC
      LIMIT ?`;

  try {
    let rows;
    try {
      rows = await env.DB.prepare(query(true)).bind(since, limit).all();
    } catch (_) {
      // Provável "no such column: fp.status" (migration 0018 ainda não aplicada).
      rows = await env.DB.prepare(query(false)).bind(since, limit).all();
    }
    return json({ days, leads: rows.results || [] });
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
