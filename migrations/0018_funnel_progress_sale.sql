-- Pipeline comercial na lista de leads. O time do comercial gerencia cada lead
-- direto no dashboard: muda o status (Novo → Qualificado → Em negociação → Venda
-- → Perdido) e registra o valor quando fecha a venda. Campos editados via
-- functions/api/update-lead.js (gate por DASH_KEY), lidos por lead-journeys.js e
-- somados por funnel-stats.js (KPIs Vendas + Receita).
--
-- status NULL = ainda não mexido pelo comercial (a UI mostra um default derivado
-- do caminho do quiz, mas só grava quando o time altera).
ALTER TABLE funnel_progress ADD COLUMN status TEXT;      -- novo|qualificado|negociacao|venda|perdido
ALTER TABLE funnel_progress ADD COLUMN sale_value REAL;  -- valor da venda (BRL), NULL até o time preencher
