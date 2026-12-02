// A fake GoTo (auth + API on one node:http server) for tests. Answers are modeled on the
// reference apps (swu-ideas, party-invites, geeks-tracker). Later tasks add API routes
// with `fake.route(method, pathPrefix, handler)`.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';

export interface FakeRequest {
  method: string;
  /** Path including the query string, as sent. */
  path: string;
  /** Path without the query string. */
  pathname: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string;
}

export interface FakeResponse {
  status: number;
  /** Serialized as JSON unless it's a string; omitted → empty body. */
  body?: unknown;
  /** Sent as the Location header (redirects). */
  location?: string;
}

/**
 * A call for the call-events-report routes, in the shape observed live on 2026-11-19: the
 * summary names the dialled number in caller.type.number; the full report names it in a
 * PHONE_NUMBER participant's type.
 */
export interface FakeCall {
  id: string;
  /** callCreated (ISO). */
  created: string;
  /** callEnded (ISO), when set. */
  ended?: string;
  /** Default 'INBOUND'. */
  direction?: string;
  /** The number that was called. */
  dialled?: string;
  /** null or absent: withheld. */
  callerNumber?: string | null;
  callerName?: string | null;
  /** callerOutcome; default 'MISSED'. */
  outcome?: string;
  /** false: the summary leaves the dialled number out, so the full report must be read. */
  summaryHasDialled?: boolean;
  /** false: the summary's caller has no `type` at all. */
  summaryHasType?: boolean;
  /** Participants listed in the full report before the one dialled to `dialled`. */
  extraParticipants?: unknown[];
}

export type FakeHandler = (req: FakeRequest) => FakeResponse | Promise<FakeResponse>;

export interface FakeGoTo {
  url: string; // use as authBaseUrl AND apiBaseUrl
  requests: Array<{ method: string; path: string; headers: Record<string, string>; body: string }>;
  sent: Array<{ ownerPhoneNumber: string; contactPhoneNumbers: string[]; body: string }>;
  /**
   * valid: access tokens the API accepts (clear() it to force a 401).
   * refresh: the refresh token the token endpoint accepts (and returns on code exchange).
   * codes: authorization code → required redirect_uri ('' = any).
   * sub: when set, issued access tokens are JWTs with this user id (else opaque, as before).
   */
  tokens: {
    valid: Set<string>;
    refresh: string;
    rotateOnRefresh: boolean;
    codes: Map<string, string>;
    sub?: string;
  };
  /** The next request matching method + path prefix gets `status` (+ body) instead. */
  failNext(method: string, pathPrefix: string, status: number, body?: unknown): void;
  /** The next matching request is accepted but never answered (timeout tests). */
  hangNext(method: string, pathPrefix: string): void;
  /** Body served for GET /identity/v1/Users/me (default: one account, acct-1). */
  me: unknown;
  /**
   * Pages served by GET /voice-admin/v1/phone-numbers (items per page), for any accountKey.
   * pageMarker is the next page's index as a string; the last page carries no nextPageMarker.
   */
  numbersPages: unknown[][];
  /**
   * Messages served by the polling routes. `from` is the contact and `to` our number;
   * `direction: 'OUT'` makes it one of our sends to that contact (default 'IN').
   */
  inbound: Array<{
    id: string;
    from: string;
    to: string;
    body: string;
    timestamp: string;
    direction?: 'IN' | 'OUT';
  }>;
  /** Page size for the polling routes, overriding the request's pageSize (paging tests). */
  pollPageSize?: number;
  /** Calls served by the call-events-report routes (see FakeCall). */
  calls: FakeCall[];
  /** Summary items served verbatim after the ones built from `calls` (odd-shape tests). */
  callSummariesRaw: unknown[];
  /** Every call-events-report request path (with its query), in order. */
  callReportHits: string[];
  /**
   * When set, every report-summaries request answers this status, whatever the token: GoTo
   * refusing the call reports (a missing cr.v1.read scope answers 403, or 401 to any token).
   */
  callReportsRefuse?: number;
  /**
   * Paging of report-summaries that never ends: every page carries all the items and a
   * nextPageMarker, the same one each time ('stuck') or a new one each time ('endless').
   */
  callSummariesPaging?: 'stuck' | 'endless';
  /** Notification channels (party-invites subscribeInbound); `channelId` is `ch-<n>`. */
  channels: Array<{ channelId: string; channelType: string; webhookChannelData?: unknown }>;
  /** Messaging subscriptions; `id` is `sub-<n>`. */
  subscriptions: Array<{
    id: string;
    accountKey: string;
    ownerEntityType: string;
    channelId: string;
    eventTypes: string[];
  }>;
  /**
   * Register a handler. The longest matching prefix wins. API routes require a bearer
   * token from `tokens.valid` (else 401) unless `{ auth: false }`.
   */
  route(method: string, pathPrefix: string, handler: FakeHandler, o?: { auth?: boolean }): void;
  close(): Promise<void>;
}

