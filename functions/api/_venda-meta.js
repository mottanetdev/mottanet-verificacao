// Venda fechada no painel → evento padrão `Purchase` no Meta (API de Conversões).
//
// Chamado por functions/api/update-lead.js depois que o status/valor foi salvo.
// Envia UMA vez por lead: só quando o lead está em 'venda' com valor > 0 e
// ainda não existe um Purchase ACEITO pelo Meta para essa sessão no event_log
// (envio que falhou tenta de novo no próximo salvamento). O próprio event_log
// guarda o registro do envio (payload + resposta), igual aos eventos do /tracker.
//
// Dados do cliente vêm do lead (funnel_progress) e da visita original
// (sessions: fbc/fbp/IP/navegador do clique no anúncio), com o mesmo hash e a
// mesma normalização de functions/tracker.js — mantenha os dois iguais.
// `content_category: 'plano_fibra'` separa estas vendas das outras compras que
// chegam ao mesmo pixel (conversão personalizada no Gerenciador de Eventos).

export async function enviarVendaMeta(env, sessionId) {
  if (!env.META_PIXEL_ID || !env.META_ACCESS_TOKEN) return { enviado: false, motivo: 'meta não configurado' };

  const lead = await env.DB.prepare(`
    SELECT fp.status, fp.sale_value, fp.nome, fp.email, fp.telefone, fp.cidade, fp.uf, fp.cep,
           fp.regional, fp.atendente,
           s.fbc, s.fbp, s.external_id, s.ip_address, s.user_agent, s.landing_url
      FROM funnel_progress fp
      LEFT JOIN sessions s ON s.session_id = fp.session_id
     WHERE fp.session_id = ?`).bind(sessionId).first();
  if (!lead || lead.status !== 'venda' || !(Number(lead.sale_value) > 0)) {
    return { enviado: false, motivo: 'sem venda com valor' };
  }

  const jaEnviada = await env.DB.prepare(
    `SELECT 1 FROM event_log WHERE session_id = ? AND event_name = 'Purchase' AND meta_response_ok = 1 LIMIT 1`
  ).bind(sessionId).first();
  if (jaEnviada) return { enviado: false, motivo: 'já enviada' };

  const nomes = String(lead.nome || '').trim().split(/\s+/);
  const userData = {};
  const put = async (campo, valor) => { const h = await sha256(valor); if (h) userData[campo] = [h]; };
  await put('em', lead.email);
  await put('ph', normalizePhone(lead.telefone, env.DEFAULT_COUNTRY_CODE));
  await put('fn', nomes[0] || '');
  await put('ln', nomes.slice(1).join(' '));
  await put('ct', semAcento(lead.cidade).replace(/[^a-z]/g, ''));
  await put('st', semAcento(lead.uf).replace(/[^a-z]/g, '').slice(0, 2));
  await put('zp', String(lead.cep || '').replace(/\D/g, ''));
  await put('country', semAcento(env.DEFAULT_COUNTRY || 'br').replace(/[^a-z]/g, ''));
  await put('external_id', lead.external_id);
  if (lead.fbc) userData.fbc = lead.fbc;
  if (lead.fbp) userData.fbp = lead.fbp;
  if (lead.ip_address) userData.client_ip_address = lead.ip_address;
  if (lead.user_agent) userData.client_user_agent = lead.user_agent;

  const eventId = 'venda-' + sessionId;
  const agora = Math.floor(Date.now() / 1000);
  const customData = { value: Number(lead.sale_value), currency: 'BRL', content_category: 'plano_fibra' };
  if (lead.regional) customData.regional = lead.regional;
  if (lead.atendente) customData.atendente = lead.atendente;
  const payloadJson = JSON.stringify({ data: [{
    event_name: 'Purchase',
    event_time: agora,
    event_id: eventId,
    event_source_url: lead.landing_url || '',
    action_source: 'website',
    user_data: userData,
    custom_data: customData,
  }] });

  let status = 0, ok = 0, corpo = '';
  try {
    const r = await fetch(`https://graph.facebook.com/v25.0/${env.META_PIXEL_ID}/events?access_token=${env.META_ACCESS_TOKEN}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payloadJson,
    });
    status = r.status; ok = r.ok ? 1 : 0;
    corpo = await r.text().catch(() => '');
  } catch (e) {
    corpo = 'Fetch error: ' + e.message;
  }

  try {
    await env.DB.prepare(`
      INSERT INTO event_log (session_id, event_name, event_id, timestamp, is_bot,
        sent_to_meta, meta_status_code, meta_response_ok, meta_response_body, meta_payload_sent,
        has_email, has_phone, has_name)
      VALUES (?, 'Purchase', ?, ?, 0, 1, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(sessionId, eventId, agora, status, ok, corpo.slice(0, 2000), payloadJson,
      userData.em ? 1 : 0, userData.ph ? 1 : 0, userData.fn ? 1 : 0).run();
  } catch (e) {
    console.error('event_log Purchase:', e.message);
  }
  return { enviado: ok === 1, motivo: ok ? 'ok' : `meta ${status}` };
}

async function sha256(value) {
  if (!value) return '';
  const normalized = String(value).toLowerCase().trim();
  if (!normalized) return '';
  const buffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  return Array.from(new Uint8Array(buffer)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function semAcento(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// Mesma regra de normalizePhone() em functions/tracker.js (DDI 55 por padrão).
function normalizePhone(ph, countryCode) {
  if (!ph) return '';
  const cc = String(countryCode || '55');
  const digits = String(ph).replace(/\D/g, '').replace(/^0+/, '');
  if (!digits) return '';
  if (digits.startsWith(cc) && digits.length >= cc.length + 8 && digits.length <= cc.length + 11) return digits;
  if (digits.length >= 8 && digits.length <= 11) return cc + digits;
  return digits;
}
