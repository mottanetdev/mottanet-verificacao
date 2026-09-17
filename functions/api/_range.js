// Janela de tempo dos endpoints do painel.
//
// Dois modos, resolvidos aqui p/ todos os endpoints falarem a mesma língua:
//
//   ?days=30                        → atalho relativo (comportamento histórico)
//   ?from=2026-08-01&to=2026-08-17   → período personalizado, dia final INCLUSIVO
//
// `from`/`to` só valem juntos e no formato YYYY-MM-DD; qualquer coisa fora disso
// cai no `days` (que é o que endpoints antigos e o probe do login mandam). O
// corte de meia-noite segue o fuso do recipient (env.TIMEZONE_OFFSET, default
// -03:00 / São Paulo — mesmo default de webhook/_core.js), então "01/08" é o dia
// 01 no calendário de quem olha o painel, não em UTC.
//
// Devolve sempre [since, until) em segundos unix — as queries usam
// `created_at >= ? AND created_at < ?`. `funnel_progress.created_at` é gravado
// como `Math.floor(Date.now() / 1000)` em functions/funnel.js.

const DAY = 86400;

export function resolveRange(url, env = {}) {
  const from = ymd(url.searchParams.get('from'));
  const to = ymd(url.searchParams.get('to'));
  const offset = tzOffsetSeconds(env.TIMEZONE_OFFSET);

  if (from && to) {
    let since = dayStart(from, offset);
    // `to` é inclusivo: o limite superior é a meia-noite do dia SEGUINTE.
    let until = dayStart(to, offset) + DAY;
    if (until <= since) { const t = since; since = until - DAY; until = t + DAY; } // datas invertidas
    return {
      since,
      until,
      days: Math.max(1, Math.round((until - since) / DAY)),
      from,
      to,
    };
  }

  const days = clampInt(url.searchParams.get('days'), 30, 1, 365);
  const now = Math.floor(Date.now() / 1000);
  return { since: now - days * DAY, until: now + DAY, days, from: null, to: null };
}

// Aceita só YYYY-MM-DD válido (inclusive rejeitando 2026-02-31).
function ymd(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(n => parseInt(n, 10));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  return s;
}

// Meia-noite local (no fuso do recipient) daquela data, em segundos unix.
function dayStart(dateStr, offsetSeconds) {
  const [y, m, d] = dateStr.split('-').map(n => parseInt(n, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / 1000) - offsetSeconds;
}

// Exportado: quem precisa agrupar por DIA (ex.: a série diária de funnel-stats)
// tem que cortar a meia-noite no mesmo fuso que resolveRange usa, senão o gráfico
// e os totais discordam na virada do dia.
export function tzOffsetSeconds(offsetString) {
  const match = /^([+-])(\d{2}):(\d{2})$/.exec(offsetString || '-03:00');
  if (!match) return -3 * 3600;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (parseInt(match[2], 10) * 3600 + parseInt(match[3], 10) * 60);
}

function clampInt(raw, fallback, min, max) {
  const n = parseInt(raw || '', 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