const token = () => randomBytes(16).toString('hex');
const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
/** An access token shaped like GoTo's: a JWT whose `sub` is the user id. Not really signed. */
const jwt = (sub: string) => `${b64url({ alg: 'RS256' })}.${b64url({ sub, jti: token() })}.sig`;

export async function startFakeGoTo(
  opts: { clientId?: string; clientSecret?: string; port?: number } = {},
): Promise<FakeGoTo> {
  const clientId = opts.clientId ?? 'cid';
  const clientSecret = opts.clientSecret ?? 'csecret';
  const routes: Array<{ method: string; prefix: string; handler: FakeHandler; auth: boolean }> = [];
  const overrides: Array<{ method: string; prefix: string; status?: number; body?: unknown }> = [];

  const takeOverride = (method: string, path: string) => {
    const i = overrides.findIndex((o) => o.method === method && path.startsWith(o.prefix));
    return i === -1 ? undefined : overrides.splice(i, 1)[0];
  };

  const fake: FakeGoTo = {
    url: '',
    requests: [],
    sent: [],
    inbound: [],
    calls: [],
    callSummariesRaw: [],
    callReportHits: [],
    channels: [],
    subscriptions: [],
    me: {
      'urn:scim:schemas:extension:getgo:1.0': {
        accounts: [{ value: 'acct-1', display: 'Test Account' }],
      },
    },
    numbersPages: [[]],
    tokens: { valid: new Set(), refresh: 'refresh-1', rotateOnRefresh: false, codes: new Map() },
    failNext(method, pathPrefix, status, body) {
      overrides.push({ method, prefix: pathPrefix, status, body });
    },
    hangNext(method, pathPrefix) {
      overrides.push({ method, prefix: pathPrefix });
    },
    route(method, pathPrefix, handler, o = {}) {
      routes.push({ method, prefix: pathPrefix, handler, auth: o.auth ?? true });
    },
    close: async () => {
      // Drop hung and keep-alive sockets so node:test has no handles left open.
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  fake.tokens.codes.set('code-ok', '');

  // --- /oauth/token (modeled on swu-ideas tokenRequest) ---
  fake.route(
    'POST',
    '/oauth/token',
    (req) => {
      const expected = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
      if (req.headers.authorization !== expected) {
        return { status: 401, body: { error: 'invalid_client' } };
      }
      const form = new URLSearchParams(req.body);
      // GoTo wants client credentials in the Basic header only.
      if (form.has('client_secret')) return { status: 400, body: { error: 'invalid_request' } };

      const issue = (refresh?: string) => {
        const access = fake.tokens.sub === undefined ? token() : jwt(fake.tokens.sub);
        fake.tokens.valid.add(access);
        return {
          status: 200,
          body: {
            access_token: access,
            token_type: 'Bearer',
            expires_in: 3600,
            ...(refresh ? { refresh_token: refresh } : {}),
          },
        };
      };

      const grant = form.get('grant_type');
      if (grant === 'authorization_code') {
        const required = fake.tokens.codes.get(form.get('code') ?? '');
        if (required === undefined || (required && required !== form.get('redirect_uri'))) {
          return { status: 400, body: { error: 'invalid_grant' } };
        }
        return issue(fake.tokens.refresh);
      }
      if (grant === 'refresh_token') {
        if (form.get('refresh_token') !== fake.tokens.refresh) {
          return { status: 400, body: { error: 'invalid_grant' } };
        }
        if (!fake.tokens.rotateOnRefresh) return issue();
        fake.tokens.refresh = `refresh-${token()}`;
        return issue(fake.tokens.refresh);
      }
      return { status: 400, body: { error: 'unsupported_grant_type' } };
    },
    { auth: false },
  );

  // --- /oauth/authorize: the browser step. Approves at once with code-ok (e2e only). ---
  fake.route(
    'GET',
    '/oauth/authorize',
    (req) => {
      const redirect = req.query.get('redirect_uri');
      if (!redirect) return { status: 400, body: { error: 'invalid_request' } };
      const back = new URL(redirect);
      back.searchParams.set('code', 'code-ok');
      back.searchParams.set('state', req.query.get('state') ?? '');
      return { status: 302, location: back.toString() };
    },
    { auth: false },
  );

  // --- API: identity (party-invites sms.js) ---
  fake.route('GET', '/identity/v1/Users/me', () => ({ status: 200, body: fake.me }));

  // --- API: phone numbers (swu-ideas listNumbers), paged by pageMarker ---
  fake.route('GET', '/voice-admin/v1/phone-numbers', (req) => {
    const index = Number(req.query.get('pageMarker') ?? 0);
    const items = fake.numbersPages[index];
    if (!items) return { status: 400, body: { error: 'bad_page_marker' } };
    const more = index + 1 < fake.numbersPages.length;
    return { status: 200, body: { items, ...(more ? { nextPageMarker: String(index + 1) } : {}) } };
  });

  // --- API: send a text (swu-ideas sendSms). Only accepted sends land in `sent`. ---
  fake.route('POST', '/messaging/v1/messages', (req) => {
    fake.sent.push(JSON.parse(req.body) as FakeGoTo['sent'][number]);
    return { status: 200, body: { id: `msg-${fake.sent.length}` } };
  });

  // --- API: polling (geeks-tracker fetchInbound). Both read `fake.inbound`, filtered by
  // owner number and oldestTimestamp (compared with Date.parse, like GoTo's mixed precision).
  const since = (req: FakeRequest) => Date.parse(req.query.get('oldestTimestamp') ?? '') || 0;
  // Paged like GoTo: pageSize per page (fake.pollPageSize overrides), pageMarker = offset.
  const paged = (req: FakeRequest, all: unknown[]): FakeResponse => {
    const size = fake.pollPageSize ?? (Number(req.query.get('pageSize')) || 100);
    const start = Number(req.query.get('pageMarker') ?? 0);
    const more = start + size < all.length;
    return {
      status: 200,
      body: {
        items: all.slice(start, start + size),
        ...(more ? { nextPageMarker: String(start + size) } : {}),
      },
    };
  };
  const forOwner = (req: FakeRequest) =>
    fake.inbound.filter(
      (m) => m.to === req.query.get('ownerPhoneNumber') && Date.parse(m.timestamp) >= since(req),
    );
  fake.route('GET', '/messaging/v1/conversations', (req) => {
    const last = new Map<string, string>();
    for (const m of forOwner(req)) {
      const prev = last.get(m.from);
      if (!prev || Date.parse(m.timestamp) > Date.parse(prev)) last.set(m.from, m.timestamp);
    }
    const items = [...last].map(([contact, lastMessageTimestamp]) => ({
      contactPhoneNumbers: [contact],
      lastMessageTimestamp,
    }));
    return paged(req, items);
  });
  fake.route('GET', '/messaging/v1/messages', (req) => {
    // Served in reverse order on purpose: callers must sort, not trust the API's order.
    const items = forOwner(req)
      .filter((m) => m.from === req.query.get('contactPhoneNumber'))
      .map((m) => ({
        id: m.id,
        direction: m.direction ?? 'IN',
        authorPhoneNumber: m.direction === 'OUT' ? m.to : m.from,
        ownerPhoneNumber: m.to,
        contactPhoneNumber: m.from,
        body: m.body,
        timestamp: m.timestamp,
      }))
      .reverse();
    return paged(req, items);
  });

  // --- API: call reports (aiogotoconnect's fake_goto.py, from the live shape) ---
  const SUMMARIES = '/call-events-report/v1/report-summaries';
  const REPORTS = '/call-events-report/v1/reports/';
  const callerOf = (c: FakeCall) => ({
    ...(c.callerName != null ? { name: c.callerName } : {}),
    ...(c.callerNumber != null ? { number: c.callerNumber } : {}),
  });
  const callSummary = (c: FakeCall) => {
    const outbound = c.direction === 'OUTBOUND';
    const kind = {
      value: outbound ? 'LINE' : 'PHONE_NUMBER',
      ...(!outbound && c.summaryHasDialled !== false ? { number: c.dialled } : {}),
    };
    return {
      conversationSpaceId: c.id,
      accountKey: 'acct-1',
      callCreated: c.created,
      direction: c.direction ?? 'INBOUND',
      caller: { ...callerOf(c), ...(c.summaryHasType !== false ? { type: kind } : {}) },
      callerOutcome: c.outcome ?? 'MISSED',
      participants: [],
      ...(c.ended ? { callEnded: c.ended } : {}),
    };
  };
  const validBearer = (req: FakeRequest): boolean => {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    return bearer !== undefined && fake.tokens.valid.has(bearer);
  };
  let markers = 0;
  // Checks the token itself (auth: false), so a refusal can ignore the token as GoTo does.
  fake.route(
    'GET',
    SUMMARIES,
    (req) => {
      fake.callReportHits.push(req.path);
      if (fake.callReportsRefuse !== undefined) return { status: fake.callReportsRefuse, body: {} };
      if (!validBearer(req)) return { status: 401, body: { error: 'invalid_token' } };
      if (!req.query.get('accountKey')) {
        return { status: 400, body: { error: 'accountKey required' } };
      }
      const start = Date.parse(req.query.get('startTime') ?? '');
      const end = Date.parse(req.query.get('endTime') ?? '');
      // As GoTo does (seen live 2026-11-19): an empty or reversed window is a 400.
      if (!(start < end)) {
        return { status: 400, body: { error: 'startTime must be before endTime' } };
      }
      const items: unknown[] = fake.calls
        .filter((c) => start <= Date.parse(c.created) && Date.parse(c.created) <= end)
        .map(callSummary)
        // Newest first on purpose: callers must sort, not trust the API's order.
        .reverse();
      if (fake.callSummariesPaging) {
        const marker = fake.callSummariesPaging === 'stuck' ? 'again' : `m${++markers}`;
        return { status: 200, body: { items, nextPageMarker: marker } };
      }
      return paged(req, [...items, ...fake.callSummariesRaw]);
    },
    { auth: false },
  );
  fake.route('GET', REPORTS, (req) => {
    fake.callReportHits.push(req.path);
    const id = decodeURIComponent(req.pathname.slice(REPORTS.length));
    const c = fake.calls.find((x) => x.id === id);
    if (!c) return { status: 404, body: { error: 'not_found' } };
    const mine = { type: { value: 'PHONE_NUMBER', number: c.dialled, caller: callerOf(c) } };
    return {
      status: 200,
      body: {
        conversationSpaceId: id,
        callCreated: c.created,
        direction: c.direction ?? 'INBOUND',
        participants: [...(c.extraParticipants ?? []), mine],
      },
    };
  });

  // --- API: notification channels + subscriptions (party-invites subscribeInbound) ---
  fake.route('GET', '/notification-channel/v1/channels', () => ({
    status: 200,
    body: { items: fake.channels },
  }));
  fake.route('POST', '/notification-channel/v1/channels/', (req) => {
    const channel = {
      ...(JSON.parse(req.body) as { channelType: string }),
      channelId: `ch-${fake.channels.length + 1}`,
    };
    fake.channels.push(channel);
    return { status: 200, body: channel };
  });
  fake.route('GET', '/messaging/v2/subscriptions', (req) => ({
    status: 200,
    body: {
      items: fake.subscriptions.filter((s) => s.accountKey === req.query.get('accountKey')),
    },
  }));
  fake.route('POST', '/messaging/v2/subscriptions', (req) => {
    const sub = {
      ...(JSON.parse(req.body) as Omit<FakeGoTo['subscriptions'][number], 'id'>),
      id: `sub-${fake.subscriptions.length + 1}`,
    };
    fake.subscriptions.push(sub);
    return { status: 200, body: sub };
  });
  fake.route('DELETE', '/messaging/v2/subscriptions/', (req) => {
    const id = req.pathname.slice('/messaging/v2/subscriptions/'.length);
    const i = fake.subscriptions.findIndex((s) => s.id === id);
    if (i === -1) return { status: 404, body: { error: 'not_found' } };
    fake.subscriptions.splice(i, 1);
    return { status: 204 };
  });

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const body = Buffer.concat(chunks).toString('utf8');
    fake.requests.push({ method, path, headers, body });

    const send = (r: FakeResponse) => {
      const text =
        r.body === undefined ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
      res.writeHead(r.status, {
        ...(text ? { 'content-type': 'application/json' } : {}),
        ...(r.location ? { location: r.location } : {}),
      });
      res.end(text);
    };

    const override = takeOverride(method, path);
    if (override) {
      if (override.status === undefined) return; // hang: never answer
      return send({ status: override.status, body: override.body });
    }

    const u = new URL(path, 'http://fake');
    const match = routes
      .filter((r) => r.method === method && u.pathname.startsWith(r.prefix))
      .sort((a, b) => b.prefix.length - a.prefix.length)[0];
    if (!match) return send({ status: 404, body: { error: 'not_found' } });
    if (match.auth) {
      const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
      if (!bearer || !fake.tokens.valid.has(bearer)) {
        return send({ status: 401, body: { error: 'invalid_token' } });
      }
    }
    send(
      await match.handler({
        method,
        path,
        pathname: u.pathname,
        query: u.searchParams,
        headers,
        body,
      }),
    );
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      res.writeHead(500);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
