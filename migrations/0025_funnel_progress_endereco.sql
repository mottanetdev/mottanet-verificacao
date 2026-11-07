-- Endereço digitado pelo lead e de onde veio a localização usada na cobertura.
-- Motivo (07/11/2026): um lead de Curitiba saiu "sem cobertura" (465 m da rede)
-- num CEP cuja rua fica a ~80 m da rede, e não havia como saber que rua/número a
-- pessoa digitou nem qual fonte de mapa foi usada. 100% ADITIVA: só colunas novas.
--
--   rua       : rua digitada/confirmada na página
--   numero    : número da casa digitado
--   geo_fonte : de onde veio a coordenada que decidiu a distância
--               (endereco_numero | endereco_rua | cep | bairro | sem)
ALTER TABLE funnel_progress ADD COLUMN rua TEXT;
ALTER TABLE funnel_progress ADD COLUMN numero TEXT;
ALTER TABLE funnel_progress ADD COLUMN geo_fonte TEXT;
