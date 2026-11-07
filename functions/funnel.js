// POST /funnel — internal journey capture for the lead quiz.
//
// Unlike /tracker, this NEVER fires Meta/GA4. It only upserts ONE row per
// visitor into funnel_progress (keyed by the _krob_sid cookie), accumulating
// the quiz answers / viability result / WhatsApp + lead flags as the visitor
// advances. Read by functions/api/funnel-stats.js for the leads dashboard.
//
// Body is a partial "patch": { step, uso, tipo, cep, bairro, cidade, uf,
// viability, distance_m, contact_clicked, lead_submitted }. Missing fields are
// left untouched (COALESCE); flags only ever flip 0 -> 1 (MAX).
//
// regional/atendente/wa_numero NÃO vêm do navegador: o servidor os calcula a
// partir de cidade+uf (config/regionais.js) sempre que o patch traz a cidade.
//
// Regionais com rodízio (RODIZIOS em config/regionais.js, hoje a R2): o lead não
// fica com a dona da cidade; no envio (lead_submitted) ele vai para a atendente da
// vez (decidirRodizio). A resposta devolve { atendente, wa } para a página abrir o
// WhatsApp DA MESMA pessoa que foi gravada no painel.

import { resolver, norm, ATENDENTES, RODIZIOS } from '../config/regionais.js';

const STEPS = new Set(['start', 'uso', 'tipo', 'cep', 'result', 'contact', 'lead']);
const USOS = new Set(['jogos', 'trabalho', 'streaming', 'geral']);
const TIPOS = new Set(['residencial', 'empresarial']);
const VIABS = new Set(['hot', 'warm', 'cold', 'manual']);

