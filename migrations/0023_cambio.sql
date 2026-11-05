-- Cotação do dólar (PTAX de venda do Banco Central) por dia, para a aba Campanhas
-- mostrar em reais o gasto de contas de anúncio em US$ (a conta do Meta é em
-- dólar). 100% ADITIVA: só uma tabela nova. Preenchida por functions/api/_cambio.js.
--
--   data      : 'YYYY-MM-DD' (dia útil com boletim; fim de semana/feriado não tem
--               linha e usa o último dia útil anterior)
--   usd_brl   : cotação de venda do fechamento do dia (R$ por US$ 1)
CREATE TABLE IF NOT EXISTS cambio (
  data          TEXT PRIMARY KEY,
  usd_brl       REAL NOT NULL,
  atualizado_em INTEGER NOT NULL
);
