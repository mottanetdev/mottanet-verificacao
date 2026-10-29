// POST /api/update-lead   body: { key, session_id, status?, sale_value? }
//
// Pipeline comercial: o time atualiza o status e/ou o valor da venda de um lead
// direto no dashboard. Grava em funnel_progress (1 linha por sessão), a mesma
// tabela lida por lead-journeys.js e somada por funnel-stats.js.
//
// Gated por perfil (functions/api/_auth.js): administrador e marketing editam
// qualquer lead; atendente, só os atribuídos a ela. Lead fora do escopo do
// perfil responde 404 (igual a "não existe"), não revela que ele existe.
//
// Atualiza SÓ os campos presentes no body: manda `status` para mudar a etapa,
// `sale_value` para o valor (número >= 0, ou null para limpar). Se nenhum dos
// dois vier, é no-op (400).
//
// Lead em 'venda' com valor > 0 dispara o evento `Purchase` no Meta, uma vez
// por lead (functions/api/_venda-meta.js); o resultado volta em `venda_meta`.

// 'parou' = parou de responder (lead que sumiu no meio da conversa). Fica entre
// negociação e venda no funil comercial — não é perda confirmada, é retomada.
// Motivos de perda (inviabilidade...outros) detalham o 'perdido'; 'perdido'
// continua valendo para os leads que já estão com ele.
const STATUSES = new Set(['novo', 'qualificado', 'negociacao', 'parou', 'venda', 'perdido', 'refidelizacao',
  'ja_cliente', 'inviabilidade', 'fidelidade', 'preco', 'scpc', 'prazo', 'taxa', 'outros']);

import { exigir, escopo } from './_auth.js';
import { enviarVendaMeta } from './_venda-meta.js';

export async function onRequestPost(context) {
  const { request, env } = context;

  let body = {};
  try { body = await request.json(); } catch (_) {}

  const key = body.key || new URL(request.url).searchParams.get('key');
  const { perfil, erro } = exigir(env, key);
  if (erro) return erro;
  const esc = escopo(perfil, null, '');

  const sessionId = (body.session_id || '').trim();
  if (!sessionId) {
    return json({ error: 'session_id obrigatório' }, 400);
  }

  // Monta o SET dinamicamente só com os campos enviados (e válidos).
  const sets = [];
  const binds = [];

  if ('status' in body) {
    const status = (body.status == null ? '' : String(body.status)).trim().toLowerCase();
    if (!STATUSES.has(status)) {
      return json({ error: 'status inválido' }, 400);
    }
    sets.push('status = ?');
    binds.push(status);
    // Data da venda: marca a primeira vez que vira 'venda' e limpa se sair dela,
    // para medir conversão por período/atendente (updated_at muda a cada passo).
    if (status === 'venda') {
      sets.push('venda_em = COALESCE(venda_em, ?)');
      binds.push(Math.floor(Date.now() / 1000));
    } else {
      sets.push('venda_em = NULL');
    }
  }

  if ('sale_value' in body) {
    let saleValue = null;
    if (body.sale_value != null && body.sale_value !== '') {
      const n = Number(body.sale_value);
      if (Number.isNaN(n) || n < 0) {
        return json({ error: 'sale_value inválido' }, 400);
      }
      saleValue = n;
    }
    sets.push('sale_value = ?');
    binds.push(saleValue);
  }

  if (sets.length === 0) {
    return json({ error: 'nada para atualizar (envie status e/ou sale_value)' }, 400);
  }

  try {
    const res = await env.DB.prepare(
      `UPDATE funnel_progress SET ${sets.join(', ')} WHERE session_id = ?${esc.and}`
    ).bind(...binds, sessionId, ...esc.binds).run();

    const changes = res?.meta?.changes ?? 0;
    if (changes === 0) {
      return json({ error: 'lead não encontrado (sem jornada nesta sessão)' }, 404);
    }
    // Venda com valor → Purchase no Meta (uma vez por lead; ver _venda-meta.js).
    // Falha no envio nunca desfaz o que foi salvo.
    let vendaMeta = null;
    try {
      vendaMeta = await enviarVendaMeta(env, sessionId);
    } catch (e) {
      vendaMeta = { enviado: false, motivo: 'erro: ' + e.message };
    }
    return json({ ok: true, session_id: sessionId, changes, venda_meta: vendaMeta });
  } catch (err) {
    // Migration 0018 ainda não aplicada → coluna status/sale_value inexistente.
    if (/no such column/i.test(err.message || '')) {
      return json({ error: 'Recurso ainda não ativado no banco (falta aplicar as migrations 0018/0019).' }, 400);
    }
    return json({ error: err.message }, 500);
  }
}

// Same-origin POST from /dash needs no preflight, but answer OPTIONS defensively.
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

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
  });
}
