-- Adds the lead's contact details to funnel_progress so the dashboard can show
-- a "leads cadastrados" list with the full journey (who the lead is + the path
-- they took). Raw PII stays in the recipient's own D1 only — it still goes to
-- Meta hashed via /tracker, exactly like raw_email in event_log.
ALTER TABLE funnel_progress ADD COLUMN nome TEXT;
ALTER TABLE funnel_progress ADD COLUMN email TEXT;
ALTER TABLE funnel_progress ADD COLUMN telefone TEXT;
