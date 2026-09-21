// POST /api/update-lead   body: { key, session_id, status?, sale_value? }
//
// Pipeline comercial: o time atualiza o status e/ou o valor da venda de um lead
// direto no dashboard. Grava em funnel_progress (1 linha por sessão), a mesma
// tabela lida por lead-journeys.js e somada por funnel-stats.js.
//
// Gated by DASH_KEY — mesma auth admin do resto do painel (quem tem a chave já lê
// e apaga qualquer lead; editar status/valor é o mesmo nível de acesso), no
// padrão de functions/api/delete-lead.js.
//
// Atualiza SÓ os campos presentes no body: manda `status` para mudar a etapa,
// `sale_value` para o valor (número >= 0, ou null para limpar). Se nenhum dos
// dois vier, é no-op (400).

// 'parou' = parou de responder (lead que sumiu no meio da conversa). Fica entre
// negociação e venda no funil comercial — não é perda confirmada, é retomada.
const STATUSES = new Set(['novo', 'qualificado', 'negociacao', 'parou', 'venda', 'perdido', 'refidelizacao']);

export async function onRequestPost(context) {
  const { request, env } = context;

  let body = {};
  try { body = await request.json(); } catch (_) {}

  const key = body.key || new URL(request.url).searchParams.get('key');
  if (!env.DASH_KEY || key !== env.DASH_KEY) {
    return json({ error: 'Unauthorized' }, 401);
  }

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
      `UPDATE funnel_progress SET ${sets.join(', ')} WHERE session_id = ?`
    ).bind(...binds, sessionId).run();

    const changes = res?.meta?.changes ?? 0;
    if (changes === 0) {
      return json({ error: 'lead não encontrado (sem jornada nesta sessão)' }, 404);
    }
    return json({ ok: true, session_id: sessionId, changes });
  } catch (err) {
    // Migration 0018 ainda não aplicada → coluna status/sale_value inexistente.
    if (/no such column/i.test(err.message || '')) {
      return json({ error: 'Recurso de vendas ainda não ativado no banco (falta aplicar a migration 0018).' }, 400);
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
