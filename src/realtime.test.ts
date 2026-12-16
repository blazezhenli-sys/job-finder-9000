import { describe, expect, it } from 'vitest';
import { MAX_REALTIME_HISTORY, normalizeHistoryLimit, validateRealtimeSubscription } from './realtime.js';

describe('realtime subscriptions', () => {
  it('normalizes bounded history sizes', () => {
    expect(normalizeHistoryLimit(undefined)).toBe(0);
    expect(normalizeHistoryLimit(12.9)).toBe(12);
    expect(normalizeHistoryLimit(MAX_REALTIME_HISTORY + 10)).toBe(MAX_REALTIME_HISTORY);
    expect(normalizeHistoryLimit(-1)).toBe(0);
  });

  it('validates stream subscriptions and preserves filters', () => {
    expect(validateRealtimeSubscription({
      action: 'subscribe',
      id: 'listings-1',
      stream: 'listings',
      history: 25,
      filters: { provider: 'greenhouse', employerId: 'employer-1' }
    })).toEqual({
      id: 'listings-1',
      stream: 'listings',
      history: 25,
      filters: { provider: 'greenhouse', employerId: 'employer-1' }
    });
  });

  it('accepts the task stream without filters', () => {
    expect(validateRealtimeSubscription({ action: 'subscribe', id: 'tasks-ui', stream: 'tasks' })).toEqual({
      id: 'tasks-ui', stream: 'tasks', filters: {}, history: 0
    });
  });

  it('rejects invalid actions, streams, filters, and history', () => {
    expect(validateRealtimeSubscription({ action: 'listen', stream: 'posts' })).toEqual({ error: 'action must be subscribe' });
    expect(validateRealtimeSubscription({ action: 'subscribe', stream: 'unknown' })).toEqual({ error: 'stream must be listings, posts, company_activity, or tasks' });
    expect(validateRealtimeSubscription({ action: 'subscribe', stream: 'posts', filters: [] })).toEqual({ error: 'filters must be an object' });
    expect(validateRealtimeSubscription({ action: 'subscribe', stream: 'posts', history: -1 })).toEqual({ error: 'history must be a non-negative number' });
  });
});
