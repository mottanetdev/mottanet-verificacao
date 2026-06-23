// GET /api/lead-utms?key=...&days=30
//
// "De onde vêm os leads": agrega os leads cadastrados (funnel_progress
// lead_submitted=1) pela atribuição da sessão de origem (sessions.utm_*),
// em cada dimensão (source/medium/campaign/content/term). Para cada valor
// retorna total de leads e quantos foram QUALIFICADOS (viability='hot') —
// chave para avaliar campanhas de Meta Ads.

const DIMENSIONS = {
  source: 'utm_source',
  medium: 'utm_medium',
  campaign: 'utm_campaign',
  content: 'utm_content',
  term: 'utm_term',
};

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
    const out = {};
    // Column names come from a fixed allowlist (DIMENSIONS) — never from user
    // input — so this interpolation is safe.
    for (const [dim, col] of Object.entries(DIMENSIONS)) {
      const rows = await env.DB.prepare(`
        SELECT
          COALESCE(NULLIF(s.${col}, ''), '(direto)') AS value,
          COUNT(*) AS leads,
          SUM(CASE WHEN fp.viability = 'hot' THEN 1 ELSE 0 END) AS qualificados
        FROM funnel_progress fp
        LEFT JOIN sessions s ON fp.session_id = s.session_id
        WHERE fp.is_bot = 0 AND fp.lead_submitted = 1 AND fp.created_at >= ?
        GROUP BY value
        ORDER BY leads DESC
        LIMIT 50
      `).bind(since).all();
      out[dim] = rows.results || [];
    }

    return json({ days, dimensions: out });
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
