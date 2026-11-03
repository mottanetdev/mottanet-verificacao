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

import { resolver } from '../config/regionais.js';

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
    const reachedResult = viability ? 1 : 0;
    const contactClicked = body.contact_clicked ? 1 : 0;
    const leadSubmitted = body.lead_submitted ? 1 : 0;
    const reg = resolver(cidade, uf);
    const regional = reg ? reg.regional : null;
    const atendente = reg ? reg.atendente : null;
    const waNumero = reg ? reg.wa : null;
    const now = Math.floor(Date.now() / 1000);

    await env.DB.prepare(`
      INSERT INTO funnel_progress (
        session_id, step, uso, tipo, cep, bairro, cidade, uf,
        viability, distance_m, reached_result, contact_clicked, lead_submitted,
        nome, email, telefone, regional, atendente, wa_numero,
        is_bot, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        updated_at      = excluded.updated_at
    `).bind(
      sessionId, step, uso, tipo, cep, bairro, cidade, uf,
      viability, distance, reachedResult, contactClicked, leadSubmitted,
      nome, email, telefone, regional, atendente, waNumero, isBot, now, now
    ).run();

    // Lead chegou com CEP mas sem cidade (a busca no celular do cliente falhou ou
    // demorou): o servidor consulta o CEP de novo, por conta própria, e completa
    // cidade/regional/atendente. Roda depois da resposta (waitUntil); não atrasa
    // a página nem sobrescreve uma cidade que já tenha sido gravada.
    if (leadSubmitted && cep && !cidade && context.waitUntil) {
      context.waitUntil(completarCidadePeloCep(env, sessionId, cep).catch(() => {}));
    }

    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: corsHeaders });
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
  await env.DB.prepare(`
    UPDATE funnel_progress
       SET cidade = ?, uf = ?, bairro = COALESCE(bairro, ?),
           regional = ?, atendente = ?, wa_numero = ?
     WHERE session_id = ? AND (cidade IS NULL OR trim(cidade) = '') AND atendente IS NULL
  `).bind(cidade, uf, cleanStr(achado.bairro, 120), reg.regional, reg.atendente, reg.wa, sessionId).run();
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
