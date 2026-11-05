/**
 * Mottanet — envia os números do Google Ads para o painel (aba Campanhas).
 *
 * Onde colar: Google Ads → Ferramentas → Ações em massa → Scripts → (+) Novo script.
 * Depois: Autorizar → Visualizar (para testar) → Salvar → Frequência: "De hora em hora".
 *
 * O que faz: a cada execução lê, dos últimos DIAS dias, o custo, as impressões e os
 * cliques de cada campanha e de cada grupo de anúncios (os grupos têm o nome da
 * cidade), dia a dia, e envia para o painel. Só lê a conta; não altera nada.
 *
 * Recebido por functions/api/sync/google-ads.js. SEGREDO = SYNC_SECRET do projeto
 * no Cloudflare (não é a senha do painel).
 */

// ---- CONFIGURAÇÃO ----
// Produção (painel real). O SEGREDO é o SYNC_SECRET do projeto mottanet-verificacao.
var ENDPOINTS = [
  'https://mottanet-verificacao.pages.dev/api/sync/google-ads',
];
var SEGREDO = 'COLE_AQUI_O_SYNC_SECRET';
// Últimos N dias reenviados a cada execução. Na primeira vez, rode uma vez com 90
// para carregar o histórico e depois volte para 30.
var DIAS = 30;
// ----------------------

function main() {
  var conta = AdsApp.currentAccount();
  var fuso = conta.getTimeZone();
  var hoje = new Date();
  var inicio = new Date(hoje.getTime() - (DIAS - 1) * 24 * 3600 * 1000);
  var de = Utilities.formatDate(inicio, fuso, 'yyyy-MM-dd');
  var ate = Utilities.formatDate(hoje, fuso, 'yyyy-MM-dd');
  var periodo = "segments.date BETWEEN '" + de + "' AND '" + ate + "'";

  var campanhas = [];
  var it = AdsApp.search(
    'SELECT segments.date, campaign.id, campaign.name, metrics.cost_micros, metrics.impressions, metrics.clicks ' +
    'FROM campaign WHERE ' + periodo + ' AND metrics.impressions > 0');
  while (it.hasNext()) {
    var r = it.next();
    campanhas.push({
      date: r.segments.date, campaign_id: String(r.campaign.id), campaign_name: r.campaign.name,
      cost_micros: Number(r.metrics.costMicros || 0), impressions: Number(r.metrics.impressions || 0), clicks: Number(r.metrics.clicks || 0),
    });
  }

  // Grupos de anúncios (campanhas de Pesquisa). Performance Max não tem grupos:
  // fica só no nível de campanha.
  var grupos = [];
  var itg = AdsApp.search(
    'SELECT segments.date, campaign.id, campaign.name, ad_group.id, ad_group.name, metrics.cost_micros, metrics.impressions, metrics.clicks ' +
    'FROM ad_group WHERE ' + periodo + ' AND metrics.impressions > 0');
  while (itg.hasNext()) {
    var g = itg.next();
    grupos.push({
      date: g.segments.date, campaign_id: String(g.campaign.id), campaign_name: g.campaign.name,
      ad_group_id: String(g.adGroup.id), ad_group_name: g.adGroup.name,
      cost_micros: Number(g.metrics.costMicros || 0), impressions: Number(g.metrics.impressions || 0), clicks: Number(g.metrics.clicks || 0),
    });
  }

  var corpo = JSON.stringify({ conta: conta.getCustomerId(), moeda: conta.getCurrencyCode(), campanhas: campanhas, grupos: grupos });
  for (var i = 0; i < ENDPOINTS.length; i++) {
    var resp = UrlFetchApp.fetch(ENDPOINTS[i], {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-sync-secret': SEGREDO },
      payload: corpo,
      muteHttpExceptions: true,
    });
    Logger.log(ENDPOINTS[i] + ' → ' + resp.getResponseCode() + ' ' + resp.getContentText().slice(0, 300));
  }
  Logger.log('Enviado: ' + campanhas.length + ' linhas de campanha e ' + grupos.length + ' de grupos (' + de + ' a ' + ate + ').');
}
