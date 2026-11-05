// GET /api/saude — checagem automática de saúde do sistema (alerta).
//
// Confere o que pode quebrar sem ninguém perceber e devolve
//   { ok, verificado_em, problemas: [{ nivel: 'erro'|'atencao', item, texto }], resumo }
// `ok` = nenhum problema de nível 'erro' nem 'atencao'.
//
// Chamado de fora, de tempos em tempos (.github/workflows/saude.yml), com o header
// `x-sync-secret: <SYNC_SECRET>`; o administrador também pode abrir com ?key=<DASH_KEY>.
// Só LÊ, exceto uma coisa: se o gasto do Meta não é atualizado há mais de 3 horas
// (ninguém abriu a aba Campanhas), busca os últimos 7 dias — assim o monitor também
// mantém o painel em dia e descobre na hora se o token do Meta parou de funcionar.
//
// O que é checado:
//   1. Meta recusando eventos (Lead / LeadNaoViavel / Purchase com resposta de erro, 24h)
//   2. Lead sem evento enviado ao Meta (a página não disparou o rastreamento, 24h)
//   3. Nenhum lead nas últimas 12h (página fora do ar ou campanhas paradas)
//   4. Lead dentro da área sem atendente, ou com atendente diferente da regra da cidade (7 dias)
//   5. Venda sem valor (fica fora da receita e não vai como Purchase)
//   6. Gasto do Meta sem atualizar / erro do token
//   7. Script do Google Ads sem enviar há mais de 3 horas
//   8. Cotação do dólar desatualizada

import { exigir, resposta } from './_auth.js';
import { timingSafeEqual } from '../webhook/_utils.js';
import { sincronizarMeta, metaConfigurado } from './_sync-meta.js';
import { atualizarCambio } from './_cambio.js';
import { resolver, RODIZIOS } from '../../config/regionais.js';

