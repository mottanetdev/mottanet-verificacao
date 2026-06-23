// GET /api/lead-journeys?key=...&days=30&limit=100
//
// Lista de "leads cadastrados" (quem preencheu os dados) com a jornada completa
// do quiz. Fonte: funnel_progress (lead_submitted = 1) LEFT JOIN sessions para
// origem/UTM. É a visão orientada a negócio que substitui a tabela técnica de
// eventos no dashboard.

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

  try {
    const rows = await env.DB.prepare(`
      SELECT
        fp.session_id,
        fp.updated_at,
        fp.nome,
        fp.email,
        fp.telefone,
        fp.viability,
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
      ORDER BY fp.updated_at DESC
      LIMIT ?
    `).bind(since, limit).all();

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
