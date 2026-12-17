import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createWorkerMetricsServer, metricsRegistry, registerHttpMetrics, trackTask } from './metrics.js';

describe('Prometheus metrics', () => {
  it('serves API metrics, tracks templated routes, and excludes its own scrape route', async () => {
    const app = Fastify();
    registerHttpMetrics(app);
    app.get('/items/:id', async () => ({ ok: true }));

    const before = await metricsRegistry.metrics();
    const countBefore = Number(before.match(/http_requests_total\{[^}]*route="\/items\/:id"[^}]*\} (\d+)/)?.[1] ?? 0);
    const itemResponse = await app.inject({ method: 'GET', url: '/items/secret-value' });
    expect(itemResponse.statusCode).toBe(200);
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('http_requests_total');
    expect(response.body).toContain('route="/items/:id"');
    expect(response.body).not.toContain('secret-value');
    expect(response.body).not.toMatch(/http_requests_total\{[^}]*route="\/metrics"/);
    const countAfter = Number(response.body.match(/http_requests_total\{[^}]*route="\/items\/:id"[^}]*\} (\d+)/)?.[1]);
    expect(countAfter).toBe(countBefore + 1);
    const secondScrape = await app.inject({ method: 'GET', url: '/metrics' });
    const countOnSecondScrape = Number(secondScrape.body.match(/http_requests_total\{[^}]*route="\/items\/:id"[^}]*\} (\d+)/)?.[1]);
    expect(countOnSecondScrape).toBe(countAfter);
    await app.close();
  });

  it('tracks bounded task outcomes and serves worker metrics over HTTP', async () => {
    await trackTask('metrics_test_task', async () => undefined);
    await expect(trackTask('metrics_test_task', async () => { throw new Error('expected'); })).rejects.toThrow('expected');
    const server = createWorkerMetricsServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
      const response = await fetch(`http://127.0.0.1:${address.port}/metrics`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/plain');
      const body = await response.text();
      expect(body).toContain('background_task_runs_total{task="metrics_test_task",outcome="success"');
      expect(body).toContain('background_task_runs_total{task="metrics_test_task",outcome="error"');
      expect(body).toContain('postgres_pool_connections');
      expect(body).toContain('background_queue_items');
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