const H = 3600;
const VIAVEIS = new Set(['hot', 'warm', 'manual']);

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const segredo = request.headers.get('x-sync-secret') || '';
  const porSegredo = env.SYNC_SECRET && segredo && timingSafeEqual(segredo, env.SYNC_SECRET);
  if (!porSegredo) {
    const { erro } = exigir(env, url.searchParams.get('key'), { soAdmin: true });
    if (erro) return erro;
  }

  const agora = Math.floor(Date.now() / 1000);
  const dia = t => new Date((t - 3 * H) * 1000).toISOString().slice(0, 10); // Brasília
  const hora = t => new Date((t - 3 * H) * 1000).toISOString().slice(11, 16);
  const problemas = [];
  const add = (nivel, item, texto) => problemas.push({ nivel, item, texto });
  const resumo = {};

  try {
    // 1) Meta recusando eventos nas últimas 24h
    const recusas = (await env.DB.prepare(`
      SELECT event_name, COUNT(*) n, SUM(meta_response_ok = 1) ok
        FROM event_log
       WHERE timestamp >= ? AND event_name IN ('Lead', 'LeadNaoViavel', 'Purchase')
       GROUP BY event_name
    `).bind(agora - 24 * H).all()).results || [];
    resumo.eventos_24h = Object.fromEntries(recusas.map(r => [r.event_name, { enviados: r.n, aceitos: r.ok }]));
    for (const r of recusas) {
      const falhas = r.n - (r.ok || 0);
      if (falhas > 0) add('erro', 'meta_eventos', `${falhas} de ${r.n} eventos "${r.event_name}" recusados pelo Meta nas últimas 24h (token do pixel ou dados inválidos).`);
    }

    // 2) e 3) Leads das últimas 24h, e se cada um disparou evento para o Meta
    const leads24 = (await env.DB.prepare(`
      SELECT fp.session_id, fp.created_at,
             EXISTS (SELECT 1 FROM event_log e WHERE e.session_id = fp.session_id
                        AND e.event_name IN ('Lead', 'LeadNaoViavel')) AS tem_evento
        FROM funnel_progress fp
       WHERE fp.lead_submitted = 1 AND fp.is_bot = 0 AND fp.created_at >= ?
    `).bind(agora - 24 * H).all()).results || [];
    // 15 min de folga: o evento sai logo depois do envio
    const semEvento = leads24.filter(l => !l.tem_evento && l.created_at < agora - 900);
    resumo.leads_24h = leads24.length;
    resumo.leads_sem_evento_meta_24h = semEvento.length;
    if (semEvento.length > 2 || (leads24.length >= 5 && semEvento.length / leads24.length > 0.1)) {
      add('erro', 'leads_sem_evento', `${semEvento.length} de ${leads24.length} leads das últimas 24h não enviaram evento ao Meta (a página pode estar com erro no rastreamento).`);
    }
    const ultimo = leads24.reduce((m, l) => Math.max(m, l.created_at), 0);
    resumo.ultimo_lead = ultimo ? `${dia(ultimo)} ${hora(ultimo)}` : null;
    if (!leads24.some(l => l.created_at >= agora - 12 * H)) {
      add('atencao', 'sem_leads', `Nenhum lead nas últimas 12 horas${ultimo ? ' (último: ' + dia(ultimo) + ' ' + hora(ultimo) + ')' : ''}. Confira se o site está no ar e se as campanhas estão rodando.`);
    }

    // 4) Atendente x regra da cidade, últimos 7 dias
    const leads7 = (await env.DB.prepare(`
      SELECT cidade, uf, regional, atendente FROM funnel_progress
       WHERE lead_submitted = 1 AND is_bot = 0 AND created_at >= ?
    `).bind(agora - 7 * 24 * H).all()).results || [];
    let semAtendente = 0, foraDaRegra = 0;
    for (const l of leads7) {
      const r = l.cidade ? resolver(l.cidade, l.uf) : null;
      if (l.regional && l.regional !== 'fora' && !l.atendente) { semAtendente++; continue; }
      if (!r || r.regional === 'fora' || !l.atendente) continue;
      const donos = r.rodizio && RODIZIOS[r.rodizio] ? RODIZIOS[r.rodizio] : [r.atendente];
      if (l.regional !== r.regional || !donos.includes(Number(l.atendente))) foraDaRegra++;
    }
    resumo.leads_7d = leads7.length;
    if (semAtendente) add('erro', 'sem_atendente', `${semAtendente} lead(s) dos últimos 7 dias dentro da área sem atendente (ninguém vê no painel próprio).`);
    if (foraDaRegra) add('atencao', 'atendente_errada', `${foraDaRegra} lead(s) dos últimos 7 dias com atendente diferente da regra da cidade.`);

    // 5) Venda sem valor (qualquer data)
    const vsv = await env.DB.prepare(`
      SELECT COUNT(*) n FROM funnel_progress
       WHERE lead_submitted = 1 AND is_bot = 0 AND status = 'venda' AND NOT (IFNULL(sale_value, 0) > 0)
    `).first();
    resumo.vendas_sem_valor = vsv ? vsv.n : 0;
    if (resumo.vendas_sem_valor) add('atencao', 'venda_sem_valor', `${resumo.vendas_sem_valor} venda(s) marcada(s) sem valor: ficam fora da receita e não vão para o Meta. Peça para a atendente preencher.`);

    // 6) Gasto do Meta: atualiza se estiver velho e confere o token
    if (metaConfigurado(env)) {
      let m = await ultimoSync(env, 'meta');
      if (!m.ok || agora - m.ok > 3 * H) {
        await sincronizarMeta(env, dia(agora - 7 * 24 * H), dia(agora));
        m = await ultimoSync(env, 'meta');
      }
      resumo.meta_atualizado = m.ok ? `${dia(m.ok)} ${hora(m.ok)}` : null;
      if (m.ultimo_status === 'error') add('erro', 'meta_gasto', `Não foi possível buscar o gasto do Meta: ${String(m.erro || '').slice(0, 160)} (token da aba Campanhas ou acesso à conta de anúncios).`);
    } else {
      add('erro', 'meta_gasto', 'Token do Meta da aba Campanhas não configurado (META_ADS_ACCESS_TOKEN / META_ADS_ACCOUNT_ID).');
    }

    // 7) Script do Google Ads
    const g = await ultimoSync(env, 'google');
    resumo.google_atualizado = g.ok ? `${dia(g.ok)} ${hora(g.ok)}` : null;
    if (!g.ok || agora - g.ok > 3 * H) {
      add('erro', 'google_gasto', `O script do Google Ads não envia há ${g.ok ? Math.round((agora - g.ok) / H) + ' horas' : 'muito tempo'} (confira em Google Ads → Scripts → "Painel Mottanet", frequência "Por hora").`);
    } else if (g.ultimo_status === 'error') {
      add('atencao', 'google_gasto', `Último envio do Google com erro: ${String(g.erro || '').slice(0, 160)}`);
    }

    // 8) Cotação do dólar (busca se estiver velha; fim de semana/feriado não tem boletim)
    let c = await env.DB.prepare('SELECT MAX(data) d FROM cambio').first().catch(() => null);
    const diasCot = c && c.d ? Math.round((Date.parse(dia(agora)) - Date.parse(c.d)) / 86400000) : null;
    if (diasCot == null || diasCot > 1) {
      await atualizarCambio(env, dia(agora - 10 * 24 * H), dia(agora));
      c = await env.DB.prepare('SELECT MAX(data) d FROM cambio').first().catch(() => null);
    }
    resumo.cotacao_dolar = c && c.d ? c.d : null;
    const diasCot2 = c && c.d ? Math.round((Date.parse(dia(agora)) - Date.parse(c.d)) / 86400000) : null;
    if (diasCot2 == null || diasCot2 > 4) add('atencao', 'cotacao', 'Cotação do dólar (Banco Central) sem atualizar há mais de 4 dias: o gasto do Meta em reais pode ficar sem conversão.');
  } catch (err) {
    add('erro', 'checagem', 'A própria checagem falhou: ' + err.message);
  }

  return resposta({
    ok: problemas.length === 0,
    verificado_em: `${dia(agora)} ${hora(agora)}`,
    problemas,
    resumo,
  });
}

async function ultimoSync(env, plataforma) {
  const r = await env.DB.prepare(`
    SELECT (SELECT MAX(run_at) FROM sync_log WHERE platform = ? AND status = 'ok') AS ok,
           (SELECT status FROM sync_log WHERE platform = ? ORDER BY run_at DESC LIMIT 1) AS ultimo_status,
           (SELECT error_message FROM sync_log WHERE platform = ? ORDER BY run_at DESC LIMIT 1) AS erro
  `).bind(plataforma, plataforma, plataforma).first();
  return r || {};
}
