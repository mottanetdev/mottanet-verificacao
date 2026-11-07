// GET /api/campanhas?key=...&days=30   (ou &from=YYYY-MM-DD&to=YYYY-MM-DD; &atualizar=1)
//     &plataforma=meta|google  → visão só de uma plataforma (sem = visão geral)
//     &leve=1  → sem buscar o Meta e sem alcance (usado para o período anterior,
//                que o painel mostra só como comparação nos indicadores)
//
// Aba "Campanhas" do painel (só Gestão e administrador; o Marketing NÃO vê): o gasto, as
// impressões e os cliques de cada campanha (ad_spend, vindos do Meta/Google) ao
// lado dos leads REAIS do painel no mesmo período (funnel_progress + UTMs).
// O custo por lead sai daqui, não do Gerenciador: os leads são os do painel.
//
// Ligação gasto ↔ lead:
//   Meta   — utm_campaign = nome da campanha ({{campaign.name}} nos parâmetros de URL)
//   Google — utm_campaign = ID ({campaignid}) ou, no Performance Max, utm_content = ID
// Lead que não casa com nenhuma campanha com gasto aparece na própria linha
// (ex.: orgânico do anúncio, direto), para a soma da tabela bater com o painel.
//
// Atualização: se o último sync do Meta tem mais de 1 hora (ou ?atualizar=1, no
// máximo 1x por minuto), busca os dados do Meta antes de responder.

import { exigir, resposta } from './_auth.js';
import { resolveRange, tzOffsetSeconds } from './_range.js';
import { sincronizarMeta, metaConfigurado, alcanceMeta } from './_sync-meta.js';
import { DIRETORES, regionalDaCampanha, cidadeDoConjunto, chaveCidade, cidadeOficial, resolver } from '../../config/regionais.js';
import { atualizarCambio, cotacoes } from './_cambio.js';

