-- Company size and stage are curated employer attributes. Unknown is explicit
-- so consumers can distinguish missing data from an unset value.
ALTER TABLE employers
  ADD COLUMN IF NOT EXISTS company_stage text NOT NULL DEFAULT 'unknown';

UPDATE employers SET company_size='unknown' WHERE company_size IS NULL OR btrim(company_size)='';

ALTER TABLE employers ALTER COLUMN company_size SET DEFAULT 'unknown';
ALTER TABLE employers ALTER COLUMN company_size SET NOT NULL;

ALTER TABLE employers DROP CONSTRAINT IF EXISTS employers_company_size_check;
ALTER TABLE employers ADD CONSTRAINT employers_company_size_check
  CHECK (company_size IN ('micro','small','medium','large','enterprise','mega_enterprise','unknown'));
ALTER TABLE employers DROP CONSTRAINT IF EXISTS employers_company_stage_check;
ALTER TABLE employers ADD CONSTRAINT employers_company_stage_check
  CHECK (company_stage IN ('early_startup','startup','scaleup','established','unknown'));
