-- Gasto por CONJUNTO de anúncios e por dia (Meta), para o custo por cidade da aba
-- Campanhas: os conjuntos levam o nome da cidade ("TATUÍ 25-55"), e o painel liga
-- o gasto à cidade por esse nome (cidadeDoConjunto em config/regionais.js).
-- 100% ADITIVA: só uma tabela nova; ad_spend (nível campanha) continua igual.
-- Preenchida por functions/api/_sync-meta.js junto com o sync de campanhas.
CREATE TABLE IF NOT EXISTS ad_spend_conjunto (
  platform      TEXT    NOT NULL,             -- 'meta'
  date          TEXT    NOT NULL,             -- 'YYYY-MM-DD' no fuso da conta de anúncio
  campaign_id   TEXT    NOT NULL,
  campaign_name TEXT,
  adset_id      TEXT    NOT NULL,
  adset_name    TEXT,
  spend_cents   INTEGER NOT NULL,             -- na moeda da conta (USD na conta do Meta)
  currency      TEXT    NOT NULL DEFAULT 'BRL',
  impressions   INTEGER DEFAULT 0,
  clicks        INTEGER DEFAULT 0,            -- cliques no link
  synced_at     INTEGER NOT NULL,
  PRIMARY KEY (platform, date, adset_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_spend_conjunto_date ON ad_spend_conjunto(date);
