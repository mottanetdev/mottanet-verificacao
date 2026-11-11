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
// leads. Agora são duas varreduras dos visitantes + uma só dos leads:
//
//   1+2. grupos  — série diária, funil, WhatsApp, vendas/receita, distribuições
//                  do quiz e comparativo por atendente, tudo de UMA varredura
//                  agrupada por dia+atendente+respostas (separarGrupos)
//   3. porBairro — top regiões (agrupamento diferente)
//   4. porCidade — leads por cidade; só lê as linhas de lead (índice parcial)
//
// Os números devolvidos são idênticos aos de antes; o que mudou é quantas vezes
// a tabela é lida. Ao mexer aqui, mantenha essa regra: agrupar no SQL e somar em
// JS custa uma varredura; cada consulta nova custa outra.

import { resolveRange, tzOffsetSeconds } from './_range.js';
import { exigir, escopo, permite } from './_auth.js';
import { cidadesAtendidas, chaveCidade, cidadeOficial, RODIZIOS } from '../../config/regionais.js';

export async function onRequestGet(context) {
  const { request, env } = context;

  const url = new URL(request.url);
  const { perfil, erro } = exigir(env, url.searchParams.get('key'));
  if (erro) return erro;
  // Filtro por perfil (atendente só vê o seu) + ?regional= / ?atendente= opcionais.
  // Entra nas 3 consultas como mais um AND — continua sendo 3 varreduras.
  const esc = escopo(perfil, url, '');

  const { since, until, days, from, to } = resolveRange(url, env);
  const tzOffset = tzOffsetSeconds(env.TIMEZONE_OFFSET);

  try {
    // ---- 1+2. UMA varredura para a série diária E para as distribuições.
    // Agrupa por dia + regional/atendente + respostas do quiz. São poucas
    // combinações por dia, então o resultado continua pequeno; somando em JS
    // (separarGrupos) saem as duas visões de antes — a série por dia e as
    // combinações de resposta/atendente — com os MESMOS números. Antes eram duas
    // consultas varrendo exatamente as mesmas linhas.
    // O corte do dia usa o MESMO fuso de _range.js — em UTC, a virada da
    // meia-noite jogaria leads para o dia errado e a série não fecharia com os
    // totais.
    //
    // `withSale`: as colunas do pipeline comercial vêm da migration 0018. Se ela
    // ainda não foi aplicada, refaz sem elas (vendas/receita zerados) em vez de
    // derrubar o painel inteiro — mesmo padrão de api/lead-journeys.js.
    const gruposSql = withSale => `
      SELECT
        strftime('%Y-%m-%d', created_at + ?, 'unixepoch')  AS dia,
        regional, atendente, uso, tipo, viability,
        COUNT(*)                                           AS n,
        SUM(CASE WHEN cep  IS NOT NULL THEN 1 ELSE 0 END)  AS entered_cep,
        SUM(reached_result)                                AS reached_result,
        SUM(contact_clicked)                               AS contacts,
        SUM(lead_submitted)                                AS leads,
        ${withSale
          ? `SUM(CASE WHEN status = 'venda' THEN 1 ELSE 0 END)                        AS vendas,
             COALESCE(SUM(CASE WHEN status = 'venda' THEN sale_value ELSE 0 END), 0) AS receita`
          : `0 AS vendas, 0 AS receita`}
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?${esc.and}
      GROUP BY dia, regional, atendente, uso, tipo, viability`;

    let grupos;
    try {
      grupos = await env.DB.prepare(gruposSql(true)).bind(tzOffset, since, until, ...esc.binds).all();
    } catch (_) {
      // Provável "no such column: status" (migration 0018 ainda não aplicada).
      grupos = await env.DB.prepare(gruposSql(false)).bind(tzOffset, since, until, ...esc.binds).all();
    }
    const { porDia, porResposta } = separarGrupos(grupos.results || []);

    // ---- 3. Top regiões (agrupamento por bairro, não dá para juntar acima).
    const porBairro = await env.DB.prepare(`
      SELECT bairro AS label, cidade, COUNT(*) AS count
      FROM funnel_progress
      WHERE is_bot = 0 AND created_at >= ? AND created_at < ?${esc.and}
        AND bairro IS NOT NULL AND bairro != ''
      GROUP BY bairro, cidade ORDER BY count DESC LIMIT 12
    `).bind(since, until, ...esc.binds).all();

    // ---- 4. Leads por cidade. Só lê as linhas de LEAD (índice parcial
    // idx_funnel_progress_leads, migration 0019) — uma fração dos visitantes —,
    // então não pesa como as outras. Cidades atendidas sem lead entram na hora de
    // montar a resposta (montarCidades), sem consulta.
    const porCidade = await env.DB.prepare(`
      SELECT cidade, uf, regional, atendente,
             COUNT(*)           AS leads,
             SUM(contact_clicked) AS contatos,
             SUM(CASE WHEN status = 'venda' THEN 1 ELSE 0 END)                        AS vendas,
             COALESCE(SUM(CASE WHEN status = 'venda' THEN sale_value ELSE 0 END), 0) AS receita
      FROM funnel_progress
      WHERE is_bot = 0 AND lead_submitted = 1 AND created_at >= ? AND created_at < ?${esc.and}
      GROUP BY cidade, uf, regional, atendente
    `).bind(since, until, ...esc.binds).all();

    // ---- 5. Vendas pela DATA DA VENDA, por atendente (gráfico de barras).
    // O resto do painel conta vendas pela data de chegada do lead; aqui a
    // pergunta é "quanto cada uma vendeu no período", então uma venda fechada
    // hoje de um lead da semana passada entra hoje. Só lê linhas de lead
    // (índice parcial). Vendas antigas sem venda_em (antes da 0019) caem na data
    // de chegada. Se falhar, o gráfico volta a usar o comparativo.
    let vendasPorData = null;
    try {
      const v = await env.DB.prepare(`
        SELECT atendente,
               COUNT(*)                     AS vendas,
               COALESCE(SUM(sale_value), 0) AS receita
        FROM funnel_progress
        WHERE is_bot = 0 AND lead_submitted = 1 AND status = 'venda'
          AND COALESCE(venda_em, created_at) >= ? AND COALESCE(venda_em, created_at) < ?${esc.and}
        GROUP BY atendente
      `).bind(since, until, ...esc.binds).all();
      vendasPorData = (v.results || []).map(r => ({
        atendente: r.atendente, vendas: Number(r.vendas || 0),
        receita: Math.round(Number(r.receita || 0) * 100) / 100,
      }));
    } catch (_) { vendasPorData = null; }

    return json({
      ...montarPayload({
        days, from, to,
        porDia,
        porResposta,
        porBairro: porBairro.results || [],
        cidades: montarCidades(porCidade.results || [], perfil, url),
      }),
      vendas_por_data: vendasPorData,
    });
  } catch (err) {
    return json({ error: err.message }, 500);
  }
}

