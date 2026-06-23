-- Funnel/journey capture for the lead-generation quiz (Mottanet coverage check).
-- ONE row per visitor (keyed by the _krob_sid session cookie), upserted as the
-- visitor advances through the quiz. Written by functions/funnel.js (D1 only —
-- never fires Meta/GA4). Read by functions/api/funnel-stats.js for the leads
-- dashboard (journey funnel, quiz answer breakdowns, WhatsApp abandonment).
--
-- Deliberately one-row-per-session (not one-row-per-step) to keep D1 write
-- volume sustainable, mirroring the "never log PageView to event_log" rule.
CREATE TABLE IF NOT EXISTS funnel_progress (
    session_id TEXT PRIMARY KEY,        -- matches _krob_sid cookie / sessions.session_id
    step TEXT,                          -- furthest milestone: start|uso|tipo|cep|result|contact|lead
    uso TEXT,                           -- quiz answer: jogos|trabalho|streaming|geral
    tipo TEXT,                          -- quiz answer: residencial|empresarial
    cep TEXT,
    bairro TEXT,
    cidade TEXT,
    uf TEXT,
    viability TEXT,                     -- result tier: hot|warm|cold|manual
    distance_m INTEGER,                 -- distance to nearest network point (meters)
    reached_result INTEGER DEFAULT 0,   -- 1 once a viability result is shown
    contact_clicked INTEGER DEFAULT 0,  -- 1 once directed to WhatsApp
    lead_submitted INTEGER DEFAULT 0,   -- 1 once name/contact submitted
    is_bot INTEGER DEFAULT 0,
    created_at INTEGER,                 -- unix seconds, first touch
    updated_at INTEGER                  -- unix seconds, last touch
);

CREATE INDEX IF NOT EXISTS idx_funnel_progress_created ON funnel_progress(created_at);
CREATE INDEX IF NOT EXISTS idx_funnel_progress_viability ON funnel_progress(viability);