const UMA_HORA = 3600;
const VIAVEIS = new Set(['hot', 'warm', 'manual']);
const META_FONTES = new Set(['fb', 'facebook', 'ig', 'instagram', 'an', 'msg', 'messenger']);

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const { erro } = exigir(env, url.searchParams.get('key'), { veCampanhas: true });
  if (erro) return erro;

  const { since, until, days, from, to } = resolveRange(url, env);
  // Visão: geral (tudo) ou só uma plataforma. Na visão de uma plataforma TUDO é
  // recalculado só com ela: gasto, leads (origem Meta = pago + orgânico do
  // anúncio; Google = google), diretores, cidades e série diária.
  const pl = String(url.searchParams.get('plataforma') || '').toLowerCase();
  const plataforma = pl === 'meta' || pl === 'google' ? pl : null;
  const leve = url.searchParams.get('leve') === '1';
  const daPlataforma = g => !plataforma || g.platform === plataforma;
  const leadDaPlataforma = ld => {
    if (!plataforma) return true;
    const o = origem(ld);
    return plataforma === 'meta' ? (o === 'meta' || o === 'meta_organico') : o === 'google';
  };
  const off = tzOffsetSeconds(env.TIMEZONE_OFFSET);
  const dia = t => new Date((t + off) * 1000).toISOString().slice(0, 10);
  const agora = Math.floor(Date.now() / 1000);
  const dIni = dia(since);
  // Nos atalhos (?days=N) o período termina "amanhã" por folga (_range.js); a
  // série diária e o gasto param em hoje.
  const dFim = [dia(until - 1), dia(agora)].sort()[0];

  try {
    // 1) Dados do Meta frescos (no máximo 1 busca por hora; manual 1x por minuto).
    let meta = await estadoSync(env, 'meta');
    let sincronizou = false;
    const hojeConta = dia(agora);
    const semanaAtras = dia(agora - 7 * 86400);
    const limiteAtras = dia(agora - 400 * 86400); // nunca busca mais de ~13 meses para trás
    if (metaConfigurado(env) && !leve) {
      const desdeTentativa = agora - (meta.tentativa || 0);
      const forcar = url.searchParams.get('atualizar') === '1' && desdeTentativa > 60;
      const vencido = agora - (meta.ok || 0) > UMA_HORA && desdeTentativa > 600;
      if (forcar || vencido || !meta.tentativa) {
        // Últimos 7 dias (o Meta ainda ajusta números recentes) ou, se ninguém abriu
        // o painel por mais tempo, desde o último dia já buscado (sem buraco).
        let ini = semanaAtras;
        if (meta.ate) { const r = menosDias(meta.ate, 2); if (r < ini) ini = r; }
        if (ini < limiteAtras) ini = limiteAtras;
        await sincronizarMeta(env, ini, hojeConta);
        meta = await estadoSync(env, 'meta');
        sincronizou = true;
      }
    }
    // Período pedido começa antes do 1º dia já buscado: completa o que falta (em
    // blocos de 31 dias, do mais novo para o mais antigo, até 3 blocos por abertura).
    // Vale também para o período anterior da comparação (leve=1).
    if (metaConfigurado(env) && meta.desde) {
      const alvo = dIni < limiteAtras ? limiteAtras : dIni;
      if (alvo < meta.desde && (sincronizou || agora - (meta.tentativa || 0) > 30)) {
        let fim = menosDias(meta.desde, 1);
        for (let b = 0; b < 3 && fim >= alvo; b++) {
          let ini = menosDias(fim, 30);
          if (ini < alvo) ini = alvo;
          const r = await sincronizarMeta(env, ini, fim);
          if (!r.ok) break;
          fim = menosDias(ini, 1);
        }
        meta = await estadoSync(env, 'meta');
        sincronizou = true;
      }
    }

    // 2) Gasto por campanha e por dia no período.
    const gastosDiaTodos = (await env.DB.prepare(`
      SELECT platform, date, campaign_id, MAX(campaign_name) AS campaign_name, MAX(currency) AS currency,
             SUM(spend_cents) AS spend_cents, SUM(impressions) AS impressions, SUM(clicks) AS clicks
        FROM ad_spend
       WHERE date >= ? AND date <= ?
       GROUP BY platform, date, campaign_id
    `).bind(dIni, dFim).all()).results || [];
    const gastosDia = gastosDiaTodos.filter(daPlataforma);

    // Gasto por conjunto e por dia (custo por cidade). Sem a tabela (migration
    // 0024 ainda não aplicada) a aba funciona, só sem o ranking por cidade.
    let conjuntosDia = [];
    try {
      conjuntosDia = (await env.DB.prepare(`
        SELECT platform, date, campaign_id, MAX(campaign_name) AS campaign_name, adset_id, MAX(adset_name) AS adset_name,
               MAX(currency) AS currency, SUM(spend_cents) AS spend_cents, SUM(impressions) AS impressions, SUM(clicks) AS clicks
          FROM ad_spend_conjunto
         WHERE date >= ? AND date <= ?
         GROUP BY platform, date, adset_id
      `).bind(dIni, dFim).all()).results || [];
      conjuntosDia = conjuntosDia.filter(daPlataforma);
    } catch (_) { conjuntosDia = []; }

    // Conta em dólar (a do Meta é): converte cada dia pela PTAX daquele dia. A
    // cotação é buscada no Banco Central junto com o sync do Meta (no máximo 1x
    // por hora) ou quando o período pedido ainda não tem cotação guardada.
    let cambio = null;
    if (gastosDia.some(g => g.currency === 'USD') || conjuntosDia.some(g => g.currency === 'USD')) {
      let c = await cotacoes(env, dIni, dFim);
      if (sincronizou || !c.tem || c.primeira_data > dIni) {
        await atualizarCambio(env, menosDias(dIni, 10), dFim);
        c = await cotacoes(env, dIni, dFim);
      }
      let semCotacao = false;
      for (const g of gastosDia.concat(conjuntosDia)) {
        if (g.currency !== 'USD') continue;
        const tx = c.taxa(g.date);
        g.spend_usd_cents = Number(g.spend_cents || 0);
        if (tx) g.spend_cents = Math.round(g.spend_usd_cents * tx); else semCotacao = true;
      }
      cambio = { moeda: 'USD', fonte: 'PTAX de venda do Banco Central, do dia de cada gasto', ultima_data: c.ultima_data, sem_cotacao: semCotacao };
    }
    const gastos = somarPorCampanha(gastosDia);

    // 3) Leads do período com a UTM da visita de origem.
    const leadsTodos = (await env.DB.prepare(`
      SELECT fp.created_at AS t, fp.regional AS reg, fp.cidade AS cidade, fp.uf AS uf, fp.viability AS v, fp.status AS st, fp.sale_value AS sv,
             s.utm_source AS src, s.utm_campaign AS camp, s.utm_content AS cont, s.landing_url AS url
        FROM funnel_progress fp
        LEFT JOIN sessions s ON s.session_id = fp.session_id
       WHERE fp.is_bot = 0 AND fp.lead_submitted = 1 AND fp.created_at >= ? AND fp.created_at < ?
    `).bind(since, until).all()).results || [];
    const leads = leadsTodos.filter(leadDaPlataforma);

    // Último envio do Script do Google Ads (functions/api/sync/google-ads.js).
    const googleSync = await estadoSync(env, 'google');

    // Alcance e frequência do período (Meta, na hora; sem token/erro = sem a coluna).
    const alcance = plataforma === 'google' || leve ? null : await alcanceMeta(env, dIni, dFim);
    // Nome das campanhas do Google pelo ID, de todo o histórico: lead de campanha
    // sem gasto no período aparece com o nome ("P MAX / CURITIBA / OUTUBRO") e não
    // como "Campanha 24301078203".
    let nomesGoogle = new Map();
    try {
      const nr = (await env.DB.prepare("SELECT campaign_id, MAX(campaign_name) AS n FROM ad_spend WHERE platform = 'google' GROUP BY campaign_id").all()).results || [];
      nomesGoogle = new Map(nr.filter(r => r.n).map(r => [String(r.campaign_id), r.n]));
    } catch (_) { /* sem nomes: mostra o ID */ }
    const linhas = montarLinhas(gastos, leads, nomesGoogle);
    if (alcance) {
      for (const l of linhas) {
        const a = l.plataforma === 'Meta' && l.campaign_id ? alcance.campanhas.get(String(l.campaign_id)) : null;
        if (a) { l.alcance = a.alcance; l.frequencia = a.frequencia; }
      }
    }

    return resposta({
      days, from, to, data_inicio: dIni, data_fim: dFim, plataforma: plataforma || 'geral',
      linhas,
      alcance_total: alcance ? alcance.total : null,
      cidades: montarCidadesCampanha(conjuntosDia, leads),
      por_regional: montarRegionais(gastos, leads, conjuntosDia),
      diario: montarDiario(gastosDia, leads, dia, dIni, dFim),
      diretores: DIRETORES,
      cambio,
      meta: { configurado: metaConfigurado(env), atualizado_em: meta.ok || null, erro: meta.erro || null },
      google: { configurado: gastosDiaTodos.some(g => g.platform === 'google') || !!googleSync.ok, atualizado_em: googleSync.ok || null, erro: googleSync.erro || null },
    });
  } catch (err) {
    return resposta({ error: err.message }, 500);
  }
}

