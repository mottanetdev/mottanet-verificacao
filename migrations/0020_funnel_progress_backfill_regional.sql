-- Backfill dos leads que já existiam (todos vieram do fluxo de Curitiba).
-- Só preenche linhas ainda sem regional; não mexe em nome/telefone/status.
--   cidade = Curitiba            -> regional 'curitiba', atendente 5
--   outra cidade (era "frio")    -> regional 'fora'
--   sem cidade (CEP não achado)  -> lead: Curitiba/atendente 5; visita: NULL
UPDATE funnel_progress
   SET regional = 'curitiba', atendente = 5, wa_numero = '5541935004196'
 WHERE regional IS NULL AND lower(trim(cidade)) = 'curitiba';

UPDATE funnel_progress
   SET regional = 'fora'
 WHERE regional IS NULL AND cidade IS NOT NULL AND trim(cidade) <> '';

-- Leads antigos SEM cidade (CEP não achado): todos vieram da campanha de
-- Curitiba, então ficam com a atendente de Curitiba (decisão de 28/10/2026).
-- Só roda aqui, ANTES do código novo: depois da virada um lead sem cidade pode
-- ser de qualquer regional e fica para o Marketing distribuir.
UPDATE funnel_progress
   SET regional = 'curitiba', atendente = 5, wa_numero = '5541935004196'
 WHERE regional IS NULL AND lead_submitted = 1
   AND (cidade IS NULL OR trim(cidade) = '');
