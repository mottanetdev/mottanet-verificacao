// GET /api/versao?key=...&days=30   (ou &from=...&to=..., + ?regional/?atendente)
//
// "Assinatura" dos leads que o perfil vê no período: muda quando entra um lead,
// quando um lead é atualizado pela página ou quando alguém muda status/valor.
// O painel consulta isto a cada 2 minutos e só recarrega tudo quando a
// assinatura muda — assim a tela fica sempre em dia sem reler o banco inteiro
// a cada ciclo (uma consulta curta, só nas linhas de lead do período).

import { resolveRange } from './_range.js';
import { exigir, escopo, resposta } from './_auth.js';

// Posição de cada status nesta lista = código numérico estável do status.
const STATUS_LISTA = ',novo,qualificado,negociacao,parou,venda,perdido,refidelizacao,ja_cliente,inviabilidade,fidelidade,preco,scpc,prazo,taxa,outros,';

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const { perfil, erro } = exigir(env, url.searchParams.get('key'));
  if (erro) return erro;
  const esc = escopo(perfil, url);
  const { since, until } = resolveRange(url, env);

  try {
    const r = await env.DB.prepare(`
      SELECT COUNT(*)                     AS n,
             COALESCE(MAX(fp.updated_at), 0) AS u,
             TOTAL(fp.sale_value)         AS v,
             TOTAL(instr(?, ',' || COALESCE(fp.status, '') || ',') * ((fp.rowid % 997) + 1)) AS s
        FROM funnel_progress fp
       WHERE fp.is_bot = 0
         AND fp.lead_submitted = 1
         AND fp.created_at >= ?
         AND fp.created_at <  ?${esc.and}
    `).bind(STATUS_LISTA, since, until, ...esc.binds).first();
    // Venda marcada HOJE de um lead que chegou antes do período: não aparece na
    // consulta acima, mas muda o gráfico "vendas por atendente" (data da venda).
    let vs = '';
    try {
      const v = await env.DB.prepare(`
        SELECT COUNT(*) AS n, COALESCE(MAX(fp.venda_em), 0) AS m, TOTAL(fp.sale_value) AS t
          FROM funnel_progress fp
         WHERE fp.is_bot = 0 AND fp.lead_submitted = 1 AND fp.status = 'venda'
           AND fp.venda_em >= ? AND fp.venda_em < ?${esc.and}
      `).bind(since, until, ...esc.binds).first();
      vs = `:${v.n}:${v.m}:${v.t}`;
    } catch (_) { vs = ''; }
    return resposta({ versao: `${r.n}:${r.u}:${r.v}:${r.s}${vs}` });
  } catch (err) {
    return resposta({ error: err.message }, 500);
  }
}
