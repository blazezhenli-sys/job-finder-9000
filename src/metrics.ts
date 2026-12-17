import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createServer } from 'node:http';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import { pool } from './db.js';

export const metricsRegistry = new Registry();
metricsRegistry.setDefaultLabels({ service: process.env.METRICS_SERVICE_NAME ?? 'hiring-signal-discovery' });
collectDefaultMetrics({ register: metricsRegistry });

const httpRequests = new Counter({
  name: 'http_requests_total', help: 'HTTP requests handled by the API.',
  labelNames: ['method', 'route', 'status_code'] as const, registers: [metricsRegistry]
});
const httpDuration = new Histogram({
  name: 'http_request_duration_seconds', help: 'HTTP request duration in seconds.',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10], registers: [metricsRegistry]
});
const taskRuns = new Counter({
  name: 'background_task_runs_total', help: 'Completed background task cycles.',
  labelNames: ['task', 'outcome'] as const, registers: [metricsRegistry]
});
const taskDuration = new Histogram({
  name: 'background_task_duration_seconds', help: 'Background task cycle duration in seconds.',
  labelNames: ['task', 'outcome'] as const,
  buckets: [0.1, 0.5, 1, 5, 15, 30, 60, 300, 900], registers: [metricsRegistry]
});
const poolGauge = new Gauge({
  name: 'postgres_pool_connections', help: 'PostgreSQL pool connections by state.',
  labelNames: ['state'] as const, registers: [metricsRegistry], collect() {
    this.set({ state: 'total' }, pool.totalCount);
    this.set({ state: 'idle' }, pool.idleCount);
    this.set({ state: 'waiting' }, pool.waitingCount);
  }
});
const queueGauge = new Gauge({
  name: 'background_queue_items', help: 'Persisted background tasks by queue and status.',
  labelNames: ['queue', 'state'] as const, registers: [metricsRegistry],
  async collect() {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([pool.query(`
        SELECT queue, status, count(*)::int AS count FROM (
          SELECT 'listing_poll' AS queue, status FROM listing_poll_tasks
          UNION ALL SELECT 'company_enrichment', status FROM company_enrichment_tasks
          UNION ALL SELECT 'company_social', status FROM company_social_poll_tasks
          UNION ALL SELECT 'listing_discovery', status FROM listing_discovery_jobs
          UNION ALL SELECT 'listing_discovery_candidates', status FROM listing_discovery_candidates
        ) tasks
        WHERE (queue = 'listing_discovery_candidates' AND status = 'candidate')
          OR (queue <> 'listing_discovery_candidates' AND status IN ('queued', 'running'))
        GROUP BY queue, status
      `), new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error('Queue metrics query timed out')), 1500);
        timeout.unref();
      })]);
      this.reset();
      for (const row of result.rows) {
        const queue = String(row.queue);
        const state = String(row.status);
        if (['listing_poll', 'company_enrichment', 'company_social', 'listing_discovery', 'listing_discovery_candidates'].includes(queue)
          && ['queued', 'running', 'candidate'].includes(state)) {
          this.set({ queue, state }, Number(row.count));
        }
      }
    } catch {
      // Metrics remain scrapeable while migrations or PostgreSQL are unavailable.
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
});

export function recordTaskRun(task: string, outcome: 'success' | 'error', durationSeconds: number) {
  taskRuns.inc({ task, outcome });
  taskDuration.observe({ task, outcome }, durationSeconds);
}

export async function trackTask<T>(task: string, run: () => Promise<T>): Promise<T> {
  const startedAt = process.hrtime.bigint();
  try {
    const result = await run();
    recordTaskRun(task, 'success', Number(process.hrtime.bigint() - startedAt) / 1e9);
    return result;
  } catch (error) {
    recordTaskRun(task, 'error', Number(process.hrtime.bigint() - startedAt) / 1e9);
    throw error;
  }
}

function routeLabel(request: FastifyRequest): string {
  return request.routeOptions.url ?? 'unmatched';
}

export function registerHttpMetrics(app: FastifyInstance) {
  app.addHook('onRequest', async (request) => { (request as FastifyRequest & { metricsStartedAt?: bigint }).metricsStartedAt = process.hrtime.bigint(); });
  app.addHook('onResponse', async (request, reply) => {
    const route = routeLabel(request);
    if (route === '/metrics') return;
    const labels = { method: request.method, route, status_code: String(reply.statusCode) };
    httpRequests.inc(labels);
    const startedAt = (request as FastifyRequest & { metricsStartedAt?: bigint }).metricsStartedAt;
    if (startedAt) httpDuration.observe(labels, Number(process.hrtime.bigint() - startedAt) / 1e9);
  });
  app.get('/metrics', async (_request: FastifyRequest, reply: FastifyReply) => {
    reply.header('Content-Type', metricsRegistry.contentType);
    try { return reply.send(await metricsRegistry.metrics()); }
    catch { return reply.code(503).type('text/plain').send('Metrics temporarily unavailable'); }
  });
}

export async function metricsText() { return metricsRegistry.metrics(); }

export function createWorkerMetricsServer() {
  return createServer(async (request, response) => {
    if (request.method !== 'GET' || request.url?.split('?')[0] !== '/metrics') {
      response.writeHead(404).end('Not found');
      return;
    }
    try {
      response.writeHead(200, { 'Content-Type': metricsRegistry.contentType });
      response.end(await metricsRegistry.metrics());
    } catch {
      response.writeHead(503).end('Metrics temporarily unavailable');
    }
  });
}
