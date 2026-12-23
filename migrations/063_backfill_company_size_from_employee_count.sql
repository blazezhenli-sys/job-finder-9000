UPDATE employers
SET company_size = CASE
  WHEN employee_count BETWEEN 1 AND 10 THEN 'micro'
  WHEN employee_count BETWEEN 11 AND 50 THEN 'small'
  WHEN employee_count BETWEEN 51 AND 200 THEN 'medium'
  WHEN employee_count BETWEEN 201 AND 1000 THEN 'large'
  WHEN employee_count BETWEEN 1001 AND 10000 THEN 'enterprise'
  WHEN employee_count > 10000 THEN 'mega_enterprise'
  ELSE company_size
END,
updated_at = now()
WHERE company_size IN ('', 'unknown')
  AND employee_count > 0;
