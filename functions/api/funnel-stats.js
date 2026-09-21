// GET /api/funnel-stats?key=...&days=30
//     /api/funnel-stats?key=...&from=2026-08-01&to=2026-08-17
//
// Aggregates the lead-quiz journey from funnel_progress (one row per visitor,
// written by functions/funnel.js). Powers the leads dashboard: journey funnel,
// quiz answer breakdowns (uso / tipo / viability), WhatsApp abandonment, and
// top regions. Bots are excluded.
//
// CUSTO DE LEITURA — por que são só 3 consultas.
// Este endpoint já usou 11 consultas separadas, todas varrendo funnel_progress
// com exatamente o mesmo filtro de data para devolver um punhado de números.
// Com o painel sendo aberto ~200x/dia isso sozinho passou de 6 milhões de linhas
// lidas por dia e estourou o limite do D1, derrubando o painel E a gravação de
// leads. Agora é uma varredura por finalidade:
//
//   1. porDia    — totais e série diária (era: visitantes, funil, WhatsApp,
//                  total de leads, vendas/receita e série diária = 6 consultas)
//   2. porResposta — distribuições do quiz (era: uso, tipo, viability e
//                  leads por caminho = 4 consultas)
//   3. porBairro — top regiões (1 consulta, agrupamento diferente)
//
// Os números devolvidos são idênticos aos de antes; o que mudou é quantas vezes
// a tabela é lida. Ao mexer aqui, mantenha essa regra: agrupar no SQL e somar em
// JS custa uma varredura; cada consulta nova custa outra.

import { resolveRange, tzOffsetSeconds } from './_range.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const key = url.searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

  const { since, until, days, from, to } = resolveRange(url, env);
  const tzOffset = tzOffsetSeconds(env.TIMEZONE_OFFSET);

  try {
    // ---- 1. Uma linha por DIA, com todos os totais do período.
    // Somando as linhas em JS temos visitantes, etapas do funil, WhatsApp,
    // total de leads e vendas/receita; as linhas em si já são a série diária.
    // O corte do dia usa o MESMO fuso de _range.js — em UTC, a virada da
    // meia-noite jogaria leads para o dia errado e a série não fecharia com os
    // totais.
    //
    // `withSale`: as colunas do pipeline comercial vêm da migration 0018. Se ela
    // ainda não foi aplicada, refaz sem elas (vendas/receita zerados) em vez de
    // derrubar o painel inteiro — mesmo padrão de api/lead-journeys.js.
    const porDiaSql = withSale => `
      SELECT
        strftime('%Y-%m-%d', created_at + ?, 'unixepoch')  AS dia,
        COUNT(*)                                           AS visitors,
        SUM(CASE WHEN uso  IS NOT NULL THEN 1 ELSE 0 END)  AS answered_uso,
        SUM(CASE WHEN tipo IS NOT NULL THEN 1 ELSE 0 END)  AS answered_tipo,
        SUM(CASE WHEN cep  IS NOT NULL THEN 1 ELSE 0 END)  AS entered_cep,
        SUM(reached_result)                                AS reached_result,
        SUM(contact_clicked)                               AS contacts,
        SUM(lead_submitted)                                AS leads,
        SUM(CASE WHEN viability IN ('hot','warm') THEN 1 ELSE 0 END)               AS wa_reached,
        SUM(CASE WHEN viability IN ('hot','warm') THEN contact_clicked ELSE 0 END) AS wa_contacted,
        ${withSale
          ? `SUM(CASE WHEN status = 'venda' THEN 1 ELSE 0 END)                        AS vendas,
             COALESCE(SUM(CASE WHEN status = 'venda' THEN sale_value ELSE 0 END), 0) AS receita`
          : `0 AS vendas, 0 AS receita`}
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
      GROUP BY dia ORDER BY dia`;

    let porDia;
    try {
      porDia = await env.DB.prepare(porDiaSql(true)).bind(tzOffset, since, until).all();
    } catch (_) {
      // Provável "no such column: status" (migration 0018 ainda não aplicada).
      porDia = await env.DB.prepare(porDiaSql(false)).bind(tzOffset, since, until).all();
    }

    // ---- 2. Uma linha por combinação de respostas do quiz.
    // São poucas combinações (4 usos × 2 tipos × 4 caminhos), então o resultado é
    // pequeno e dá para derivar as três distribuições e os leads por caminho.
    const porResposta = await env.DB.prepare(`
      SELECT uso, tipo, viability,
             COUNT(*)            AS n,
             SUM(lead_submitted) AS leads
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
      GROUP BY uso, tipo, viability
    `).bind(since, until).all();

    // ---- 3. Top regiões (agrupamento por bairro, não dá para juntar acima).
    const porBairro = await env.DB.prepare(`
      SELECT bairro AS label, cidade, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?
        AND bairro IS NOT NULL AND bairro != ''
      GROUP BY bairro, cidade ORDER BY count DESC LIMIT 12
    `).bind(since, until).all();

    return json(montarPayload({
      days, from, to,
      porDia: porDia.results || [],
      porResposta: porResposta.results || [],
      porBairro: porBairro.results || [],
    }));
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

// Monta a resposta a partir dos resultados das 3 consultas. Função pura, sem
// banco nem rede, para poder ser testada contra a versão antiga linha a linha.
export function montarPayload({ days, from, to, porDia, porResposta, porBairro }) {
  const num = v => Number(v || 0);
  const soma = campo => porDia.reduce((s, r) => s + num(r[campo]), 0);

  // Distribuições derivadas das combinações de resposta.
  const acumular = (chave, valor) => {
    const m = new Map();
    porResposta.forEach(r => {
      const label = r[chave];
      if (label == null) return;              // mesma regra do "IS NOT NULL" antigo
      const v = num(r[valor]);
      m.set(label, (m.get(label) || 0) + v);
    });
    // Ordena por contagem desc; empate resolvido pelo rótulo, para a ordem ser
    // estável entre chamadas (o SQL antigo deixava empate em ordem arbitrária).
    return [...m.entries()]
      .map(([label, count]) => ({ label, count }))
      .filter(r => r.count > 0)
      .sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
  };

  const reached = soma('wa_reached');
  const contacted = soma('wa_contacted');

  return {
    days,
    from,
    to,
    visitors: soma('visitors'),
    funnel: {
      started: soma('visitors'),              // era COUNT(*) na mesma janela
      answered_uso: soma('answered_uso'),
      answered_tipo: soma('answered_tipo'),
      entered_cep: soma('entered_cep'),
      reached_result: soma('reached_result'),
      contacts: soma('contacts'),
      leads: soma('leads'),
    },
    uso: acumular('uso', 'n'),
    tipo: acumular('tipo', 'n'),
    viability: acumular('viability', 'n'),
    leads_total: soma('leads'),
    leads_by_path: acumular('viability', 'leads'),
    vendas: soma('vendas'),
    // Arredondado ao centavo: a soma vem de valores decimais somados por dia e
    // depois em JS, o que deixa ruído de ponto flutuante na 12ª casa
    // (10451.299999999992). O valor em reais é o mesmo — só sem o lixo.
    receita: Math.round(soma('receita') * 100) / 100,
    whatsapp: {
      reached,
      contacted,
      abandoned: Math.max(0, reached - contacted),
      abandon_rate: reached > 0 ? (reached - contacted) / reached : 0,
    },
    top_bairros: porBairro,
    daily: porDia.map(r => ({
      dia: r.dia,
      visitantes: num(r.visitors),
      leads: num(r.leads),
    })),
  };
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
