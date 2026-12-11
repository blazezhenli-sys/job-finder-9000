-- LinkedIn /in/ URLs identify people, not company pages. The poller only
-- supports public /company/{slug} pages (optionally with a /posts suffix).
UPDATE company_social_poll_tasks t
SET status = 'failed',
    completed_at = COALESCE(t.completed_at, now()),
    error = COALESCE(t.error, 'Pruned unsupported LinkedIn company profile URL')
FROM company_social_links l
WHERE t.social_link_id = l.id
  AND t.platform = 'linkedin'
  AND t.status IN ('queued', 'running')
  AND l.profile_url !~* '^https?://(www\.)?linkedin\.com/company/[^/?#]+(/posts)?/?([?#].*)?$';

UPDATE company_social_links
SET is_active = false,
    social_poll_next_at = NULL,
    social_poll_error = 'Pruned unsupported LinkedIn company profile URL',
    updated_at = now()
WHERE platform = 'linkedin'
  AND is_active
  AND profile_url !~* '^https?://(www\.)?linkedin\.com/company/[^/?#]+(/posts)?/?([?#].*)?$';
