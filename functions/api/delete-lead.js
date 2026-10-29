// POST /api/delete-lead   body: { key, session_id }
//
// Permanently removes a lead and everything tied to its session from D1:
//   - event_log      (conversion events + raw_email)
//   - funnel_progress (quiz journey + nome/email/telefone)
//   - sessions       (attribution)
// All keyed by session_id, so one call erases the whole visitor.
//
// Só o ADMINISTRADOR apaga (functions/api/_auth.js): marketing e atendentes
// recebem 403, mesmo vendo o lead.
//
// DESTRUCTIVE and irreversible at the app level — recover via D1 Time Travel
// if needed (`wrangler d1 time-travel`).

import { exigir } from './_auth.js';

export async function onRequestPost(context) {
  const { request, env } = context;

  let body = {};
  try { body = await request.json(); } catch (_) {}

  const key = body.key || new URL(request.url).searchParams.get('key');
  const { erro } = exigir(env, key, { soAdmin: true });
  if (erro) return erro;

  const sessionId = (body.session_id || '').trim();
  if (!sessionId) {
    return json({ error: 'session_id obrigatório' }, 400);
  }

  try {
    // Parameterized + batched so the three deletes apply atomically.
    const res = await env.DB.batch([
      env.DB.prepare('DELETE FROM event_log WHERE session_id = ?').bind(sessionId),
      env.DB.prepare('DELETE FROM funnel_progress WHERE session_id = ?').bind(sessionId),
      env.DB.prepare('DELETE FROM sessions WHERE session_id = ?').bind(sessionId),
    ]);

    return json({
      ok: true,
      session_id: sessionId,
      deleted: {
        event_log: res[0]?.meta?.changes ?? 0,
        funnel_progress: res[1]?.meta?.changes ?? 0,
        sessions: res[2]?.meta?.changes ?? 0,
      },
    });
  } catch (err) {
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
