// Puxa do Meta (Marketing API) gasto, impressões e cliques no link de cada
// campanha e de cada conjunto, dia a dia, e grava em ad_spend / ad_spend_conjunto
// (upsert). Alcance/frequência do período saem na hora (alcanceMeta). Usado por:
//   - functions/api/campanhas.js  (aba Campanhas do painel: atualiza ao abrir,
//                                  no máximo uma vez por hora)
//   - functions/api/sync/meta-ads.js (endpoint para cron externo, opcional)
//
// Env:
//   META_ADS_ACCESS_TOKEN  token com ads_read (de preferência de um "usuário do
//                          sistema" do Gerenciador de Negócios: não expira)
//   META_ADS_ACCOUNT_ID    conta(s) de anúncio, sem "act_"; várias separadas por
//                          vírgula ("2277698312717297,2198851940933433")
//
// `clicks` em ad_spend guarda CLIQUES NO LINK (inline_link_clicks), que é o
// clique que leva à página — o "clicks" geral do Meta inclui curtidas, abrir
// a imagem etc. e infla o CTR.

const META_API = 'https://graph.facebook.com/v25.0';

export function metaConfigurado(env) {
  return !!(env.META_ADS_ACCESS_TOKEN && contasMeta(env).length);
}

export function contasMeta(env) {
  return String(env.META_ADS_ACCOUNT_ID || '')
    .split(',')
    .map(s => s.trim().replace(/^act_/, ''))
    .filter(Boolean);
}

// Sincroniza [dateFrom, dateTo] (YYYY-MM-DD, no fuso da conta de anúncio) e
// registra o resultado em sync_log. Nunca lança: devolve { ok, rows, error }.
export async function sincronizarMeta(env, dateFrom, dateTo) {
  const inicio = Date.now();
  let rows = 0;
  let error = null;
  try {
    for (const conta of contasMeta(env)) {
      const url = `${META_API}/act_${conta}/insights` +
        '?fields=campaign_id,campaign_name,spend,impressions,inline_link_clicks,clicks,account_currency,date_start' +
        `&time_range=${encodeURIComponent(JSON.stringify({ since: dateFrom, until: dateTo }))}` +
        '&level=campaign&time_increment=1&limit=500' +
        `&access_token=${encodeURIComponent(env.META_ADS_ACCESS_TOKEN)}`;
      rows += await gravar(env.DB, await todasAsPaginas(url));
      // Mesmo período no nível de CONJUNTO (custo por cidade). Falha aqui (ex.: a
      // tabela ad_spend_conjunto ainda não existe) não derruba o sync de campanhas.
      try {
        const urlConj = `${META_API}/act_${conta}/insights` +
          '?fields=campaign_id,campaign_name,adset_id,adset_name,spend,impressions,inline_link_clicks,clicks,account_currency,date_start' +
          `&time_range=${encodeURIComponent(JSON.stringify({ since: dateFrom, until: dateTo }))}` +
          '&level=adset&time_increment=1&limit=500' +
          `&access_token=${encodeURIComponent(env.META_ADS_ACCESS_TOKEN)}`;
        rows += await gravarConjuntos(env.DB, await todasAsPaginas(urlConj));
      } catch (e) {
        console.error('sync conjuntos:', e.message);
      }
    }
  } catch (e) {
    error = e.message || String(e);
  }
  try {
    await env.DB.prepare(`
      INSERT INTO sync_log (platform, status, rows_upserted, date_from, date_to, error_message, duration_ms, run_at)
      VALUES ('meta', ?, ?, ?, ?, ?, ?, ?)
    `).bind(error ? 'error' : 'ok', rows, dateFrom, dateTo, error, Date.now() - inicio, Math.floor(Date.now() / 1000)).run();
  } catch (_) { /* registro é best-effort */ }
  return { ok: !error, rows, error };
}