export async function onRequestPost(context) {
  const { request, env } = context;
  const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Content-Type': 'application/json',
  };

  try {
    const cookies = parseCookies(request.headers.get('Cookie') || '');
    const sessionId = cookies['_krob_sid'] || '';
    // No session cookie → nothing to key on; accept silently so the client
    // fire-and-forget never errors.
    if (!sessionId || !env.DB) {
      return new Response(JSON.stringify({ ok: true, skipped: 'no session' }), { status: 200, headers: corsHeaders });
    }

    const body = await request.json().catch(() => ({}));
    const userAgent = request.headers.get('user-agent') || '';
    const isBot = detectBot(userAgent) ? 1 : 0;

    const step = STEPS.has(body.step) ? body.step : 'start';
    const uso = USOS.has(body.uso) ? body.uso : null;
    const tipo = TIPOS.has(body.tipo) ? body.tipo : null;
    const viability = VIABS.has(body.viability) ? body.viability : null;
    const cep = cleanStr(body.cep, 12);
    const bairro = cleanStr(body.bairro, 120);
    const cidade = cleanStr(body.cidade, 120);
    const uf = cleanStr(body.uf, 4);
    const distance = cleanInt(body.distance_m);
    // Contato do lead (PII fica só no D1 do recipient; ao Meta vai hasheado via /tracker).
    const nome = cleanStr(body.nome, 160);
    const email = cleanStr(body.email, 200);
    const telefone = cleanStr(body.telefone, 40);
    // Endereço digitado e de onde veio a localização (migration 0025).
    const rua = cleanStr(body.rua, 160);
    const numero = cleanStr(body.numero, 20);
    const geoFonte = cleanStr(body.geo_fonte, 40);
    const reachedResult = viability ? 1 : 0;
    const contactClicked = body.contact_clicked ? 1 : 0;
    const leadSubmitted = body.lead_submitted ? 1 : 0;
    const reg = resolver(cidade, uf);
    const regional = reg ? reg.regional : null;
    let atendente = reg ? reg.atendente : null;
    let waNumero = reg ? reg.wa : null;
    const now = Math.floor(Date.now() / 1000);
    // Número que a página realmente abriu quando não conseguiu receber a atendente
    // da vez (ver decidirRodizio); só vale para quem é do mesmo grupo.
    const abriu = cleanInt(body.atendente_abriu);

    if (reg && reg.rodizio) {
      const d = await decidirRodizio(env, sessionId, reg.rodizio, leadSubmitted, now, abriu, { nome, telefone, email, cep });
      if (d) { atendente = d.atendente; waNumero = d.wa; }
    }

    // Grava com rua/número/fonte (migration 0025). Se as colunas ainda não
    // existirem no banco, grava do jeito antigo: o lead NUNCA se perde por isso.
    const upsert = comEndereco => env.DB.prepare(`
      INSERT INTO funnel_progress (
        session_id, step, uso, tipo, cep, bairro, cidade, uf,
        viability, distance_m, reached_result, contact_clicked, lead_submitted,
        nome, email, telefone, regional, atendente, wa_numero,
        is_bot, created_at, updated_at${comEndereco ? ', rua, numero, geo_fonte' : ''}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${comEndereco ? ', ?, ?, ?' : ''})
      ON CONFLICT(session_id) DO UPDATE SET
        step            = excluded.step,
        uso             = COALESCE(excluded.uso, funnel_progress.uso),
        tipo            = COALESCE(excluded.tipo, funnel_progress.tipo),
        cep             = COALESCE(excluded.cep, funnel_progress.cep),
        bairro          = COALESCE(excluded.bairro, funnel_progress.bairro),
        cidade          = COALESCE(excluded.cidade, funnel_progress.cidade),
        uf              = COALESCE(excluded.uf, funnel_progress.uf),
        viability       = COALESCE(excluded.viability, funnel_progress.viability),
        distance_m      = COALESCE(excluded.distance_m, funnel_progress.distance_m),
        reached_result  = MAX(funnel_progress.reached_result, excluded.reached_result),
        contact_clicked = MAX(funnel_progress.contact_clicked, excluded.contact_clicked),
        lead_submitted  = MAX(funnel_progress.lead_submitted, excluded.lead_submitted),
        nome            = COALESCE(excluded.nome, funnel_progress.nome),
        email           = COALESCE(excluded.email, funnel_progress.email),
        telefone        = COALESCE(excluded.telefone, funnel_progress.telefone),
        -- Trocou de CEP/cidade: regional e atendente acompanham (inclusive
        -- voltando a NULL em 'fora de área'). Sem cidade no patch, mantém.
        regional        = COALESCE(excluded.regional, funnel_progress.regional),
        atendente       = CASE WHEN excluded.regional IS NOT NULL THEN excluded.atendente ELSE funnel_progress.atendente END,
        wa_numero       = CASE WHEN excluded.regional IS NOT NULL THEN excluded.wa_numero ELSE funnel_progress.wa_numero END,
        is_bot          = excluded.is_bot,
        -- Visitante que volta (cookie de 400 dias) e só agora vira lead: a data
        -- do lead é a de hoje, não a da 1ª visita. Sem isso o lead caía no dia
        -- da visita antiga e sumia de "Hoje"/"7 dias" no painel.
        created_at      = CASE WHEN funnel_progress.lead_submitted = 0 AND excluded.lead_submitted = 1
                               THEN excluded.created_at ELSE funnel_progress.created_at END,
        updated_at      = excluded.updated_at${comEndereco ? `,
        rua             = COALESCE(excluded.rua, funnel_progress.rua),
        numero          = COALESCE(excluded.numero, funnel_progress.numero),
        geo_fonte       = COALESCE(excluded.geo_fonte, funnel_progress.geo_fonte)` : ''}
    `).bind(
      sessionId, step, uso, tipo, cep, bairro, cidade, uf,
      viability, distance, reachedResult, contactClicked, leadSubmitted,
      nome, email, telefone, regional, atendente, waNumero, isBot, now, now,
      ...(comEndereco ? [rua, numero, geoFonte] : [])
    ).run();
    try {
      await upsert(true);
    } catch (e) {
      if (!/no (such )?column|has no column/i.test(String(e && e.message))) throw e;
      await upsert(false);
    }

    // Lead chegou com CEP mas sem cidade (a busca no celular do cliente falhou ou
    // demorou): o servidor consulta o CEP de novo, por conta própria, e completa
    // cidade/regional/atendente. Roda depois da resposta (waitUntil); não atrasa
    // a página nem sobrescreve uma cidade que já tenha sido gravada.
    if (leadSubmitted && cep && !cidade && context.waitUntil) {
      context.waitUntil(completarCidadePeloCep(env, sessionId, cep).catch(() => {}));
    }

    return new Response(JSON.stringify({
      ok: true,
      regional,
      rodizio: reg && reg.rodizio ? reg.rodizio : null,
      atendente,
      wa: waNumero,
    }), { status: 200, headers: corsHeaders });
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json' },
    });
  }
}

