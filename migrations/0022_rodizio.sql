-- Rodízio de leads entre atendentes que dividem a mesma regional (hoje: R2,
-- Taiane (2) e Fernanda (3)). 100% ADITIVA: só uma tabela nova; nada que já
-- existe é alterado.
--
--   grupo     : regional que roda ('r2'); casa com RODIZIOS em config/regionais.js
--   ativa     : 1 = recebe leads, 0 = pausada (folga, almoço); o Marketing e o
--               administrador ligam/desligam no painel (functions/api/rodizio.js)
--   seq       : contador crescente do grupo; a vez é de quem tem o MENOR seq entre
--               as ativas. Contador (e não horário) para dois leads no mesmo
--               segundo nunca caírem na mesma pessoa.
--   ultimo_em : quando recebeu o último lead (unix, só para exibir no painel)
CREATE TABLE IF NOT EXISTS rodizio_atendentes (
  atendente INTEGER PRIMARY KEY,
  grupo     TEXT    NOT NULL,
  ativa     INTEGER NOT NULL DEFAULT 1,
  seq       INTEGER NOT NULL DEFAULT 0,
  ultimo_em INTEGER NOT NULL DEFAULT 0
);

-- Configuração inicial da R2: Taiane e Fernanda, ambas ativas, Taiane primeiro.
INSERT OR IGNORE INTO rodizio_atendentes (atendente, grupo) VALUES (2, 'r2'), (3, 'r2');
