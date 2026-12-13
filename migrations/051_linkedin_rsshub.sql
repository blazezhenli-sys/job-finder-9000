ALTER TABLE job_boards DROP CONSTRAINT IF EXISTS job_boards_provider_check;
ALTER TABLE job_boards ADD CONSTRAINT job_boards_provider_check CHECK (provider IN ('greenhouse', 'ashby', 'lever', 'workday', 'workable', 'jazzhr', 'successfactors', 'bamboohr', 'zoho_recruit', 'manatal', 'remotive', 'adzuna', 'linkedin')) NOT VALID;
ALTER TABLE job_listings DROP CONSTRAINT IF EXISTS job_listings_provider_check;
ALTER TABLE job_listings ADD CONSTRAINT job_listings_provider_check CHECK (provider IN ('greenhouse', 'ashby', 'lever', 'workday', 'workable', 'jazzhr', 'successfactors', 'bamboohr', 'zoho_recruit', 'manatal', 'remotive', 'adzuna', 'linkedin')) NOT VALID;