export function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    },
  });
}

// Atendente de um lead de regional com rodízio. Devolve { atendente, wa } ou null
// (null = usar a atendente padrão da cidade, o que também vale se o rodízio falhar:
// perder a vez é melhor do que perder o lead).
//   - já é lead e já tem dona do grupo: MANTÉM (visitante que volta, reenvia ou troca
//     de CEP dentro da regional não consome outra vez). Se a página avisar que abriu
//     o WhatsApp de outra atendente do grupo (`abriu`), vale a que o cliente falou.
//   - ainda não é lead (só respondendo o quiz): ninguém, não ocupa a vez.
//   - o mesmo cliente já virou lead por outro aparelho/navegador (outra sessão):
//     a atendente dele, sem consumir a vez (ver atendenteDoMesmoCliente).
//   - virou lead agora: a próxima da vez.
async function decidirRodizio(env, sessionId, grupo, leadSubmitted, agora, abriu, contato) {
  try {
    const membros = RODIZIOS[grupo];
    const atual = await env.DB.prepare(
      'SELECT atendente, lead_submitted FROM funnel_progress WHERE session_id = ?'
    ).bind(sessionId).first();
    if (atual && atual.lead_submitted === 1 && membros.includes(atual.atendente)) {
      const dona = abriu && membros.includes(abriu) ? abriu : atual.atendente;
      return { atendente: dona, wa: ATENDENTES[dona].wa };
    }
    if (!leadSubmitted) return { atendente: null, wa: null };
    const mesma = contato ? await atendenteDoMesmoCliente(env, sessionId, membros, contato, agora) : null;
    if (mesma) return { atendente: mesma, wa: ATENDENTES[mesma].wa };
    const vez = await proximaDoRodizio(env, grupo, agora);
    if (!vez) return null; // todas pausadas: cai na atendente padrão da cidade
    return { atendente: vez, wa: ATENDENTES[vez].wa };
  } catch (e) {
    console.error('rodizio:', e.message);
    return null;
  }
}

// Cliente que preenche de novo por outro aparelho ou navegador (o sistema o vê como
// outro visitante) não pode cair na outra atendente: casa com um lead do grupo dos
// últimos 30 dias por telefone (8 últimos dígitos), e-mail, ou nome + CEP (pega quem
// corrigiu o telefone ou trocou o e-mail no segundo envio). Devolve a atendente ou null.
const JANELA_MESMO_CLIENTE = 30 * 86400;
async function atendenteDoMesmoCliente(env, sessionId, membros, contato, agora) {
  const digitos = v => String(v || '').replace(/\D/g, '');
  const tel = digitos(contato.telefone).slice(-8);
  const email = String(contato.email || '').trim().toLowerCase();
  const cep = digitos(contato.cep);
  const nome = norm(contato.nome);
  if (tel.length < 8 && !email && !(nome && cep)) return null;
  const linhas = (await env.DB.prepare(`
    SELECT atendente, nome, telefone, email, cep FROM funnel_progress
     WHERE lead_submitted = 1 AND is_bot = 0 AND created_at > ? AND session_id <> ?
       AND atendente IN (${membros.map(() => '?').join(',')})
     ORDER BY created_at DESC LIMIT 1000
  `).bind(agora - JANELA_MESMO_CLIENTE, sessionId, ...membros).all()).results || [];
  for (const r of linhas) {
    if (tel.length === 8 && digitos(r.telefone).slice(-8) === tel) return r.atendente;
    if (email && String(r.email || '').trim().toLowerCase() === email) return r.atendente;
    if (nome && cep && norm(r.nome) === nome && digitos(r.cep) === cep) return r.atendente;
  }
  return null;
}