// Última sincronização bem-sucedida e última tentativa (com o erro, se houve).
async function estadoSync(env, plataforma) {
  // desde/ate: primeiro e último dia já buscados com sucesso (as buscas sempre
  // emendam umas nas outras, então [desde, ate] não tem buraco).
  const r = await env.DB.prepare(`
    SELECT (SELECT MAX(run_at) FROM sync_log WHERE platform = ? AND status = 'ok') AS ok,
           (SELECT MIN(date_from) FROM sync_log WHERE platform = ? AND status = 'ok') AS desde,
           (SELECT MAX(date_to) FROM sync_log WHERE platform = ? AND status = 'ok') AS ate,
           (SELECT run_at FROM sync_log WHERE platform = ? ORDER BY run_at DESC LIMIT 1) AS tentativa,
           (SELECT error_message FROM sync_log WHERE platform = ? ORDER BY run_at DESC LIMIT 1) AS erro
  `).bind(plataforma, plataforma, plataforma, plataforma, plataforma).first();
  return r || {};
}

// Nome de campanha comparável: a UTM pode chegar com "+" no lugar de espaço ou
// com "/" codificado (%2F), e com maiúsculas diferentes.
function chaveNome(s) {
  let t = String(s || '');
  try { t = decodeURIComponent(t.replace(/\+/g, ' ')); } catch (_) { /* mantém */ }
  return t.toLowerCase().replace(/\s+/g, ' ').trim();
}