// Divide as linhas da consulta 1+2 nas duas visões de antes:
//   porDia      — uma linha por dia (visitantes, funil, WhatsApp, leads, vendas)
//   porResposta — uma linha por regional/atendente/uso/tipo/caminho
// Função pura: as somas são as mesmas que o SQL antigo fazia em cada consulta.
export function separarGrupos(rows) {
  const num = v => Number(v || 0);
  const dias = new Map();
  const respostas = new Map();
  for (const r of rows) {
    const n = num(r.n);
    const d = dias.get(r.dia) || { dia: r.dia, visitors: 0, answered_uso: 0, answered_tipo: 0, entered_cep: 0, comecaram: 0,
      reached_result: 0, contacts: 0, leads: 0, wa_reached: 0, wa_contacted: 0, vendas: 0, receita: 0 };
    d.visitors += n;
    if (r.uso != null) d.answered_uso += n;
    if (r.tipo != null) d.answered_tipo += n;
    d.entered_cep += num(r.entered_cep);
    // "Começaram": página antiga = respondeu a 1ª pergunta (uso); página nova (abre
    // no CEP, 06/11/2026) = informou o CEP. Na antiga o CEP só ia junto com o lead,
    // sempre depois do uso, então não conta duas vezes: o grupo com uso conta
    // inteiro, o grupo sem uso conta só quem informou o CEP.
    d.comecaram += r.uso != null ? n : num(r.entered_cep);
    d.reached_result += num(r.reached_result);
    d.contacts += num(r.contacts);
    d.leads += num(r.leads);
    if (r.viability === 'hot' || r.viability === 'warm') {
      d.wa_reached += n;
      d.wa_contacted += num(r.contacts);
    }
    d.vendas += num(r.vendas);
    d.receita += num(r.receita);
    dias.set(r.dia, d);

    const k = [r.regional, r.atendente, r.uso, r.tipo, r.viability].join('|');
    const p = respostas.get(k) || { regional: r.regional, atendente: r.atendente, uso: r.uso, tipo: r.tipo,
      viability: r.viability, n: 0, leads: 0, vendas: 0, receita: 0 };
    p.n += n;
    p.leads += num(r.leads);
    p.vendas += num(r.vendas);
    p.receita += num(r.receita);
    respostas.set(k, p);
  }
  return {
    porDia: [...dias.values()].sort((a, b) => String(a.dia).localeCompare(String(b.dia))),
    porResposta: [...respostas.values()],
  };
}

