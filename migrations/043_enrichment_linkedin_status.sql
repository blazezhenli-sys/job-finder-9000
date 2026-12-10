ALTER TABLE company_enrichment_tasks ADD COLUMN IF NOT EXISTS linkedin_status text NOT NULL DEFAULT 'not_checked';
ALTER TABLE company_enrichment_tasks ADD COLUMN IF NOT EXISTS linkedin_employee_count integer;
