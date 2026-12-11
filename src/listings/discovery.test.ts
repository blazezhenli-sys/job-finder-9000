import { describe, expect, it } from 'vitest';
import { consumeJsonArrayRows, extractAtsBoardFromUrl, extractAtsBoardsFromText } from './discovery.js';

describe('ATS board discovery URL parsing', () => {
  it('extracts board identifiers from public job URLs', () => {
    expect(extractAtsBoardFromUrl('https://boards.greenhouse.io/anthropic/jobs/123')).toMatchObject({ provider: 'greenhouse', identifier: 'anthropic' });
    expect(extractAtsBoardFromUrl('https://jobs.ashbyhq.com/linear/abc-def')).toMatchObject({ provider: 'ashby', identifier: 'linear' });
    expect(extractAtsBoardFromUrl('https://jobs.lever.co/palantir/123')).toMatchObject({ provider: 'lever', identifier: 'palantir' });
    expect(extractAtsBoardFromUrl('https://jobs.ashbyhq.com/root.123')).toBeNull();
    expect(extractAtsBoardFromUrl('https://acme.wd5.myworkdayjobs.com/en-US/Acme/job/123')).toMatchObject({ provider: 'workday', identifier: 'acme.wd5.myworkdayjobs.com|Acme|External' });
    expect(extractAtsBoardFromUrl('https://acme.bamboohr.com/careers/42')).toMatchObject({ provider: 'bamboohr', identifier: 'acme' });
    expect(extractAtsBoardFromUrl('https://acme.applytojob.com/apply/role')).toMatchObject({ provider: 'jazzhr', identifier: 'acme.applytojob.com' });
    expect(extractAtsBoardFromUrl('https://apply.workable.com/acme/j/ABC')).toMatchObject({ provider: 'workable', identifier: 'acme' });
    expect(extractAtsBoardFromUrl('https://acme.zohorecruit.com/jobs/Careers/123')).toMatchObject({ provider: 'zoho_recruit', identifier: 'acme.zohorecruit.com' });
    expect(extractAtsBoardFromUrl('https://careers-page.com/acme/jobs/123')).toMatchObject({ provider: 'manatal', identifier: 'acme' });
  });

  it('deduplicates ATS links found in a post while preserving provider coverage', () => {
    const found = extractAtsBoardsFromText('Greenhouse https://boards.greenhouse.io/acme/jobs/1 and again https://boards.greenhouse.io/acme/jobs/2; Ashby https://jobs.ashbyhq.com/startup/abc; unrelated https://example.com/job');
    expect(found.map((candidate) => `${candidate.provider}:${candidate.identifier}`)).toEqual(['greenhouse:acme', 'ashby:startup']);
    expect(found[0].sourceUrl).toContain('/jobs/1');
  });

  it('parses streamed archive JSON rows across chunk boundaries', async () => {
    const state = { depth: 0, inString: false, escaped: false };
    const rows: unknown[][] = [];
    for (const chunk of ['[["original"],["https://jobs.ashbyhq.com/acme/jobs/1"],["https://jobs.ashbyhq.com/acme/jobs/2"]]']) {
      await consumeJsonArrayRows(chunk.slice(0, 17), state, async (row) => { rows.push(row); });
      await consumeJsonArrayRows(chunk.slice(17), state, async (row) => { rows.push(row); });
    }
    expect(rows).toEqual([['original'], ['https://jobs.ashbyhq.com/acme/jobs/1'], ['https://jobs.ashbyhq.com/acme/jobs/2']]);
  });
});