// Escolha e registro da vez numa instrução só: D1 serializa as escritas, então
// dois leads simultâneos nunca recebem a mesma atendente. A vez é de quem tem o
// MENOR seq entre as ativas; depois de escolhida passa a ter o maior.
async function proximaDoRodizio(env, grupo, agora) {
  const r = await env.DB.prepare(`
    UPDATE rodizio_atendentes
       SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM rodizio_atendentes WHERE grupo = ?),
           ultimo_em = ?
     WHERE atendente = (SELECT atendente FROM rodizio_atendentes
                         WHERE grupo = ? AND ativa = 1 ORDER BY seq, atendente LIMIT 1)
    RETURNING atendente
  `).bind(grupo, agora, grupo).first();
  return r ? r.atendente : null;
}

// Consulta os 3 serviços de CEP ao mesmo tempo e fica com a primeira cidade que
// aparecer. Só grava se o lead ainda estiver sem cidade e sem atendente.
async function completarCidadePeloCep(env, sessionId, cepBruto) {
  const cep = String(cepBruto).replace(/\D/g, '');
  if (cep.length !== 8) return;
  const linha = await env.DB.prepare(
    'SELECT cidade, atendente FROM funnel_progress WHERE session_id = ?'
  ).bind(sessionId).first();
  if (!linha || (linha.cidade && linha.cidade.trim()) || linha.atendente) return;

  const pedir = (url, ler) => fetch(url, { signal: AbortSignal.timeout(5000) })
    .then(r => (r.ok ? r.json() : Promise.reject(new Error('http ' + r.status))))
    .then(d => { const x = ler(d || {}); return x.cidade ? x : Promise.reject(new Error('sem cidade')); });
  let achado;
  try {
    achado = await Promise.any([
      pedir(`https://brasilapi.com.br/api/cep/v2/${cep}`, d => ({ cidade: d.city, uf: d.state, bairro: d.neighborhood })),
      pedir(`https://viacep.com.br/ws/${cep}/json/`, d => (d.erro ? {} : { cidade: d.localidade, uf: d.uf, bairro: d.bairro })),
      pedir(`https://cep.awesomeapi.com.br/json/${cep}`, d => ({ cidade: d.city, uf: d.state, bairro: d.district })),
    ]);
  } catch (_) {
    return; // nenhum serviço achou: segue sem cidade, o Marketing distribui
  }
  const cidade = cleanStr(achado.cidade, 120);
  const uf = cleanStr(achado.uf, 4);
  const reg = resolver(cidade, uf);
  if (!reg) return;
  let atendente = reg.atendente, wa = reg.wa;
  if (reg.rodizio) {
    // Cidade de regional com rodízio: entra na fila como qualquer outro lead.
    const d = await decidirRodizio(env, sessionId, reg.rodizio, 1, Math.floor(Date.now() / 1000), null);
    if (d) { atendente = d.atendente; wa = d.wa; }
  }
  await env.DB.prepare(`
    UPDATE funnel_progress
       SET cidade = ?, uf = ?, bairro = COALESCE(bairro, ?),
           regional = ?, atendente = ?, wa_numero = ?
     WHERE session_id = ? AND (cidade IS NULL OR trim(cidade) = '') AND atendente IS NULL
  `).bind(cidade, uf, cleanStr(achado.bairro, 120), reg.regional, atendente, wa, sessionId).run();
}

function cleanStr(v, max) {
  if (v == null) return null;
  const s = String(v).trim().slice(0, max);
  return s || null;
}

function cleanInt(v) {
  if (v == null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isNaN(n) ? null : n;
}

function parseCookies(cookieHeader) {
  const cookies = {};
  cookieHeader.split(';').forEach(cookie => {
    const [name, ...rest] = cookie.trim().split('=');
    if (name) cookies[name.trim()] = rest.join('=');
  });
  return cookies;
}

// Mirrors the bot patterns in functions/tracker.js (kept local — these adapters
// deliberately don't share a module).
function detectBot(userAgent) {
  if (!userAgent || userAgent.length < 10) return true;
  const patterns = [
    /googlebot|google-inspectiontool/i, /bingbot|msnbot/i,
    /facebookexternalhit|facebot/i, /twitterbot/i, /linkedinbot/i,
    /slackbot/i, /whatsapp/i, /bot|crawler|spider|scraper|headless/i,
    /python-requests|axios|node-fetch|curl|wget|httpie/i,
    /phantomjs|selenium|puppeteer|playwright/i,
  ];
  return patterns.some(p => p.test(userAgent));
}
