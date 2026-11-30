-- "Essential" fields are shown first on the enquiry form; the rest sit under "Show more details".
-- Runs automatically once (when fields.essential doesn't exist yet).
ALTER TABLE fields ADD COLUMN essential INTEGER NOT NULL DEFAULT 0;
UPDATE fields SET essential = 1 WHERE key IN ('name', 'email', 'phone', 'date_of_enquiry', 'enquiry_source', 'proposed_date', 'wedding_date', 'guest_numbers');
