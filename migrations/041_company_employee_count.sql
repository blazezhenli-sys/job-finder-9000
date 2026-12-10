ALTER TABLE employers ADD COLUMN IF NOT EXISTS employee_count integer;
ALTER TABLE employers DROP CONSTRAINT IF EXISTS employers_employee_count_check;
ALTER TABLE employers ADD CONSTRAINT employers_employee_count_check
  CHECK (employee_count IS NULL OR employee_count >= 0);
