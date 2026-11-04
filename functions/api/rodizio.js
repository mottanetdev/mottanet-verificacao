// GET  /api/rodizio?key=...                 -> estado do rodízio de cada regional
// POST /api/rodizio  { key, atendente, ativa } -> pausa (ativa:false) ou reativa
//
// Só Marketing e administrador (exigir veTudo): atendente recebe 403. Pausar tira a
// atendente da fila do rodízio (folga, almoço); reativar a devolve. Quem volta
// recebe UM lead e a alternância segue normal (sem compensar o que ficou para
// trás) — ver proximaDoRodizio() em functions/funnel.js.
//
// Resposta do GET:
//   { grupos: { r2: [ { atendente, nome, ativa, ultimo_em, leads_hoje, proxima } ] } }
// `proxima` marca quem recebe o próximo lead (menor seq entre as ativas).

import { exigir, resposta } from './_auth.js';
import { tzOffsetSeconds } from './_range.js';
import { ATENDENTES, RODIZIOS } from '../../config/regionais.js';

export async function onRequestGet({ request, env }) {
  const key = new URL(request.url).searchParams.get('key');
  const { erro } = exigir(env, key, { veTudo: true });
  if (erro) return erro;
  try {
    return resposta(await estado(env));
  } catch (err) {
    return resposta({ error: err.message }, 500);
  }
}

export async function onRequestPost({ request, env }) {
  let body = {};
  try { body = await request.json(); } catch (_) {}
  const key = body.key || new URL(request.url).searchParams.get('key');
  const { erro } = exigir(env, key, { veTudo: true });
  if (erro) return erro;

  const atendente = parseInt(body.atendente, 10);
  const grupo = Object.keys(RODIZIOS).find(g => RODIZIOS[g].includes(atendente));
  if (!grupo) return resposta({ error: 'atendente fora de qualquer rodízio' }, 400);
  if (typeof body.ativa !== 'boolean') return resposta({ error: 'ativa deve ser true ou false' }, 400);

  try {
    const r = await env.DB.prepare('UPDATE rodizio_atendentes SET ativa = ? WHERE atendente = ?')
      .bind(body.ativa ? 1 : 0, atendente).run();
    if (!(r?.meta?.changes > 0)) return resposta({ error: 'atendente não cadastrada no rodízio' }, 404);
    return resposta(await estado(env));
  } catch (err) {
    return resposta({ error: err.message }, 500);
  }
}

export function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

async function estado(env) {
  const linhas = (await env.DB.prepare(
    'SELECT atendente, grupo, ativa, seq, ultimo_em FROM rodizio_atendentes ORDER BY grupo, atendente'
  ).all()).results || [];
  // Leads que cada uma recebeu hoje (a meia-noite segue o fuso do painel).
  const desde = inicioDoDia(env);
  const hoje = (await env.DB.prepare(
    `SELECT atendente, COUNT(*) AS n FROM funnel_progress
      WHERE lead_submitted = 1 AND is_bot = 0 AND created_at >= ? AND atendente IN (${linhas.map(() => '?').join(',') || 'NULL'})
      GROUP BY atendente`
  ).bind(desde, ...linhas.map(l => l.atendente)).all()).results || [];
  const porAtendente = Object.fromEntries(hoje.map(h => [h.atendente, h.n]));

  const grupos = {};
  for (const g of Object.keys(RODIZIOS)) {
    const membros = linhas.filter(l => l.grupo === g);
    const ativas = membros.filter(m => m.ativa === 1).sort((a, b) => a.seq - b.seq || a.atendente - b.atendente);
    grupos[g] = membros.map(m => ({
      atendente: m.atendente,
      nome: ATENDENTES[m.atendente].nome,
      ativa: m.ativa === 1,
      ultimo_em: m.ultimo_em || null,
      leads_hoje: porAtendente[m.atendente] || 0,
      proxima: ativas.length > 0 && ativas[0].atendente === m.atendente,
    }));
  }
  return { grupos };
}

// Meia-noite de hoje no fuso do recipient (TIMEZONE_OFFSET, padrão -03:00).
function inicioDoDia(env) {
  const off = tzOffsetSeconds(env.TIMEZONE_OFFSET);
  const agora = Math.floor(Date.now() / 1000);
  return agora - (((agora + off) % 86400) + 86400) % 86400;
}
