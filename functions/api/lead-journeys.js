// GET /api/lead-journeys?key=...&days=30&limit=100
//     /api/lead-journeys?key=...&from=2026-08-01&to=2026-08-17&limit=500&cursor=<proximo>
//
// Lista de "leads cadastrados" — UMA linha por VISITANTE que enviou os dados.
// Fonte: funnel_progress (jornada do quiz, gravada por /funnel — NÃO depende de
// evento de pixel), filtrando `lead_submitted = 1`. JOIN com sessions p/ a
// origem/UTM. Mesmo padrão da api/lead-utms.js. (Antes lia os eventos por caminho
// do event_log; migramos p/ funnel_progress ao enxugar o pixel — só PageView+Lead
// vão pro Meta agora, então os eventos por caminho não existem mais.)

import { resolveRange } from './_range.js';
import { exigir, escopo } from './_auth.js';
import { chaveCidade } from '../../config/regionais.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const { perfil, erro } = exigir(env, url.searchParams.get('key'));
  if (erro) return erro;
  // Atendente só recebe os leads dela; administrador e marketing, todos.
  const esc = escopo(perfil, url);

  const { since, until, days, from, to } = resolveRange(url, env);
  const limit = clampInt(url.searchParams.get('limit'), 100, 1, 500);
  // Paginação por MARCADOR (keyset): cada página devolve `proximo` (created_at e
  // session_id da última linha) e a seguinte começa logo depois dele. Com OFFSET
  // o banco relia e descartava todas as páginas anteriores a cada nova página —
  // o custo crescia ao quadrado com o número de leads. Assim cada página lê só
  // as suas linhas. Período com mais de 500 leads continua inteiro na tabela/CSV.
  const cursor = lerCursor(url.searchParams.get('cursor'));
  const cursorSql = cursor ? ' AND (fp.created_at < ? OR (fp.created_at = ? AND fp.session_id < ?))' : '';
  const cursorBinds = cursor ? [cursor.criado, cursor.criado, cursor.sessao] : [];

  // `withSale` seleciona as colunas do pipeline comercial (migration 0018). Se a
  // migration ainda não foi aplicada, fazemos fallback para NULL — o painel
  // continua carregando os leads normalmente (status no default, valor vazio),
  // sem 500. As colunas ativam sozinhas assim que a migration rodar.
  const query = (withSale, withEnd) => `
      SELECT
        fp.session_id,
        fp.created_at,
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
        fp.regional,
        fp.atendente,
        fp.venda_em,
        ${withEnd ? 'fp.rua, fp.numero, fp.geo_fonte,' : 'NULL AS rua, NULL AS numero, NULL AS geo_fonte,'}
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
        AND fp.created_at <  ?${esc.and}${cursorSql}
      -- Ordem estável p/ paginar: created_at nunca muda (updated_at muda a cada
      -- passo do quiz e embaralharia as páginas). O painel reordena por
      -- updated_at na hora de mostrar.
      ORDER BY fp.created_at DESC, fp.session_id DESC
      LIMIT ?`;

  try {
    const binds = [since, until, ...esc.binds, ...cursorBinds, limit];
    let rows;
    // Colunas opcionais: endereço (migration 0025) e pipeline comercial (0018).
    // Se ainda não existirem no banco, cai para a consulta sem elas.
    try {
      rows = await env.DB.prepare(query(true, true)).bind(...binds).all();
    } catch (_) {
      try {
        rows = await env.DB.prepare(query(true, false)).bind(...binds).all();
      } catch (__) {
        rows = await env.DB.prepare(query(false, false)).bind(...binds).all();
      }
    }
    // `cidade_chave` = mesma chave de /api/funnel-stats (cidades), para o painel
    // filtrar a lista ao clicar numa cidade mesmo com grafias diferentes.
    const leads = (rows.results || []).map(l => ({ ...l, cidade_chave: chaveCidade(l.cidade, l.uf) }));
    await marcarRepetidos(env, leads);
    const ultimo = leads[leads.length - 1];
    const proximo = leads.length === limit && ultimo ? `${ultimo.created_at}:${ultimo.session_id}` : null;
    return json({ days, from, to, leads, proximo });
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

// Mesma pessoa em mais de um envio (decisão do usuário em 05/11/2026: só um SELO
// na lista, as contagens não mudam — cada envio continua sendo um lead, como no
// Meta). Mesmo telefone (8 últimos dígitos) ou mesmo e-mail em outro lead dos
// últimos 120 dias, de qualquer atendente. Uma consulta só, pelo índice parcial
// de leads. `repetido` = { vezes, atendentes: [outras atendentes] } ou ausente.
// Falha aqui nunca derruba a lista.
const JANELA_REPETIDO = 120 * 86400;
async function marcarRepetidos(env, leads) {
  if (!leads.length) return;
  try {
    const desde = Math.floor(Date.now() / 1000) - JANELA_REPETIDO;
    const todos = (await env.DB.prepare(`
      SELECT session_id, telefone, email, atendente FROM funnel_progress
       WHERE lead_submitted = 1 AND is_bot = 0 AND created_at >= ?
    `).bind(desde).all()).results || [];
    const porChave = new Map();
    const chaves = l => {
      const k = [];
      const tel = String(l.telefone || '').replace(/\D/g, '').slice(-8);
      if (tel.length === 8) k.push('t' + tel);
      const em = String(l.email || '').trim().toLowerCase();
      if (em.includes('@')) k.push('e' + em);
      return k;
    };
    for (const l of todos) for (const k of chaves(l)) (porChave.get(k) || porChave.set(k, new Map()).get(k)).set(l.session_id, l.atendente);
    for (const l of leads) {
      const outros = new Map();
      for (const k of chaves(l)) for (const [sid, at] of porChave.get(k) || []) if (sid !== l.session_id) outros.set(sid, at);
      if (outros.size) {
        const ats = [...new Set([...outros.values()].filter(a => a && a !== l.atendente))];
        l.repetido = { vezes: outros.size + 1, atendentes: ats };
      }
    }
  } catch (_) { /* sem selo, a lista segue */ }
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

// "<created_at>:<session_id>" -> { criado, sessao } (ou null se inválido).
// session_id é um UUID (sem ":"), então o primeiro ":" separa os dois.
function lerCursor(raw) {
  if (!raw) return null;
  const i = raw.indexOf(':');
  if (i <= 0) return null;
  const criado = parseInt(raw.slice(0, i), 10);
  const sessao = raw.slice(i + 1);
  if (Number.isNaN(criado) || !sessao) return null;
  return { criado, sessao };
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw || '', 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
