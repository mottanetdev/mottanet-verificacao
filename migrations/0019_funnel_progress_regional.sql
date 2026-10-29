-- Regionais: cada lead guarda a regional e a atendente (1-5) definidas pela
-- cidade do CEP (config/regionais.js). 100% ADITIVA: só colunas novas e índices,
-- nada é alterado ou apagado, então o código antigo continua funcionando.
--
--   regional  : 'curitiba' | 'r1' | 'r2' | 'r3' | 'fora' (cidade não atendida)
--   atendente : 1..5 (NULL = fora de área / sem CEP resolvido)
--   wa_numero : WhatsApp para o qual o lead foi direcionado
--   venda_em  : quando o status virou 'venda' (unix, segundos)
ALTER TABLE funnel_progress ADD COLUMN regional TEXT;
ALTER TABLE funnel_progress ADD COLUMN atendente INTEGER;
ALTER TABLE funnel_progress ADD COLUMN wa_numero TEXT;
ALTER TABLE funnel_progress ADD COLUMN venda_em INTEGER;

-- Painel por atendente/regional (filtro no servidor).
CREATE INDEX IF NOT EXISTS idx_funnel_progress_atendente ON funnel_progress(atendente, created_at);
CREATE INDEX IF NOT EXISTS idx_funnel_progress_regional ON funnel_progress(regional, created_at);
-- Lista de leads: só as linhas que interessam (evita varrer visitas sem lead).
CREATE INDEX IF NOT EXISTS idx_funnel_progress_leads ON funnel_progress(created_at)
  WHERE lead_submitted = 1 AND is_bot = 0;
