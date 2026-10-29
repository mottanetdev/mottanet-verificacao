-- Índices para cortar leituras do D1 (Fase 4). 100% ADITIVA: só índices.
--
-- session_id: apagar um lead (functions/api/delete-lead.js) fazia
--   DELETE FROM event_log WHERE session_id = ? varrendo o histórico INTEIRO de
--   eventos a cada exclusão.
-- (event_name, timestamp): a aba Rastreamento (functions/api/events.js) filtra
--   eventos de lead por período; com o índice composto lê só esse recorte.
CREATE INDEX IF NOT EXISTS idx_event_log_session ON event_log(session_id);
CREATE INDEX IF NOT EXISTS idx_event_log_name_time ON event_log(event_name, timestamp);
