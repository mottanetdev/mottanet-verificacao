// GET /api/lead-utms?key=...&days=30
//     /api/lead-utms?key=...&from=2026-08-01&to=2026-08-17
//
// "De onde vêm os leads": agrega os leads cadastrados (funnel_progress
// lead_submitted=1) pela atribuição da sessão de origem (sessions.utm_*),
// em cada dimensão (source/medium/campaign/content/term). Para cada valor
// retorna total de leads e quantos foram QUALIFICADOS (viability='hot') —
// chave para avaliar campanhas de Meta Ads.

import { resolveRange } from './_range.js';
import { exigir, escopo } from './_auth.js';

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
  const { perfil, erro } = exigir(env, url.searchParams.get('key'));
  if (erro) return erro;
  const esc = escopo(perfil, url);

  const { since, until, days, from, to } = resolveRange(url, env);

  try {
    // UMA consulta agrupada pelas 5 UTMs juntas (antes era uma por dimensão,
    // cada uma relendo os mesmos leads — a maior fonte de leitura do painel).
    // As 5 tabelas saem somando essas combinações em JS (porDimensao).
    // Column names come from a fixed allowlist (DIMENSIONS) — never from user
    // input — so this interpolation is safe.
    const cols = Object.entries(DIMENSIONS)
      .map(([dim, col]) => `COALESCE(NULLIF(s.${col}, ''), '(direto)') AS ${dim}`)
      .join(',\n          ');
    const rows = await env.DB.prepare(`
        SELECT
          ${cols},
          COUNT(*) AS leads,
          SUM(CASE WHEN fp.viability = 'hot' THEN 1 ELSE 0 END) AS qualificados
        FROM funnel_progress fp
        LEFT JOIN sessions s ON fp.session_id = s.session_id
        WHERE fp.is_bot = 0 AND fp.lead_submitted = 1
          AND fp.created_at >= ? AND fp.created_at < ?${esc.and}
        GROUP BY ${Object.keys(DIMENSIONS).join(', ')}
      `).bind(since, until, ...esc.binds).all();

    return json({ days, from, to, dimensions: porDimensao(rows.results || []) });
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

// Soma as combinações de UTM em uma tabela por dimensão: mesmo formato e mesma
// ordem de antes (leads desc, no máximo 50 linhas por dimensão).
export function porDimensao(rows) {
  const out = {};
  for (const dim of Object.keys(DIMENSIONS)) {
    const m = new Map();
    for (const r of rows) {
      const o = m.get(r[dim]) || { value: r[dim], leads: 0, qualificados: 0 };
      o.leads += Number(r.leads || 0);
      o.qualificados += Number(r.qualificados || 0);
      m.set(r[dim], o);
    }
    out[dim] = [...m.values()]
      .sort((a, b) => b.leads - a.leads || String(a.value).localeCompare(String(b.value)))
      .slice(0, 50);
  }
  return out;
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