// Alcance e frequência do PERÍODO (não dá para somar dia a dia: a mesma pessoa
// conta uma vez só). Consulta na hora, por campanha e da conta inteira.
// Devolve { campanhas: Map(campaign_id -> {alcance, frequencia}), total } ou null.
export async function alcanceMeta(env, dateFrom, dateTo) {
  if (!metaConfigurado(env)) return null;
  const campanhas = new Map();
  let alcance = 0;
  let impressoes = 0;
  const fusos = [];
  try {
    for (const conta of contasMeta(env)) {
      const base = `${META_API}/act_${conta}/insights?fields=campaign_id,reach,frequency,impressions` +
        `&time_range=${encodeURIComponent(JSON.stringify({ since: dateFrom, until: dateTo }))}` +
        `&access_token=${encodeURIComponent(env.META_ADS_ACCESS_TOKEN)}`;
      const [porCamp, daConta, conf] = await Promise.all([
        todasAsPaginas(base + '&level=campaign&limit=500'),
        todasAsPaginas(base + '&level=account'),
        // Fuso da conta: as datas do gasto vêm nesse fuso (informativo; não falha a consulta).
        fetch(`${META_API}/act_${conta}?fields=timezone_name,timezone_offset_hours_utc&access_token=${encodeURIComponent(env.META_ADS_ACCESS_TOKEN)}`, { signal: AbortSignal.timeout(8000) })
          .then(r => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      if (conf && conf.timezone_name) fusos.push({ conta, fuso: conf.timezone_name, utc: conf.timezone_offset_hours_utc });
      for (const r of porCamp) {
        campanhas.set(String(r.campaign_id), { alcance: parseInt(r.reach || '0', 10) || 0, frequencia: parseFloat(r.frequency || '0') || 0 });
      }
      for (const r of daConta) {
        alcance += parseInt(r.reach || '0', 10) || 0;
        impressoes += parseInt(r.impressions || '0', 10) || 0;
      }
    }
  } catch (_) {
    return null;
  }
  return { campanhas, total: { alcance, frequencia: alcance ? impressoes / alcance : 0, fusos } };
}

async function todasAsPaginas(url) {
  const todas = [];
  let proxima = url;
  let limite = 20; // evita laço infinito com paginação defeituosa
  while (proxima && limite-- > 0) {
    const r = await fetch(proxima, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) {
      const texto = await r.text().catch(() => '');
      // Nunca repassa a URL (tem o token) para a mensagem de erro.
      throw new Error(`Meta API ${r.status}: ${texto.slice(0, 300)}`);
    }
    const d = await r.json();
    if (Array.isArray(d.data)) todas.push(...d.data);
    proxima = d.paging && d.paging.next ? d.paging.next : null;
  }
  // Nunca corta em silêncio: se ainda havia página, a busca falha e é refeita.
  if (proxima) throw new Error('Meta API: resposta maior que o limite de páginas');
  return todas;
}

async function gravarConjuntos(db, linhas) {
  if (!db || linhas.length === 0) return 0;
  const agora = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    INSERT INTO ad_spend_conjunto
      (platform, date, campaign_id, campaign_name, adset_id, adset_name, spend_cents, currency, impressions, clicks, synced_at)
    VALUES ('meta', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, date, adset_id) DO UPDATE SET
      campaign_id   = excluded.campaign_id,
      campaign_name = excluded.campaign_name,
      adset_name    = excluded.adset_name,
      spend_cents   = excluded.spend_cents,
      currency      = excluded.currency,
      impressions   = excluded.impressions,
      clicks        = excluded.clicks,
      synced_at     = excluded.synced_at
  `);
  await db.batch(linhas.map(r => stmt.bind(
    r.date_start,
    String(r.campaign_id || ''),
    r.campaign_name || '',
    String(r.adset_id || ''),
    r.adset_name || '',
    Math.round(parseFloat(r.spend || '0') * 100),
    r.account_currency || 'BRL',
    parseInt(r.impressions || '0', 10) || 0,
    parseInt(r.inline_link_clicks != null ? r.inline_link_clicks : (r.clicks || '0'), 10) || 0,
    agora,
  )));
  return linhas.length;
}

async function gravar(db, linhas) {
  if (!db || linhas.length === 0) return 0;
  const agora = Math.floor(Date.now() / 1000);
  const stmt = db.prepare(`
    INSERT INTO ad_spend
      (platform, date, campaign_id, campaign_name, ad_id, ad_name, spend_cents, currency, impressions, clicks, synced_at)
    VALUES ('meta', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
    ON CONFLICT(platform, date, campaign_id, COALESCE(ad_id, ''))
    DO UPDATE SET
      campaign_name = excluded.campaign_name,
      spend_cents   = excluded.spend_cents,
      currency      = excluded.currency,
      impressions   = excluded.impressions,
      clicks        = excluded.clicks,
      synced_at     = excluded.synced_at
  `);
  await db.batch(linhas.map(r => stmt.bind(
    r.date_start,
    String(r.campaign_id || ''),
    r.campaign_name || '',
    Math.round(parseFloat(r.spend || '0') * 100),
    r.account_currency || 'BRL',
    parseInt(r.impressions || '0', 10) || 0,
    parseInt(r.inline_link_clicks != null ? r.inline_link_clicks : (r.clicks || '0'), 10) || 0,
    agora,
  )));
  return linhas.length;
}