// Mesma regra de origem do painel (originGroup em dash/index.html).
function origem(l) {
  const s = String(l.src || '').trim().toLowerCase();
  if (/\{\{/.test(s)) return 'meta_organico';
  if (!s) {
    const u = String(l.url || '');
    if (/[?&](gclid|gbraid|wbraid)=/.test(u)) return 'google';
    if (/[?&]fbclid=/.test(u)) return 'meta';
    return 'direto';
  }
  if (META_FONTES.has(s)) return 'meta';
  if (s === 'google') return 'google';
  return 'outras';
}

function montarLinhas(gastos, leads, nomesGoogle = new Map()) {
  const linhas = new Map();
  const nova = (k, base) => {
    if (!linhas.has(k)) {
      linhas.set(k, { plataforma: base.plataforma, campanha: base.campanha, campaign_id: base.campaign_id || null,
        tem_custo: false, gasto: 0, gasto_usd: 0, impressoes: 0, cliques: 0, leads: 0, com_cobertura: 0, vendas: 0, receita: 0 });
    }
    return linhas.get(k);
  };

  // Campanhas com gasto (uma linha por plataforma + ID).
  const metaPorNome = new Map();
  for (const g of gastos) {
    const plat = g.platform === 'google' ? 'Google' : 'Meta';
    const k = g.platform + ':' + g.campaign_id;
    const l = nova(k, { plataforma: plat, campanha: g.campaign_name || g.campaign_id, campaign_id: g.campaign_id });
    l.tem_custo = true;
    l.gasto += Number(g.spend_cents || 0) / 100;
    l.gasto_usd += Number(g.spend_usd_cents || 0) / 100;
    l.impressoes += Number(g.impressions || 0);
    l.cliques += Number(g.clicks || 0);
    if (g.platform === 'meta' && g.campaign_name) metaPorNome.set(chaveNome(g.campaign_name), k);
  }

  for (const ld of leads) {
    const o = origem(ld);
    let k;
    let base;
    if (o === 'meta') {
      const nome = chaveNome(ld.camp);
      k = metaPorNome.get(nome) || ('meta:nome:' + nome);
      base = { plataforma: 'Meta', campanha: ld.camp ? decodeURIComponentSeguro(ld.camp) : '(sem nome de campanha)' };
    } else if (o === 'google') {
      // Pesquisa: utm_campaign={campaignid}. Performance Max: utm_campaign=nome
      // legível e utm_content={campaignid}.
      const campNum = /^\d+$/.test(String(ld.camp || ''));
      const contNum = /^\d+$/.test(String(ld.cont || ''));
      const id = campNum ? String(ld.camp) : (contNum ? String(ld.cont) : null);
      k = id ? 'google:' + id : 'google:nome:' + chaveNome(ld.camp);
      const rotulo = id && nomesGoogle.has(id) ? nomesGoogle.get(id) + ' (sem gasto no período)'
        : campNum ? 'Campanha ' + id : (ld.camp ? decodeURIComponentSeguro(ld.camp) : '(sem nome de campanha)');
      base = { plataforma: 'Google', campanha: rotulo, campaign_id: id };
    } else if (o === 'meta_organico') {
      k = 'meta:organico';
      base = { plataforma: 'Meta', campanha: 'Orgânico do anúncio (sem campanha)' };
    } else if (o === 'direto') {
      k = 'direto';
      base = { plataforma: 'Direto', campanha: 'Direto / sem origem' };
    } else {
      k = 'outras:' + String(ld.src || '').toLowerCase();
      base = { plataforma: 'Outras', campanha: 'Origem: ' + ld.src };
    }
    const l = nova(k, base);
    l.leads += 1;
    if (VIAVEIS.has(ld.v)) l.com_cobertura += 1;
    if (ld.st === 'venda') { l.vendas += 1; l.receita += Number(ld.sv || 0); }
  }

  const ordem = { Meta: 0, Google: 1, Direto: 2, Outras: 3 };
  return [...linhas.values()]
    .map(l => ({ ...l, gasto: Math.round(l.gasto * 100) / 100, gasto_usd: Math.round(l.gasto_usd * 100) / 100, receita: Math.round(l.receita * 100) / 100 }))
    .sort((a, b) => (ordem[a.plataforma] - ordem[b.plataforma]) || (b.gasto - a.gasto) || (b.leads - a.leads));
}

// Linhas dia a dia de ad_spend somadas por campanha (o período inteiro).
function somarPorCampanha(gastosDia) {
  const m = new Map();
  for (const g of gastosDia) {
    const k = g.platform + ':' + g.campaign_id;
    const x = m.get(k) || { platform: g.platform, campaign_id: g.campaign_id, campaign_name: g.campaign_name, spend_cents: 0, spend_usd_cents: 0, impressions: 0, clicks: 0 };
    x.spend_cents += Number(g.spend_cents || 0);
    x.spend_usd_cents += Number(g.spend_usd_cents || 0);
    x.impressions += Number(g.impressions || 0);
    x.clicks += Number(g.clicks || 0);
    if (g.campaign_name) x.campaign_name = g.campaign_name;
    m.set(k, x);
  }
  return [...m.values()];
}

// Investimento e leads por regional (o painel agrupa por diretor). Dois olhares:
//   - pela CAMPANHA: gasto, impressões, cliques e os leads que vieram dela →
//     custo por lead coerente. A regional sai do nome (RG1/RG2/RG3/CURITIBA). Se a
//     campanha cobre várias regionais, o gasto é repartido pela CIDADE de cada
//     grupo/conjunto ("Regionais - Pesquisa") ou, sem grupos por cidade (Performance
//     Max "REGIONAIS GERAL"), na proporção dos leads dela por regional do CEP
//     (decisão do usuário em 05/11/2026). Os leads dessas campanhas contam pela
//     regional do CEP;
//   - pelo CEP (leads_cep): todos os leads que moram na regional, de qualquer
//     origem → volume real de demanda.
// 'sem' = sem regional identificável (ex.: Performance Max, que não tem grupos).
// Leads por diretor = só os de campanha com gasto no período (bate com o total).
function montarRegionais(gastos, leads, conjuntosDia) {
  const R = {};
  const pega = k => (R[k] = R[k] || { regional: k, gasto: 0, impressoes: 0, cliques: 0, leads: 0, com_cobertura: 0, vendas: 0, receita: 0, leads_cep: 0, cobertura_cep: 0 });
  const soma = (x, gasto, imp, cli) => { x.gasto += gasto; x.impressoes += imp; x.cliques += cli; };
  // Por que cada real/lead foi para "sem diretor" (o painel explica no cartão):
  //   sem_leads       — campanha sem diretor no nome e sem lead no período para dividir pelo CEP
  //   fora_dos_grupos — sobra de campanha dividida pelos grupos/conjuntos por cidade
  //   lead_fora       — lead de campanha sem diretor no nome que mora fora da área
  const motivos = new Map();
  const plataformaPt = p => (p === 'google' ? 'Google' : 'Meta');
  const motivoSem = (campanha, plataforma, gasto, tipo, leads = 0) => {
    const k = tipo + '|' + plataforma + '|' + (campanha || '');
    const m = motivos.get(k) || { tipo, plataforma, campanha: campanha || '(sem nome)', gasto: 0, leads: 0 };
    m.gasto += gasto; m.leads += leads; motivos.set(k, m);
  };
  const REGIONAIS = new Set(['r1', 'r2', 'r3', 'curitiba']);

  // conjuntos/grupos somados por campanha e por regional da cidade
  const porCampanha = new Map();
  for (const g of conjuntosDia || []) {
    const k = g.platform + ':' + g.campaign_id;
    let c = cidadeDoConjunto(g.adset_name);
    if (!c && regionalDaCampanha(g.campaign_name) === 'curitiba') c = { cidade: 'Curitiba', uf: 'PR' };
    const r = c ? resolver(c.cidade, c.uf) : null;
    const reg = r && REGIONAIS.has(r.regional) ? r.regional : 'sem';
    const m = porCampanha.get(k) || new Map();
    const x = m.get(reg) || { gasto: 0, impressoes: 0, cliques: 0 };
    x.gasto += Number(g.spend_cents || 0) / 100; x.impressoes += Number(g.impressions || 0); x.cliques += Number(g.clicks || 0);
    m.set(reg, x); porCampanha.set(k, m);
  }

  // Para cada lead de anúncio: a campanha (chave plataforma:id) e o nome dela.
  const metaPorNome = new Map();
  const nomeGoogle = new Map();
  for (const g of gastos) {
    if (g.platform === 'google') nomeGoogle.set(String(g.campaign_id), g.campaign_name);
    else if (g.campaign_name) metaPorNome.set(chaveNome(g.campaign_name), 'meta:' + g.campaign_id);
  }
  const campanhaDoLead = (ld, o) => {
    if (o === 'meta') {
      const nome = decodeURIComponentSeguro(ld.camp || '');
      return { chave: metaPorNome.get(chaveNome(nome)) || null, nome };
    }
    const id = /^\d+$/.test(String(ld.camp || '')) ? String(ld.camp) : (/^\d+$/.test(String(ld.cont || '')) ? String(ld.cont) : null);
    return { chave: id ? 'google:' + id : null, nome: id && nomeGoogle.has(id) ? nomeGoogle.get(id) : decodeURIComponentSeguro(ld.camp || '') };
  };
  // leads por campanha e por regional do CEP (base do rateio)
  const leadsPorCampanha = new Map();
  for (const ld of leads) {
    const o = origem(ld);
    if (o !== 'meta' && o !== 'google') continue;
    const { chave } = campanhaDoLead(ld, o);
    if (!chave || !REGIONAIS.has(ld.reg)) continue;
    const m = leadsPorCampanha.get(chave) || new Map();
    m.set(ld.reg, (m.get(ld.reg) || 0) + 1);
    leadsPorCampanha.set(chave, m);
  }

  for (const g of gastos) {
    const gasto = Number(g.spend_cents || 0) / 100, imp = Number(g.impressions || 0), cli = Number(g.clicks || 0);
    const chave = g.platform + ':' + g.campaign_id;
    const reg = regionalDaCampanha(g.campaign_name);
    const partes = porCampanha.get(chave);
    if (reg) { soma(pega(reg), gasto, imp, cli); continue; }
    if (!partes) {
      // sem grupos por cidade: proporção dos leads da campanha por regional do CEP
      const porReg = leadsPorCampanha.get(chave);
      const total = porReg ? [...porReg.values()].reduce((a, b) => a + b, 0) : 0;
      if (!total) { soma(pega('sem'), gasto, imp, cli); motivoSem(g.campaign_name, plataformaPt(g.platform), gasto, 'sem_leads'); continue; }
      for (const [rg, n] of porReg) soma(pega(rg), gasto * n / total, imp * n / total, cli * n / total);
      continue;
    }
    // campanha de várias regionais: reparte pelo que os grupos gastaram; a sobra
    // (arredondamento, gasto fora de grupo) fica em 'sem'
    let resto = gasto, restoImp = imp, restoCli = cli;
    for (const [rg, x] of partes) { soma(pega(rg), x.gasto, x.impressoes, x.cliques); resto -= x.gasto; restoImp -= x.impressoes; restoCli -= x.cliques; }
    if (Math.abs(resto) >= 0.01 || restoImp > 0 || restoCli > 0) { soma(pega('sem'), Math.max(0, resto), Math.max(0, restoImp), Math.max(0, restoCli)); motivoSem(g.campaign_name, plataformaPt(g.platform), Math.max(0, resto), 'fora_dos_grupos'); }
  }

  // Só contam no diretor os leads ligados a uma campanha COM GASTO no período (os
  // mesmos do cartão "Leads" da aba): lead do Meta/Google sem campanha
  // identificável (só fbclid/gclid) ou de campanha sem gasto no período não entra,
  // senão o custo por lead do diretor ficaria artificialmente baixo.
  const comGasto = new Set(gastos.map(g => g.platform + ':' + g.campaign_id));
  for (const ld of leads) {
    const o = origem(ld);
    const ligado = (o === 'meta' || o === 'google') ? campanhaDoLead(ld, o) : null;
    if (ligado && ligado.chave && comGasto.has(ligado.chave)) {
      const { nome } = ligado;
      let reg = regionalDaCampanha(nome);
      if (!reg && REGIONAIS.has(ld.reg)) reg = ld.reg; // campanha de várias regionais: pelo CEP
      const x = pega(reg || 'sem');
      if (!reg) motivoSem(nome, o === 'google' ? 'Google' : 'Meta', 0, 'lead_fora', 1);
      x.leads += 1;
      if (VIAVEIS.has(ld.v)) x.com_cobertura += 1;
      if (ld.st === 'venda') { x.vendas += 1; x.receita += Number(ld.sv || 0); }
    }
    const c = pega(ld.reg || 'fora');
    c.leads_cep += 1;
    if (VIAVEIS.has(ld.v)) c.cobertura_cep += 1;
  }
  if (R.sem) R.sem.motivos = [...motivos.values()].map(m => ({ ...m, gasto: Math.round(m.gasto * 100) / 100 }));
  return Object.values(R).map(x => ({ ...x, gasto: Math.round(x.gasto * 100) / 100, impressoes: Math.round(x.impressoes), cliques: Math.round(x.cliques), receita: Math.round(x.receita * 100) / 100 }));
}

// Série diária do período (todos os dias, mesmo sem gasto/lead): investimento,
// impressões, cliques e leads (todas as origens) / com cobertura.
function montarDiario(gastosDia, leads, dia, dIni, dFim) {
  const m = new Map();
  for (let d = new Date(dIni + 'T00:00:00Z'), n = 0; d.toISOString().slice(0, 10) <= dFim && n < 400; d.setUTCDate(d.getUTCDate() + 1), n++) {
    const k = d.toISOString().slice(0, 10);
    m.set(k, { data: k, gasto: 0, impressoes: 0, cliques: 0, leads: 0, com_cobertura: 0 });
  }
  for (const g of gastosDia) {
    const x = m.get(g.date);
    if (!x) continue;
    x.gasto += Number(g.spend_cents || 0) / 100;
    x.impressoes += Number(g.impressions || 0);
    x.cliques += Number(g.clicks || 0);
  }
  for (const ld of leads) {
    const x = m.get(dia(ld.t));
    if (!x) continue;
    x.leads += 1;
    if (VIAVEIS.has(ld.v)) x.com_cobertura += 1;
  }
  return [...m.values()].map(x => ({ ...x, gasto: Math.round(x.gasto * 100) / 100 }));
}

function menosDias(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

// Ranking por cidade. Gasto: soma dos conjuntos (Meta) e grupos de anúncios (Google)
// cujo NOME tem a cidade (conjunto de campanha de Curitiba sem cidade no nome, ex.
// por bairro, conta para Curitiba). Leads: pelo CEP de quem preencheu — todos
// (volume) e só os vindos de anúncio, Meta ou Google (base do custo por lead). Conjunto sem cidade reconhecida vira a
// linha "Conjuntos sem cidade identificada", para nenhum real sumir do total.
function montarCidadesCampanha(conjuntosDia, leads) {
  const m = new Map();
  const pega = (k, base) => {
    if (!m.has(k)) {
      m.set(k, { chave: k, cidade: base.cidade, uf: base.uf || '', regional: base.regional || null, atendida: !!base.atendida,
        gasto: 0, gasto_usd: 0, gasto_meta: 0, gasto_google: 0, impressoes: 0, cliques: 0, conjuntos: new Set(),
        leads: 0, leads_meta: 0, cobertura_meta: 0, leads_google: 0, cobertura_google: 0, vendas: 0, receita: 0 });
    }
    return m.get(k);
  };
  const baseCidade = (cidade, uf) => {
    const of = cidadeOficial(cidade, uf);
    const reg = resolver(of ? of.cidade : cidade, of ? of.uf : uf); // cidade fora da lista -> 'fora'
    return { cidade: of ? of.cidade : cidade, uf: of ? of.uf : uf, regional: reg ? reg.regional : null, atendida: !!of };
  };
  for (const g of conjuntosDia) {
    let c = cidadeDoConjunto(g.adset_name);
    if (!c && regionalDaCampanha(g.campaign_name) === 'curitiba') c = { cidade: 'Curitiba', uf: 'PR' };
    const x = c ? pega(chaveCidade(c.cidade, c.uf), baseCidade(c.cidade, c.uf))
                : pega('sem-cidade', { cidade: 'Conjuntos sem cidade identificada', uf: '', regional: null });
    x.gasto += Number(g.spend_cents || 0) / 100;
    x.gasto_usd += Number(g.spend_usd_cents || 0) / 100;
    if (g.platform === 'google') x.gasto_google += Number(g.spend_cents || 0) / 100;
    else x.gasto_meta += Number(g.spend_cents || 0) / 100;
    x.impressoes += Number(g.impressions || 0);
    x.cliques += Number(g.clicks || 0);
    if (g.adset_name) x.conjuntos.add((g.platform === 'google' ? 'Google: ' : 'Meta: ') + g.adset_name);
  }
  for (const ld of leads) {
    if (!ld.cidade) continue;
    const x = pega(chaveCidade(ld.cidade, ld.uf), baseCidade(ld.cidade, ld.uf));
    x.leads += 1;
    if (ld.st === 'venda') { x.vendas += 1; x.receita += Number(ld.sv || 0); }
    const o = origem(ld);
    if (o === 'meta' || o === 'meta_organico') {
      x.leads_meta += 1;
      if (VIAVEIS.has(ld.v)) x.cobertura_meta += 1;
    } else if (o === 'google') {
      x.leads_google += 1;
      if (VIAVEIS.has(ld.v)) x.cobertura_google += 1;
    }
  }
  return [...m.values()]
    // Base do custo por lead da cidade: leads do Meta, mais os do Google SÓ quando
    // há gasto do Google atribuído à cidade (grupo de anúncios com o nome dela).
    // Performance Max não tem grupos: sem isso o custo por lead ficaria baixo demais
    // (leads do Google sem o gasto do Google).
    .map(x => ({ ...x,
      leads_anuncio: x.leads_meta + (x.gasto_google > 0 ? x.leads_google : 0),
      cobertura_anuncio: x.cobertura_meta + (x.gasto_google > 0 ? x.cobertura_google : 0) }))
    .map(x => ({ ...x, conjuntos: [...x.conjuntos].slice(0, 20), gasto: Math.round(x.gasto * 100) / 100, gasto_usd: Math.round(x.gasto_usd * 100) / 100,
      gasto_meta: Math.round(x.gasto_meta * 100) / 100, gasto_google: Math.round(x.gasto_google * 100) / 100, receita: Math.round(x.receita * 100) / 100 }))
    .sort((a, b) => (b.gasto - a.gasto) || (b.leads - a.leads));
}

function decodeURIComponentSeguro(s) {
  try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (_) { return String(s); }
}