// Monta a resposta a partir dos resultados das 3 consultas. Função pura, sem
// banco nem rede, para poder ser testada contra a versão antiga linha a linha.
export function montarPayload({ days, from, to, porDia, porResposta, porBairro, cidades = [] }) {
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
      comecaram: soma('comecaram'),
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
    comparativo: comparativo(porResposta),
    cidades,
    daily: porDia.map(r => ({
      dia: r.dia,
      visitantes: num(r.visitors),
      leads: num(r.leads),
    })),
  };
}

// Uma linha por cidade com leads, contatos de WhatsApp, vendas e receita. Grafias
// diferentes da mesma cidade somam na mesma linha (chaveCidade). Cidades
// atendidas que o perfil pode ver aparecem mesmo com zero lead — saber onde NÃO
// está vindo lead também é informação de gestão. Cidades fora da lista (leads
// 'fora de área') aparecem só se tiveram lead.
function montarCidades(rows, perfil, url) {
  const num = v => Number(v || 0);
  const m = new Map();
  for (const c of cidadesAtendidas()) {
    if (!permite(perfil, url, c)) continue;
    m.set(chaveCidade(c.cidade, c.uf), {
      chave: chaveCidade(c.cidade, c.uf), cidade: c.cidade, uf: c.uf,
      // Cidade de regional com rodízio não tem dona única: atendente null e as
      // atendentes do grupo em `donos` (o painel mostra todas).
      regional: c.regional, atendente: c.rodizio ? null : c.atendente,
      rodizio: c.rodizio || null, donos: c.rodizio ? RODIZIOS[c.rodizio] : [c.atendente],
      por_atendente: {}, atendida: true,
      leads: 0, contatos: 0, vendas: 0, receita: 0,
    });
  }
  for (const r of rows) {
    const chave = chaveCidade(r.cidade, r.uf);
    let o = m.get(chave);
    if (!o) {
      const of = cidadeOficial(r.cidade, r.uf);
      o = {
        chave, cidade: of ? of.cidade : (r.cidade || null), uf: of ? of.uf : (r.uf || ''),
        regional: r.regional ?? null, atendente: r.atendente ?? null,
        rodizio: null, donos: r.atendente ? [r.atendente] : [], por_atendente: {}, atendida: !!of,
        leads: 0, contatos: 0, vendas: 0, receita: 0,
      };
      m.set(chave, o);
    }
    o.leads += num(r.leads);
    // Quem de fato recebeu os leads da cidade (o painel mostra isso nas cidades com rodízio).
    if (r.atendente) o.por_atendente[r.atendente] = (o.por_atendente[r.atendente] || 0) + num(r.leads);
    o.contatos += num(r.contatos);
    o.vendas += num(r.vendas);
    o.receita += num(r.receita);
  }
  return [...m.values()]
    .map(o => ({ ...o, receita: Math.round(o.receita * 100) / 100 }))
    .sort((a, b) => b.leads - a.leads || String(a.cidade).localeCompare(String(b.cidade), 'pt-BR'));
}

// Uma linha por regional/atendente (visitantes, leads, vendas, receita), somada
// a partir das mesmas linhas da consulta 2. Linhas antigas sem regional (antes
// do backfill) entram como regional null.
function comparativo(porResposta) {
  const num = v => Number(v || 0);
  const m = new Map();
  porResposta.forEach(r => {
    const k = (r.regional ?? '') + '|' + (r.atendente ?? '');
    const o = m.get(k) || { regional: r.regional ?? null, atendente: r.atendente ?? null, visitantes: 0, leads: 0, vendas: 0, receita: 0 };
    o.visitantes += num(r.n);
    o.leads += num(r.leads);
    o.vendas += num(r.vendas);
    o.receita += num(r.receita);
    m.set(k, o);
  });
  return [...m.values()]
    .map(o => ({ ...o, receita: Math.round(o.receita * 100) / 100 }))
    .sort((a, b) => String(a.regional).localeCompare(String(b.regional)) || num(a.atendente) - num(b.atendente));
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
