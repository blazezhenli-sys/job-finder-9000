import type { IncomingMessage, Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { pool } from './db.js';
import { events } from './pipeline-service.js';
import { marketWhere, type MarketQuery } from './listings/market.js';
import { hasPrivateApiKey } from './auth.js';

export type RealtimeStream = 'listings' | 'posts' | 'company_activity' | 'tasks';

export type RealtimeFilters = Record<string, unknown>;

export const MAX_REALTIME_HISTORY = 500;

type Subscription = {
  id: string;
  stream: RealtimeStream;
  filters: RealtimeFilters;
  replaying: boolean;
  queued: Array<{ event: string; data: unknown }>;
};

type SocketWithSubscriptions = WebSocket & { subscriptions?: Map<string, Subscription>; publicTasksOnly?: boolean };
let taskNotificationReady: Promise<void> = Promise.resolve();

const sourceValues = new Set(['bluesky', 'hacker_news', 'mastodon', 'reddit', 'x']);
const signalCategories = new Set(['direct_hiring', 'service_request', 'employee_referral', 'firsthand_announcement', 'aggregated_listing', 'uncertain']);

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

export function normalizeHistoryLimit(value: unknown): number {
  const parsed = numberValue(value);
  if (parsed === undefined) return 0;
  return Math.min(MAX_REALTIME_HISTORY, Math.max(0, Math.floor(parsed)));
}

export function validateRealtimeSubscription(value: unknown): { stream: RealtimeStream; filters: RealtimeFilters; history: number; id?: string } | { error: string } {
  const message = objectValue(value);
  if (message.action !== 'subscribe') return { error: 'action must be subscribe' };
  if (message.stream !== 'listings' && message.stream !== 'posts' && message.stream !== 'company_activity' && message.stream !== 'tasks') return { error: 'stream must be listings, posts, company_activity, or tasks' };
  if (message.id !== undefined && (!stringValue(message.id) || String(message.id).length > 100)) return { error: 'id must be a non-empty string of at most 100 characters' };
  if (message.filters !== undefined && (typeof message.filters !== 'object' || message.filters === null || Array.isArray(message.filters))) return { error: 'filters must be an object' };
  const history = numberValue(message.history);
  if (message.history !== undefined && (history === undefined || history < 0)) return { error: 'history must be a non-negative number' };
  return {
    id: stringValue(message.id),
    stream: message.stream,
    filters: objectValue(message.filters),
    history: normalizeHistoryLimit(message.history)
  };
}

function sendJson(socket: WebSocket, message: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function dateValue(value: unknown): Date | undefined {
  if (value instanceof Date) return value;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) return undefined;
  return new Date(value);
}

function dateMatches(value: unknown, filters: RealtimeFilters, afterKey: string, beforeKey: string): boolean {
  const date = dateValue(value);
  if (!date) return true;
  const after = dateValue(filters[afterKey]);
  const before = dateValue(filters[beforeKey]);
  return (!after || date >= after) && (!before || date < before);
}

function includesText(value: unknown, query: string | undefined): boolean {
  return !query || String(value ?? '').toLowerCase().includes(query.toLowerCase());
}

function arrayHas(value: unknown, wanted: string | undefined): boolean {
  if (!wanted) return true;
  if (Array.isArray(value)) return value.map(String).includes(wanted);
  return false;
}

function listingMatches(row: Record<string, unknown>, filters: RealtimeFilters): boolean {
  const active = stringValue(filters.active);
  if (active !== 'all' && Boolean(row.is_active) !== (active !== 'false')) return false;
  const provider = stringValue(filters.provider);
  if (provider && row.provider !== provider) return false;
  const category = stringValue(filters.category);
  if (category && (String(row.job_category || 'unknown') || 'unknown') !== category) return false;
  if (!arrayHas(row.engineering_specialties, stringValue(filters.specialty))) return false;
  if (!arrayHas(row.technologies, stringValue(filters.technology))) return false;
  const employer = stringValue(filters.employer);
  if (employer && !String(row.employer_name || '').toLowerCase().includes(employer.toLowerCase())) return false;
  if (stringValue(filters.employerId) && row.employer_id !== filters.employerId) return false;
  if (stringValue(filters.companySize) && row.company_size !== filters.companySize) return false;
  if (stringValue(filters.boardId) && row.board_id !== filters.boardId) return false;
  if (!includesText(`${row.title || ''} ${row.description || ''}`, stringValue(filters.q))) return false;
  const signals = objectValue(row.location_signals);
  if (!arrayHas(signals.regions, stringValue(filters.region))) return false;
  if (!arrayHas(signals.countries, stringValue(filters.country)) && !arrayHas(signals.locations, stringValue(filters.country))) return false;
  if (stringValue(filters.workMode) && row.remote_mode !== filters.workMode) return false;
  if (stringValue(filters.employmentType) && !String(row.employment_type || '').toLowerCase().includes(String(filters.employmentType).toLowerCase())) return false;
  if (stringValue(filters.seniority) && !String(row.seniority || '').toLowerCase().includes(String(filters.seniority).toLowerCase())) return false;
  if (stringValue(filters.location) && !`${row.location || ''} ${JSON.stringify(row.secondary_locations || [])} ${JSON.stringify(row.geographic_restrictions || [])}`.toLowerCase().includes(String(filters.location).toLowerCase())) return false;
  if (stringValue(filters.salaryCurrency) && row.compensation_currency !== String(filters.salaryCurrency).toUpperCase()) return false;
  const minSalary = numberValue(filters.minSalary);
  if (minSalary !== undefined && minSalary > 0 && Number(row.compensation_max ?? row.compensation_min ?? 0) < minSalary) return false;
  const maxSalary = numberValue(filters.maxSalary);
  if (maxSalary !== undefined && maxSalary > 0 && Number(row.compensation_min ?? row.compensation_max ?? 0) > maxSalary) return false;
  if (!dateMatches(row.published_at, filters, 'publishedAfter', 'publishedBefore')) return false;
  if (!dateMatches(row.first_observed_at, filters, 'firstObservedAfter', 'firstObservedBefore')) return false;
  return true;
}

function postMatches(row: Record<string, unknown>, filters: RealtimeFilters): boolean {
  const source = stringValue(filters.source);
  if (source && row.source !== source) return false;
  const category = stringValue(filters.signalCategory ?? filters.category);
  if (category && row.signal_category !== category) return false;
  const minQuality = numberValue(filters.minQuality);
  if (minQuality !== undefined && Number(row.signal_quality || 0) < minQuality) return false;
  const minScore = numberValue(filters.minScore);
  if (minScore !== undefined && Number(row.score || 0) < minScore) return false;
  if (stringValue(filters.author) && !`${row.author_name || ''} ${row.author_handle || ''}`.toLowerCase().includes(String(filters.author).toLowerCase())) return false;
  if (!includesText(row.text, stringValue(filters.q))) return false;
  if (stringValue(filters.status) && row.status !== filters.status) return false;
  if (stringValue(filters.workMode) && objectValue(row.location_signals).workMode !== filters.workMode) return false;
  if (filters.includeSuppressed === false && Boolean(row.suppressed)) return false;
  if (filters.suppressed !== undefined && Boolean(row.suppressed) !== Boolean(filters.suppressed)) return false;
  if (!dateMatches(row.published_at, filters, 'publishedAfter', 'publishedBefore')) return false;
  if (!dateMatches(row.first_seen_at, filters, 'firstSeenAfter', 'firstSeenBefore')) return false;
  return true;
}

function companyActivityMatches(row: Record<string, unknown>, filters: RealtimeFilters): boolean {
  const activityType = stringValue(filters.activityType ?? filters.type);
  if (activityType && row.activity_type !== activityType) return false;
  const eventType = stringValue(filters.eventType);
  if (eventType && row.event_type !== eventType) return false;
  const platform = stringValue(filters.platform);
  if (platform && row.platform !== platform && row.provider !== platform) return false;
  if (stringValue(filters.employerId) && row.employer_id !== filters.employerId) return false;
  if (stringValue(filters.employer) && !String(row.employer_name || '').toLowerCase().includes(String(filters.employer).toLowerCase())) return false;
  if (!includesText(`${row.title || ''} ${row.text || ''}`, stringValue(filters.q))) return false;
  return dateMatches(row.activity_at, filters, 'after', 'before');
}

function matches(stream: RealtimeStream, data: unknown, filters: RealtimeFilters): boolean {
  const row = objectValue(data);
  if (stream === 'listings') return listingMatches(objectValue(row.listing ?? row), filters);
  if (stream === 'posts') return postMatches(row, filters);
  return stream === 'company_activity' ? companyActivityMatches(row, filters) : true;
}

const taskTables = { listing: 'listing_poll_tasks', enrichment: 'company_enrichment_tasks', social: 'company_social_poll_tasks' } as const;
type TaskKind = keyof typeof taskTables;
const taskSelects: Record<TaskKind, string> = {
  listing: `SELECT t.*, e.id AS employer_id, b.provider, b.board_identifier, b.board_url, e.name AS employer_name, ROUND(EXTRACT(EPOCH FROM (COALESCE(t.completed_at, now()) - t.started_at)) * 1000)::int AS duration_ms FROM listing_poll_tasks t JOIN job_boards b ON b.id=t.board_id JOIN employers e ON e.id=b.employer_id`,
  enrichment: `SELECT t.*, e.name AS employer_name, e.website AS company_website, ROUND(EXTRACT(EPOCH FROM (COALESCE(t.completed_at, now()) - t.started_at)) * 1000)::int AS duration_ms FROM company_enrichment_tasks t JOIN employers e ON e.id=t.employer_id`,
  social: `SELECT t.*, e.name AS employer_name, ROUND(EXTRACT(EPOCH FROM (COALESCE(t.completed_at, now()) - t.started_at)) * 1000)::int AS duration_ms FROM company_social_poll_tasks t JOIN employers e ON e.id=t.employer_id`
};

async function taskSnapshot() {
  const results = await Promise.all((Object.keys(taskTables) as TaskKind[]).map(async (kind) => {
    const base = taskSelects[kind];
    const [active, history] = await Promise.all([
      pool.query(`${base} WHERE t.status IN ('queued','running') ORDER BY CASE t.status WHEN 'running' THEN 0 ELSE 1 END,t.queued_at LIMIT 500`),
      pool.query(`${base} WHERE t.status IN ('completed','failed') ORDER BY t.completed_at DESC NULLS LAST LIMIT 100`)
    ]);
    return [kind, { active: active.rows, history: history.rows }] as const;
  }));
  return Object.fromEntries(results);
}

async function taskDetails(kind: TaskKind, id: string) {
  const result = await pool.query(`${taskSelects[kind]} WHERE t.id=$1`, [id]);
  return result.rows[0];
}

const listingSelect = `SELECT l.id, l.board_id, l.provider, l.provider_job_id, l.title, l.description, l.department, l.team, l.location,
    l.secondary_locations, l.remote_mode, l.geographic_restrictions, l.employment_type, l.seniority, l.compensation,
    l.compensation_min, l.compensation_max, l.compensation_currency, l.compensation_period, l.compensation_estimated,
    l.application_url, l.original_url, l.published_at, l.source_updated_at, l.first_observed_at, l.last_observed_at,
    l.last_successful_board_check, l.is_active, l.consecutive_missing_checks, l.personal_relevance, l.relevance_breakdown,
    l.location_signals, l.location_fit, l.location_fit_score, l.location_fit_reasons, l.status, l.company_name,
    l.engineering_specialties, l.technologies, l.job_category, l.primary_specialty, l.classification_version,
    l.classification_method, l.updated_at, b.board_identifier, b.status AS board_status, e.id AS employer_id, e.name AS employer_name, e.company_size, e.company_stage
  FROM job_listings l JOIN job_boards b ON b.id=l.board_id JOIN employers e ON e.id=b.employer_id`;

async function listingHistory(filters: RealtimeFilters, limit: number): Promise<unknown[]> {
  const values: unknown[] = [];
  const query = filters as MarketQuery;
  const conditions = [marketWhere(query, values, 'l')];
  const employerId = stringValue(filters.employerId);
  if (employerId) { values.push(employerId); conditions.push(`e.id=$${values.length}`); }
  const boardId = stringValue(filters.boardId);
  if (boardId) { values.push(boardId); conditions.push(`l.board_id=$${values.length}`); }
  values.push(limit);
  const result = await pool.query(`${listingSelect} WHERE ${conditions.join(' AND ')} ORDER BY COALESCE(l.last_observed_at,l.updated_at) DESC, l.id DESC LIMIT $${values.length}`, values);
  return result.rows;
}

async function postHistory(filters: RealtimeFilters, limit: number): Promise<unknown[]> {
  const values: unknown[] = [];
  const conditions: string[] = [];
  const source = stringValue(filters.source);
  if (source && !sourceValues.has(source)) return [];
  if (source && sourceValues.has(source)) { values.push(source); conditions.push(`o.source=$${values.length}`); }
  const category = stringValue(filters.signalCategory ?? filters.category);
  if (category && !signalCategories.has(category)) return [];
  if (category && signalCategories.has(category)) { values.push(category); conditions.push(`o.signal_category=$${values.length}`); }
  const minQuality = numberValue(filters.minQuality);
  if (minQuality !== undefined) { values.push(minQuality); conditions.push(`o.signal_quality >= $${values.length}`); }
  const minScore = numberValue(filters.minScore);
  if (minScore !== undefined) { values.push(minScore); conditions.push(`o.score >= $${values.length}`); }
  const status = stringValue(filters.status);
  if (status) { values.push(status); conditions.push(`o.status=$${values.length}`); }
  const workMode = stringValue(filters.workMode);
  if (workMode) { values.push(workMode); conditions.push(`o.location_signals->>'workMode'=$${values.length}`); }
  const author = stringValue(filters.author);
  if (author) { values.push(`%${author}%`); conditions.push(`(o.author_name ILIKE $${values.length} OR o.author_handle ILIKE $${values.length})`); }
  const q = stringValue(filters.q);
  if (q) { values.push(q); conditions.push(`to_tsvector('simple', coalesce(o.text,'')) @@ plainto_tsquery('simple', $${values.length})`); }
  if (filters.suppressed !== undefined) { values.push(Boolean(filters.suppressed)); conditions.push(`o.suppressed=$${values.length}`); }
  if (filters.includeSuppressed === false) conditions.push('o.suppressed=false');
  const after = dateValue(filters.publishedAfter);
  if (after) { values.push(after); conditions.push(`o.published_at >= $${values.length}`); }
  const before = dateValue(filters.publishedBefore);
  if (before) { values.push(before); conditions.push(`o.published_at < $${values.length}`); }
  const firstSeenAfter = dateValue(filters.firstSeenAfter);
  if (firstSeenAfter) { values.push(firstSeenAfter); conditions.push(`o.first_seen_at >= $${values.length}`); }
  const firstSeenBefore = dateValue(filters.firstSeenBefore);
  if (firstSeenBefore) { values.push(firstSeenBefore); conditions.push(`o.first_seen_at < $${values.length}`); }
  values.push(limit);
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(`SELECT o.* FROM opportunities o ${where} ORDER BY o.published_at DESC, o.first_seen_at DESC, o.id DESC LIMIT $${values.length}`, values);
  return result.rows;
}

async function companyActivityHistory(filters: RealtimeFilters, limit: number): Promise<unknown[]> {
  const activityType = stringValue(filters.activityType ?? filters.type);
  const eventType = stringValue(filters.eventType);
  const includeListingEvents = !activityType || activityType === 'listing_event';
  const includeBoardObservations = !activityType || activityType === 'board_observation';
  const includeSocialPosts = (!activityType && !eventType) || (activityType === 'social_post' && !eventType);
  const rows: Record<string, unknown>[] = [];
  const commonValues: unknown[] = [];
  const common: string[] = [];
  const employerId = stringValue(filters.employerId);
  if (employerId) { commonValues.push(employerId); common.push(`e.id=$${commonValues.length}`); }
  const employer = stringValue(filters.employer);
  if (employer) { commonValues.push(`%${employer}%`); common.push(`e.name ILIKE $${commonValues.length}`); }
  const platform = stringValue(filters.platform);
  if (platform) { commonValues.push(platform); common.push(`PLATFORM_FILTER_PLACEHOLDER=$${commonValues.length}`); }
  const after = dateValue(filters.after);
  if (after) { commonValues.push(after); common.push(`ACTIVITY_TIME >= $${commonValues.length}`); }
  const before = dateValue(filters.before);
  if (before) { commonValues.push(before); common.push(`ACTIVITY_TIME < $${commonValues.length}`); }
  const q = stringValue(filters.q);
  if (q) { commonValues.push(`%${q}%`); common.push(`TEXT_FILTER_PLACEHOLDER ILIKE $${commonValues.length}`); }
  if (includeListingEvents) {
    const values = [...commonValues];
    const conditions = common.map((condition) => condition.replace('PLATFORM_FILTER_PLACEHOLDER', 'b.provider').replace('ACTIVITY_TIME', 'ev.observed_at').replace('TEXT_FILTER_PLACEHOLDER', `concat(l.title,' ',ev.current_value::text,' ',ev.previous_value::text)`));
    if (eventType) { values.push(eventType); conditions.push(`ev.event_type=$${values.length}`); }
    const result = await pool.query(`SELECT ev.id, 'listing_event' AS activity_type, ev.event_type, ev.observed_at AS activity_at, ev.source_updated_at, ev.previous_value, ev.current_value,
        l.id AS listing_id, l.title, l.provider, l.board_id, b.board_identifier, e.id AS employer_id, e.name AS employer_name
      FROM listing_events ev JOIN job_listings l ON l.id=ev.listing_id JOIN job_boards b ON b.id=ev.board_id JOIN employers e ON e.id=b.employer_id
      WHERE ${conditions.length ? conditions.join(' AND ') : 'TRUE'} ORDER BY ev.observed_at DESC, ev.id DESC LIMIT $${values.length + 1}`, [...values, limit]);
    rows.push(...result.rows);
  }
  if (includeBoardObservations && !eventType) {
    const values = [...commonValues];
    const conditions = common.map((condition) => condition.replace('PLATFORM_FILTER_PLACEHOLDER', 'b.provider').replace('ACTIVITY_TIME', 'o.observed_at').replace('TEXT_FILTER_PLACEHOLDER', `concat(b.board_identifier,' ',o.listings_seen::text,' ',o.new_listings::text)`));
    const result = await pool.query(`SELECT o.id, 'board_observation' AS activity_type, o.observed_at AS activity_at, o.observed_at,
        o.board_id, b.board_identifier, b.provider, o.listings_seen, o.active_engineering, o.new_listings, o.new_engineering, o.missing_listings,
        e.id AS employer_id, e.name AS employer_name
      FROM listing_board_observations o JOIN job_boards b ON b.id=o.board_id JOIN employers e ON e.id=b.employer_id
      WHERE ${conditions.length ? conditions.join(' AND ') : 'TRUE'} ORDER BY o.observed_at DESC, o.id DESC LIMIT $${values.length + 1}`, [...values, limit]);
    rows.push(...result.rows);
  }
  if (includeSocialPosts) {
    const values = [...commonValues];
    const conditions = common.map((condition) => condition.replace('PLATFORM_FILTER_PLACEHOLDER', 'p.platform').replace('ACTIVITY_TIME', 'p.published_at').replace('TEXT_FILTER_PLACEHOLDER', 'p.text'));
    const result = await pool.query(`SELECT p.id, 'social_post' AS activity_type, p.published_at AS activity_at, p.published_at, p.id AS social_post_id,
        p.social_link_id, p.platform, p.author_name, p.author_handle, p.author_url, p.source_url, p.text, p.fetched_at,
        p.analysis, p.signal_category, p.signal_quality, p.signal_qualifies, e.id AS employer_id, e.name AS employer_name
      FROM company_social_posts p JOIN employers e ON e.id=p.employer_id
      WHERE ${conditions.length ? conditions.join(' AND ') : 'TRUE'} ORDER BY p.published_at DESC, p.id DESC LIMIT $${values.length + 1}`, [...values, limit]);
    rows.push(...result.rows);
  }
  return rows.sort((a, b) => (dateValue(b.activity_at)?.getTime() ?? 0) - (dateValue(a.activity_at)?.getTime() ?? 0)).slice(0, limit);
}

async function sendEvent(socket: SocketWithSubscriptions, stream: RealtimeStream, data: unknown, event: string): Promise<void> {
  const subscriptions = socket.subscriptions;
  if (!subscriptions) return;
  let eventData = data;
  const boardId = stringValue(objectValue(data).boardId);
  if (stream === 'listings' && boardId && [...subscriptions.values()].some((subscription) => subscription.stream === 'listings' && stringValue(subscription.filters.companySize))) {
    const result = await pool.query('SELECT e.company_size FROM job_boards b JOIN employers e ON e.id=b.employer_id WHERE b.id=$1', [boardId]);
    eventData = { ...objectValue(data), company_size: result.rows[0]?.company_size };
  }
  for (const subscription of subscriptions.values()) {
    if (subscription.stream !== stream || !matches(stream, eventData, subscription.filters)) continue;
    if (subscription.replaying) subscription.queued.push({ event, data: eventData });
    else sendJson(socket, { type: 'event', subscriptionId: subscription.id, stream, event, data: eventData });
  }
}

async function subscribe(socket: SocketWithSubscriptions, message: unknown): Promise<void> {
  const validated = validateRealtimeSubscription(message);
  if ('error' in validated) { sendJson(socket, { type: 'error', error: validated.error }); return; }
  if (socket.publicTasksOnly && validated.stream !== 'tasks') { sendJson(socket, { type: 'error', error: 'This connection is limited to task updates' }); return; }
  const id = validated.id ?? randomUUID();
  const subscription: Subscription = { id, stream: validated.stream, filters: validated.filters, replaying: true, queued: [] };
  const subscriptions = socket.subscriptions ?? new Map<string, Subscription>();
  socket.subscriptions = subscriptions;
  subscriptions.set(id, subscription);
  sendJson(socket, { type: 'subscribed', subscriptionId: id, stream: subscription.stream, history: validated.history, maxHistory: MAX_REALTIME_HISTORY });
  try {
    if (subscription.stream === 'tasks') {
      await taskNotificationReady;
      const snapshot = await taskSnapshot();
      if (subscriptions.get(id) !== subscription) return;
      sendJson(socket, { type: 'task_snapshot', subscriptionId: id, stream: 'tasks', data: snapshot });
      subscription.replaying = false;
      for (const item of subscription.queued.splice(0)) sendJson(socket, { type: 'event', subscriptionId: id, stream: 'tasks', event: item.event, data: item.data });
      return;
    }
    const data = validated.history === 0 ? [] : subscription.stream === 'listings'
      ? await listingHistory(subscription.filters, validated.history)
      : subscription.stream === 'posts'
        ? await postHistory(subscription.filters, validated.history)
        : await companyActivityHistory(subscription.filters, validated.history);
    if (subscriptions.get(id) !== subscription) return;
    sendJson(socket, { type: 'history', subscriptionId: id, stream: subscription.stream, data });
    subscription.replaying = false;
    if (subscriptions.get(id) !== subscription) return;
    for (const item of subscription.queued.splice(0)) sendJson(socket, { type: 'event', subscriptionId: id, stream: subscription.stream, event: item.event, data: item.data });
  } catch (error) {
    if (subscriptions.get(id) !== subscription) return;
    subscriptions.delete(id);
    sendJson(socket, { type: 'error', subscriptionId: id, error: error instanceof Error ? error.message : String(error) });
  }
}

function handleMessage(socket: SocketWithSubscriptions, raw: Buffer | ArrayBuffer | Buffer[]): void {
  let message: unknown;
  try {
    const bytes = Array.isArray(raw) ? Buffer.concat(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : raw;
    message = JSON.parse(bytes.toString('utf8'));
  }
  catch { sendJson(socket, { type: 'error', error: 'message must be valid JSON' }); return; }
  const object = objectValue(message);
  if (object.action === 'subscribe') { void subscribe(socket, message); return; }
  if (object.action === 'unsubscribe') {
    const id = stringValue(object.subscriptionId);
    if (!id) { sendJson(socket, { type: 'error', error: 'subscriptionId is required' }); return; }
    socket.subscriptions?.delete(id);
    sendJson(socket, { type: 'unsubscribed', subscriptionId: id });
    return;
  }
  sendJson(socket, { type: 'error', error: 'action must be subscribe or unsubscribe' });
}

export function installRealtimeWebSocket(server: Server, privateApiKey: string): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const sockets = new Set<SocketWithSubscriptions>();
  const onListing = (data: unknown) => sockets.forEach((socket) => sendEvent(socket, 'listings', data, 'changed'));
  const onPost = (data: unknown) => sockets.forEach((socket) => sendEvent(socket, 'posts', data, 'created'));
  const onCompanyActivity = (data: unknown) => sockets.forEach((socket) => sendEvent(socket, 'company_activity', data, 'activity'));
  const listener = pool.connect().then(async (client) => {
    await client.query('LISTEN task_queue_changes');
    const onNotification = (message: { channel?: string; payload?: string }) => {
      if (message.channel !== 'task_queue_changes' || !message.payload) return;
      let payload: { kind?: TaskKind; id?: string; status?: string };
      try { payload = JSON.parse(message.payload); } catch { return; }
      if (!payload.kind || !Object.hasOwn(taskTables, payload.kind) || !payload.id) return;
      void taskDetails(payload.kind, payload.id).then((task) => {
        if (task) sockets.forEach((socket) => sendEvent(socket, 'tasks', { kind: payload.kind, task }, 'changed'));
      }).catch((error) => console.error('[realtime] failed to load task update', error));
    };
    client.on('notification', onNotification);
    return () => { client.off('notification', onNotification); client.release(); };
  });
  taskNotificationReady = listener.then(() => undefined);
  events.on('listing', onListing);
  events.on('opportunity', onPost);
  events.on('company-activity', onCompanyActivity);

  const onUpgrade = (request: IncomingMessage, socket: import('node:net').Socket, head: Buffer) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname !== '/api/ws') return;
    const publicTasksOnly = url.searchParams.get('scope') === 'tasks';
    if (!publicTasksOnly && !hasPrivateApiKey(request.headers, privateApiKey)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: ApiKey realm="Hiring Signals"\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (client) => {
      const connected = client as SocketWithSubscriptions;
      connected.publicTasksOnly = publicTasksOnly;
      sockets.add(connected);
      connected.subscriptions = new Map();
      sendJson(connected, { type: 'ready', protocol: 'hiring-signals.v1', maxHistory: MAX_REALTIME_HISTORY });
      connected.on('message', (message) => handleMessage(connected, message));
      connected.on('close', () => { sockets.delete(connected); connected.subscriptions?.clear(); });
      connected.on('error', () => { sockets.delete(connected); connected.subscriptions?.clear(); });
    });
  };
  server.on('upgrade', onUpgrade);
  return () => {
    server.off('upgrade', onUpgrade);
    events.off('listing', onListing);
    events.off('opportunity', onPost);
    events.off('company-activity', onCompanyActivity);
    void listener.then((close) => close()).catch(() => undefined);
    sockets.forEach((socket) => socket.close(1001, 'server shutting down'));
    sockets.clear();
    wss.close();
  };
}
