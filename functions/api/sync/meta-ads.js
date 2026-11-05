// POST /api/sync/meta-ads
//
// Pulls spend, impressions, and link clicks from the Meta Marketing API for the
// configured ad account(s) and UPSERTs them into the `ad_spend` table, via the
// shared routine in ../_sync-meta.js. Optional: the dashboard's Campanhas tab
// already refreshes ad_spend on open (at most hourly, functions/api/campanhas.js);
// this endpoint is for an external cron (see docs/ad-spend-sync.md).
//
// Auth:     header `x-sync-secret: <env.SYNC_SECRET>` — any request missing
//           or mismatching the secret is rejected 401.
// Body:     { date_from?: 'YYYY-MM-DD', date_to?: 'YYYY-MM-DD' }
//           Defaults to the last 7 days if omitted, which is the right
//           window for hourly cron re-fetches of recent spend.
// Required env:
//   SYNC_SECRET              random string, shared between cron and this endpoint
//   META_ADS_ACCESS_TOKEN    Meta Marketing API user/system token
//   META_ADS_ACCOUNT_ID      Meta ad account ID (e.g. '1234567890' — no 'act_' prefix);
//                            several accounts comma-separated
//
// If any required env is missing, returns 200 with skipped:true so the cron
// provider doesn't mark the endpoint as failing — a recipient who hasn't
// configured ad spend sync still wants a healthy ping response.

import { sincronizarMeta } from '../_sync-meta.js';

export async function onRequestPost(context) {
  const { request, env } = context;

  const sentSecret = request.headers.get('x-sync-secret') || '';
  if (!env.SYNC_SECRET || sentSecret !== env.SYNC_SECRET) {
    return json({ error: 'Unauthorized' }, 401);
  }

  if (!env.META_ADS_ACCESS_TOKEN || !env.META_ADS_ACCOUNT_ID) {
    return json({
      ok: true,
      skipped: true,
      reason: 'META_ADS_ACCESS_TOKEN and META_ADS_ACCOUNT_ID must be set to enable sync',
    });
  }

  let body = {};
  try { body = await request.json(); } catch (_) { body = {}; }

  const { dateFrom, dateTo } = resolveRange(body.date_from, body.date_to);

  // Mesma rotina da aba Campanhas do painel (functions/api/_sync-meta.js): lê
  // todas as contas de META_ADS_ACCOUNT_ID e registra em sync_log.
  const inicio = Date.now();
  const r = await sincronizarMeta(env, dateFrom, dateTo);
  const durationMs = Date.now() - inicio;
  if (!r.ok) {
    return json({ ok: false, error: r.error, rows_upserted: r.rows, duration_ms: durationMs }, 500);
  }
  return json({ ok: true, rows_upserted: r.rows, duration_ms: durationMs, date_from: dateFrom, date_to: dateTo });
}

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function resolveRange(dateFrom, dateTo) {
  const today = new Date();
  const fallbackFrom = addDays(today, -7);
  const from = isYmd(dateFrom) ? dateFrom : ymd(fallbackFrom);
  const to = isYmd(dateTo) ? dateTo : ymd(today);
  return { dateFrom: from, dateTo: to };
}

function isYmd(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

function ymd(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function addDays(d, n) {
  const nd = new Date(d);
  nd.setUTCDate(nd.getUTCDate() + n);
  return nd;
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
