// createGoToSms: the public facade. Wires config, OAuth, HTTP, sending, opt-outs, the log,
// inbound processing and polling together over one store.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Router } from 'express';
import { join } from 'node:path';
import { ConfigResolver, configValue } from './config.js';
import {
  GoToApiError,
  GoToSmsError,
  NotConfiguredError,
  SendFailedError,
  TemporaryError,
} from './errors.js';
import { createGoToHttp, errorName, type GoToHttp } from './http.js';
import { CallWatcher } from './inbound/calls.js';
import { DEFAULT_REPLIES, type KeywordReplies } from './inbound/keywords.js';
import { Poller } from './inbound/poller.js';
import { InboundProcessor } from './inbound/processor.js';
import { MessageLog } from './log.js';
import { LoginGate, type AllowLogin } from './login-gate.js';
import { GoToAuth } from './oauth.js';
import { OptOuts } from './optouts.js';
import { resolveEncryptionKey, SecretBox } from './secrets.js';
import { Sender } from './send.js';
import { buildExpressRouter } from './server/express.js';
import { assertSetupAuth, createDeferredHandlers } from './server/handlers.js';
import { SETUP_HTML } from './server/setup-html.generated.js';
import { buildStatus, startupErrorText, type StatusPayload } from './server/status.js';
import { FileStore } from './store/file.js';
import type { GoToSmsStore } from './store/types.js';
import type {
  FetchLike,
  InboundCall,
  InboundMessage,
  Logger,
  SendOptions,
  SendResult,
} from './types.js';

const DEFAULT_AUTH_BASE = 'https://authentication.logmeininc.com';
const DEFAULT_API_BASE = 'https://api.goto.com';
const LOCK_KEY = 'process-lock';
const LOCK_TTL_MS = 90_000;
const LOCK_REFRESH_MS = 30_000;
const MAX_BODY = 1600;
const ONE_PROCESS =
  'Another process is using this goto-sms store; run one process per store (see README)';

export type IncomingMode = 'webhook' | 'polling' | 'off';

/**
 * What `authorize` receives: the host framework's request (Express passes its own, with
 * `req.cookies`, `req.user` and so on), typed loosely so hosts can read those without a cast.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- framework fields are the host's business
export type AuthorizeRequest = IncomingMessage & Record<string, any>;
export type Authorize = (req: AuthorizeRequest) => boolean | Promise<boolean>;

export interface GoToSmsOptions {
  publicUrl?: string;
  /** Where the host mounts router(); default '/goto-sms'. */
  mountPath?: string;
  dataDir?: string;
  store?: GoToSmsStore;
  tenant?: string;
  authorize?: Authorize;
  /**
   * Which GoTo accounts this app may use: asked before a new login or GOTO_REFRESH_TOKEN seed
   * is stored, and about the stored login at startup (removed when refused). Only `true`
   * allows; a throw refuses too, so catch your own transient errors. Decide by `userId`: the
   * addresses can be missing, and usually are at startup. To match one, check `emails`:
   * `email` alone can be null while `emails` isn't empty.
   */
  allowLogin?: AllowLogin;
  allowUnauthenticatedSetup?: boolean;
  /** Where the setup page's "← Back to …" link goes: an http(s) URL or a relative path. */
  backUrl?: string;
  /** The link's name, as in "Back to Spring Ideas"; default 'the app'. Ignored without backUrl. */
  backLabel?: string;
  /** Where an unauthorized page load is redirected (302) instead of a 403; same rules as backUrl. */
  loginUrl?: string;
  clientId?: string;
  clientSecret?: string;
  accountKey?: string;
  fromNumber?: string;
  refreshToken?: string;
  encryptionKey?: string;
  logOnly?: boolean;
  replies?: Partial<KeywordReplies>;
  yesIsOptIn?: boolean;
  pollIntervalMs?: number;
  /**
   * Calls to the sending number as on('call') events, by polling GoTo's call reports. Needs
   * the scope cr.v1.read on the OAuth client. Off by default.
   */
  watchCalls?: boolean;
  /**
   * Milliseconds between looks at the call reports; default 120 000. A value that is not a
   * finite number, or is under 1000, becomes the default; above 2 147 483 647 becomes that.
   */
  callPollIntervalMs?: number;
  sendTimeoutMs?: number;
  inboundPerHour?: number;
  logRetentionDays?: number;
  logger?: Logger | false;
  fetch?: FetchLike;
  authBaseUrl?: string;
  apiBaseUrl?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/** Options with defaults applied, for handlers (Task 12). */
export interface ResolvedOptions {
  /** No trailing slash; undefined when neither the option nor GOTO_SMS_PUBLIC_URL is set. */
  publicUrl?: string;
  /** Leading slash, no trailing slash; '' for the root mount (so URLs never get '//'). */
  mountPath: string;
  /** publicUrl + mountPath + '/callback', or undefined without a publicUrl. */
  redirectUri?: string;
  dataDir?: string;
  authorize?: Authorize;
  allowLogin?: AllowLogin;
  allowUnauthenticatedSetup: boolean;
  /** The setup page's back link, when backUrl is set. */
  back?: { url: string; label: string };
  loginUrl?: string;
  logOnly: boolean;
  replies: KeywordReplies;
  yesIsOptIn: boolean;
  pollIntervalMs: number;
  watchCalls: boolean;
  callPollIntervalMs: number;
  sendTimeoutMs: number;
  inboundPerHour: number;
  logRetentionDays: number;
  fetch: FetchLike;
  authBaseUrl: string;
  apiBaseUrl: string;
  env: NodeJS.ProcessEnv;
  now: () => number;
}

/** Every module instance, for the setup handlers. Internal. */
export interface Core {
  store: GoToSmsStore;
  tenant: string;
  box: SecretBox;
  keySource: 'option' | 'env' | 'keyfile';
  config: ConfigResolver;
  auth: GoToAuth;
  http: GoToHttp;
  sender: Sender;
  optOuts: OptOuts;
  log: MessageLog;
  processor: InboundProcessor;
  poller: Poller;
  /** Set with `watchCalls: true`: polls call reports and emits on('call'). */
  calls?: CallWatcher;
  logger: Logger;
  options: ResolvedOptions;
  /** Stored `inbound:mode`; 'off' when unset or unrecognized. */
  incomingMode(): Promise<IncomingMode>;
  /** publicUrl + mountPath + '/inbound/' + secret, or undefined without a publicUrl. */
  webhookUrl(secret: string): string | undefined;
  /** Background work started by handlers (post-204 inbound processing); close() awaits it. */
  inflight: Set<Promise<void>>;
  /**
   * Hands a call to the on('call') handlers, one at a time, and resolves when they have all
   * returned (what the call watcher awaits before it saves the call as seen).
   */
  emitCall(call: InboundCall): Promise<void>;
}

type Handler = (m: InboundMessage) => void;
type CallHandler = (call: InboundCall) => void | Promise<void>;

export interface GoToSms {
  send(to: string, text: string, o?: SendOptions): Promise<SendResult>;
  sendOrThrow(to: string, text: string, o?: SendOptions): Promise<SendResult>;
  /**
   * 'message': an inbound text. 'call': an inbound call to the sending number (needs
   * `watchCalls: true`). Call handlers are awaited one at a time, in registration order, and
   * the call is saved as seen only after they return: do slow work in the background.
   */
  on(ev: 'message', fn: Handler): this;
  on(ev: 'call', fn: CallHandler): this;
  off(ev: 'message', fn: Handler): this;
  off(ev: 'call', fn: CallHandler): this;
  optOuts: Pick<OptOuts, 'has' | 'add' | 'remove' | 'list'>;
  /**
   * The setup page's status: the GET /api/status payload without `incoming.webhookUrl`, which
   * holds the webhook secret and is shown only behind `authorize`. Never throws for missing
   * configuration: if startup failed for lack of an encryption key it reports not set up.
   */
  status(): Promise<StatusPayload>;
  /**
   * Checks the GoTo login now by getting a new access token (exchanging a GOTO_REFRESH_TOKEN
   * seed, or refreshing), then returns `status().connected`. Never throws for login or
   * configuration problems: it returns false and `status()` says why. For migrating a seed at
   * startup or a deeper health check; each call makes one GoTo token request.
   */
  verifyConnection(): Promise<boolean>;
  /**
   * The setup page, its JSON API, the OAuth callback and the webhook, for
   * `app.use(mountPath, sms.router())`. Throws without `authorize` (see contract/http.md).
   * Usable before `ready`; if startup fails the page still loads and shows why.
   */
  router(): Router;
  /** Only `POST /inbound/:secret`, for hosts that serve the setup page elsewhere or not at all. */
  webhookRouter(): Router;
  /**
   * Resolves after key resolution, the process lock, the stored-login check (with `allowLogin`,
   * it waits for the hook), replayPending and poller (and call watcher) start.
   */
  ready: Promise<void>;
  close(): Promise<void>;
  /** Internal, for the package's own handlers; may change in any release. Throws until `ready`. */
  readonly core: Core;
}

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * console with a `[goto-sms]` prefix (modules' own "goto-sms: " prefix is dropped). Debug
 * lines are dropped (console.debug always prints in Node); pass your own logger to see them.
 */
function consoleLogger(): Logger {
  const line =
    (write: (...a: unknown[]) => void) =>
    (m: string, x?: object): void => {
      write('[goto-sms]', m.replace(/^goto-sms: /, ''), ...(x ? [x] : []));
    };
  return {
    debug() {},
    info: line(console.info),
    warn: line(console.warn),
    error: line(console.error),
  };
}

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

/**
 * Drops trailing slashes with a loop: `/\/+$/` backtracks quadratically on long runs of `/`
 * followed by another character (CodeQL js/polynomial-redos).
 */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return s.slice(0, end);
}

/** '/goto-sms/' → '/goto-sms', 'sms' → '/sms'; '/' and '' → '' (the root mount). */
function normalizeMount(p: string): string {
  const trimmed = trimTrailingSlashes(p);
  if (trimmed === '') return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

/**
 * A link option the page renders as an href (backUrl) or the server redirects to (loginUrl):
 * only an absolute http(s) URL or a same-origin relative path. Rejects `javascript:`, `data:`
 * and the like, protocol-relative `//host` (or `/\host`) and scheme-relative `http:host`,
 * which leave the site, and the literal `back` (Express 4 redirects it to the Referer).
 */
function linkOption(name: string, raw: string | undefined): string | undefined {
  const v = configValue(raw);
  if (v === undefined) return undefined;
  const base = 'http://relative.invalid';
  let url: URL | undefined;
  try {
    url = new URL(v, base);
  } catch {
    url = undefined;
  }
  // Whitespace or control characters can hide a scheme from a human reader; never needed.
  // eslint-disable-next-line no-control-regex
  const plain = !/[\s\x00-\x1f\x7f]/.test(v);
  // A relative value has no scheme: `http:evil.com` is relative to an http: parser base but
  // absolute (http://evil.com/) on an https page.
  const relative = url?.origin === base && !/^[a-z][a-z\d+.-]*:/i.test(v);
  const absolute =
    /^https?:\/\//i.test(v) && (url?.protocol === 'http:' || url?.protocol === 'https:');
  // Express 4's res.redirect('back') means "to the Referer", an open redirect for loginUrl.
  const magic = v.toLowerCase() === 'back';
  if (!plain || magic || !url || !(relative || absolute)) {
    throw new Error(`goto-sms: ${name} must be an http(s) URL or a relative path`);
  }
  return v;
}

const DEFAULT_CALL_POLL_MS = 120_000;
const MIN_CALL_POLL_MS = 1000;
/** The longest delay a Node timer takes; anything above it fires after 1 ms instead. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * A call-poll interval that is safe to hand to setInterval, which turns NaN, 0, a negative
 * number or anything above 2^31-1 into 1 ms (hundreds of GoTo requests a second). Not a
 * finite number, or under a second: the default. Too long: the longest a timer takes.
 */
function callPollInterval(ms: number | undefined): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN_CALL_POLL_MS) {
    return DEFAULT_CALL_POLL_MS;
  }
  return Math.min(ms, MAX_TIMER_MS);
}

export function createGoToSms(o: GoToSmsOptions = {}): GoToSms {
  // Anything else (null, false) would silently turn the check off.
  if (o.allowLogin !== undefined && typeof o.allowLogin !== 'function') {
    throw new TypeError('goto-sms: allowLogin must be a function');
  }
  const env = o.env ?? process.env;
  const now = o.now ?? Date.now;
  const logger = o.logger === false ? silentLogger : (o.logger ?? consoleLogger());
  const tenant = o.tenant ?? 'default';
  const publicUrlRaw = configValue(o.publicUrl) ?? configValue(env.GOTO_SMS_PUBLIC_URL);
  const publicUrl = publicUrlRaw ? trimTrailingSlashes(publicUrlRaw) : undefined;
  const mountPath = o.mountPath === undefined ? '/goto-sms' : normalizeMount(o.mountPath);
  const backUrl = linkOption('backUrl', o.backUrl);
  const loginUrl = linkOption('loginUrl', o.loginUrl);
  // A custom store and no dataDir means there is nowhere for a keyfile: the key must then
  // come from the option or env (resolveEncryptionKey throws NotConfiguredError).
  const dataDir = o.dataDir ?? (o.store ? undefined : './data');
  const options: ResolvedOptions = {
    ...(publicUrl ? { publicUrl, redirectUri: `${publicUrl}${mountPath}/callback` } : {}),
    mountPath,
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(o.authorize ? { authorize: o.authorize } : {}),
    ...(o.allowLogin ? { allowLogin: o.allowLogin } : {}),
    allowUnauthenticatedSetup: o.allowUnauthenticatedSetup ?? false,
    ...(backUrl ? { back: { url: backUrl, label: configValue(o.backLabel) ?? 'the app' } } : {}),
    ...(loginUrl ? { loginUrl } : {}),
    logOnly: o.logOnly ?? false,
    replies: { ...DEFAULT_REPLIES, ...o.replies },
    yesIsOptIn: o.yesIsOptIn ?? true,
    pollIntervalMs: o.pollIntervalMs ?? 30_000,
    watchCalls: o.watchCalls ?? false,
    callPollIntervalMs: callPollInterval(o.callPollIntervalMs),
    sendTimeoutMs: o.sendTimeoutMs ?? 10_000,
    inboundPerHour: o.inboundPerHour ?? 10,
    logRetentionDays: o.logRetentionDays ?? 90,
    fetch: o.fetch ?? ((url, init) => fetch(url, init)),
    authBaseUrl: o.authBaseUrl ?? DEFAULT_AUTH_BASE,
    apiBaseUrl: o.apiBaseUrl ?? DEFAULT_API_BASE,
    env,
    now,
  };

  const listeners = new Set<Handler>();
  /**
   * The processor's emit is synchronous. Each handler runs in its own try/catch, and a
   * promise-returning handler's rejection is caught here, so a host's async handler can
   * never cause an unhandled rejection. Only the error's name is logged: its message could
   * quote the text.
   */
  const emit = (m: InboundMessage): void => {
    // A snapshot, so a handler that calls on() doesn't get this same message.
    for (const fn of Array.from(listeners)) {
      try {
        const r: unknown = fn(m);
        if (isThenable(r)) {
          r.then(undefined, (err: unknown) => {
            logger.warn('goto-sms: inbound handler failed', { error: errorName(err) });
          });
        }
      } catch (err) {
        logger.warn('goto-sms: inbound handler threw', { error: errorName(err) });
      }
    }
  };

  const callListeners = new Set<CallHandler>();
  let callWarned = false;
  /**
   * Unlike `emit`, call handlers are awaited, one at a time in registration order: the
   * watcher saves a call as seen only after this resolves, which is all that makes delivery
   * at least once (texts have durable pending rows instead). A handler that throws or rejects
   * is logged by the error's name only (its message could quote the caller) and the rest run.
   */
  const emitCall = async (call: InboundCall): Promise<void> => {
    // A snapshot, so a handler that calls on() doesn't get this same call.
    for (const fn of Array.from(callListeners)) {
      try {
        await fn(call);
      } catch (err) {
        logger.warn('goto-sms: call handler threw', { error: errorName(err) });
      }
    }
  };
  const checkEvent = (ev: string): void => {
    if (ev !== 'message' && ev !== 'call') {
      throw new Error(`goto-sms: unknown event '${ev}'; the events are 'message' and 'call'`);
    }
  };

  const lockOwner = randomUUID();
  /** What close() stops and releases: set before the lock is claimed, so also after a failed start. */
  let started: Core | undefined;
  /** What `sms.core` exposes: set only once the stored login has been checked. */
  let core: Core | undefined;
  let closed = false;
  let lockTimer: ReturnType<typeof setInterval> | undefined;
  let lockWarned = false;
  /** The maintenance run in flight (lock refresh + pending retry); close() waits for it. */
  let maintaining: Promise<void> | undefined;

  const claimLock = async (c: Core): Promise<void> => {
    const won = await c.store.claim(tenant, LOCK_KEY, LOCK_TTL_MS, lockOwner);
    if (won) lockWarned = false;
    else if (!lockWarned) {
      lockWarned = true;
      logger.warn(ONE_PROCESS);
    }
  };

  /**
   * Every 30 s: refresh the process lock, and retry inbound rows a failed process() left
   * pending (e.g. an opt-out write that failed). While polling, each tick already replays
   * pending rows, so this skips the replay then to keep one replay running at a time.
   */
  const maintain = (c: Core): Promise<void> => {
    maintaining ??= (async () => {
      try {
        await claimLock(c);
        if (!c.poller.running) await c.processor.replayPending();
      } catch (err) {
        logger.warn('goto-sms: background maintenance failed', { error: errorName(err) });
      }
    })().finally(() => {
      maintaining = undefined;
    });
    return maintaining;
  };

  const start = async (): Promise<Core> => {
    const { key, source } = await resolveEncryptionKey({
      ...(o.encryptionKey ? { optionKey: o.encryptionKey } : {}),
      env,
      ...(dataDir !== undefined ? { dataDir } : {}),
      logger,
    });
    const box = new SecretBox(key);
    const store =
      o.store ?? new FileStore({ path: join(dataDir ?? './data', 'goto-sms.json'), now, logger });
    const config = new ConfigResolver({
      store,
      tenant,
      box,
      options: {
        ...(o.clientId !== undefined ? { clientId: o.clientId } : {}),
        ...(o.clientSecret !== undefined ? { clientSecret: o.clientSecret } : {}),
        ...(o.accountKey !== undefined ? { accountKey: o.accountKey } : {}),
        ...(o.fromNumber !== undefined ? { fromNumber: o.fromNumber } : {}),
        ...(o.refreshToken !== undefined ? { refreshToken: o.refreshToken } : {}),
      },
      env,
    });
    const auth = new GoToAuth({
      store,
      tenant,
      box,
      config,
      fetch: options.fetch,
      authBaseUrl: options.authBaseUrl,
      // Without a publicUrl there is no valid redirect; the setup handlers report that.
      redirectUri: options.redirectUri ?? '',
      now,
      logger,
      ...(options.allowLogin
        ? {
            gate: new LoginGate({
              allow: options.allowLogin,
              fetch: options.fetch,
              apiBaseUrl: options.apiBaseUrl,
              logger,
            }),
          }
        : {}),
    });
    const http = createGoToHttp({
      apiBaseUrl: options.apiBaseUrl,
      fetch: options.fetch,
      getToken: () => auth.getAccessToken(),
      forceRefresh: () => auth.forceRefresh(),
    });
    const optOuts = new OptOuts(store, tenant, now);
    const log = new MessageLog(store, tenant, now, { retentionDays: options.logRetentionDays });
    const sender = new Sender({
      http,
      auth,
      config,
      optOuts,
      log,
      store,
      tenant,
      now,
      timeoutMs: options.sendTimeoutMs,
      maxBody: MAX_BODY,
      logOnly: options.logOnly,
      env,
      logger,
    });
    const processor = new InboundProcessor({
      store,
      tenant,
      sender,
      optOuts,
      log,
      emit,
      replies: options.replies,
      yesIsOptIn: options.yesIsOptIn,
      perHour: options.inboundPerHour,
      now,
      logger,
      seenRetentionDays: options.logRetentionDays,
    });
    const poller = new Poller({
      http,
      config,
      processor,
      store,
      tenant,
      intervalMs: options.pollIntervalMs,
      now,
      logger,
    });
    const c: Core = {
      store,
      tenant,
      box,
      keySource: source,
      config,
      auth,
      http,
      sender,
      optOuts,
      log,
      processor,
      poller,
      logger,
      options,
      inflight: new Set(),
      emitCall,
      ...(options.watchCalls
        ? {
            calls: new CallWatcher({
              http,
              config,
              store,
              tenant,
              emit: emitCall,
              intervalMs: options.callPollIntervalMs,
              hasListeners: () => callListeners.size > 0,
              now,
              logger,
            }),
          }
        : {}),
      async incomingMode() {
        const mode = await store.get(tenant, 'inbound:mode');
        return mode === 'webhook' || mode === 'polling' ? mode : 'off';
      },
      webhookUrl: (secret) =>
        publicUrl ? `${publicUrl}${mountPath}/inbound/${secret}` : undefined,
    };
    started = c;

    await claimLock(c);
    // Before anything uses the stored login.
    await auth.checkStoredLogin();
    core = c;
    // Finish anything persisted but not processed (a crash mid-STOP) before taking new texts.
    await c.processor.replayPending();
    if (closed) return c;
    lockTimer = setInterval(() => void maintain(c), LOCK_REFRESH_MS);
    lockTimer.unref();
    if ((await c.incomingMode()) === 'polling') c.poller.start();
    // Calls are polled whatever the mode for texts: there is no webhook path for them here.
    c.calls?.start();
    return c;
  };

  const coreReady = start();
  const ready = coreReady.then(
    () => undefined,
    (err: unknown) => {
      // Package errors carry fixed, secret-free messages; anything else only by name.
      logger.error('goto-sms: startup failed', {
        error: err instanceof GoToSmsError ? err.message : errorName(err),
      });
      throw err;
    },
  );
  // A host that never awaits `ready` must not get an unhandled rejection; callers who do
  // await it still see the error.
  ready.catch(() => {});

  /** The core, or a not_connected result when startup failed for lack of configuration. */
  const coreOr = async (): Promise<Core | SendResult> => {
    try {
      return await coreReady;
    } catch (err) {
      if (err instanceof NotConfiguredError)
        return { status: 'not_connected', reason: err.message };
      throw err;
    }
  };
  const isResult = (v: Core | SendResult): v is SendResult => 'status' in v;

  // One handler set shared by router() and webhookRouter(); it waits for startup per request.
  let handle: ReturnType<typeof createDeferredHandlers> | undefined;
  const routerSource = () => {
    handle ??= createDeferredHandlers({ options, logger, core: coreReady }, SETUP_HTML);
    return { options, logger, handle };
  };

  const sms: GoToSms = {
    async send(to, text, opts = {}) {
      const c = await coreOr();
      if (isResult(c)) return c;
      // Only dedupeKey is forwarded: the sender's bypassOptOut is internal.
      return c.sender.send(to, text, { dedupeKey: opts.dedupeKey });
    },
    async sendOrThrow(to, text, opts = {}) {
      const c = await coreOr();
      if (isResult(c)) throw new SendFailedError(c);
      return c.sender.sendOrThrow(to, text, { dedupeKey: opts.dedupeKey });
    },
    on(ev: 'message' | 'call', fn: Handler | CallHandler) {
      checkEvent(ev);
      if (ev === 'call') {
        if (!options.watchCalls && !callWarned) {
          callWarned = true;
          logger.warn(
            "goto-sms: an on('call') handler was registered, but calls are not being watched; " +
              'pass watchCalls: true to createGoToSms',
          );
        }
        callListeners.add(fn as CallHandler);
      } else listeners.add(fn as Handler);
      return this;
    },
    off(ev: 'message' | 'call', fn: Handler | CallHandler) {
      checkEvent(ev);
      if (ev === 'call') callListeners.delete(fn as CallHandler);
      else listeners.delete(fn as Handler);
      return this;
    },
    optOuts: {
      has: async (n) => (await coreReady).optOuts.has(n),
      add: async (n, s) => (await coreReady).optOuts.add(n, s),
      remove: async (n) => (await coreReady).optOuts.remove(n),
      list: async () => (await coreReady).optOuts.list(),
    },
    async status() {
      let c: Core;
      try {
        c = await coreReady;
      } catch (err) {
        if (!(err instanceof NotConfiguredError)) throw err;
        return buildStatus(options, undefined, startupErrorText(err));
      }
      return buildStatus(options, c);
    },
    async verifyConnection() {
      let c: Core;
      try {
        c = await coreReady;
      } catch (err) {
        if (err instanceof NotConfiguredError) return false;
        throw err;
      }
      try {
        await c.auth.verify();
      } catch (err) {
        // Login, configuration and GoTo errors all land in status(); anything else is a bug.
        if (!(err instanceof GoToSmsError)) throw err;
        c.logger.debug('goto-sms: verifyConnection failed', { error: err.code });
        // GoTo unreachable or erroring: the stored login may be fine, but it wasn't verified,
        // so a health check must not report it as working.
        if (err instanceof TemporaryError || err instanceof GoToApiError) return false;
      }
      return (await buildStatus(options, c)).connected;
    },
    router() {
      assertSetupAuth(options);
      return buildExpressRouter(routerSource());
    },
    webhookRouter() {
      return buildExpressRouter(routerSource(), { inboundOnly: true });
    },
    ready,
    async close() {
      closed = true;
      await ready.catch(() => {});
      if (lockTimer) clearInterval(lockTimer);
      lockTimer = undefined;
      const c = started;
      if (!c) return;
      c.poller.stop();
      c.calls?.stop();
      // Wait for in-flight work so nothing writes to the store after close() resolves. A look
      // at the call reports that is inside a call handler is waited for too.
      await c.poller.idle();
      await c.calls?.idle();
      await Promise.allSettled([...c.inflight]);
      await maintaining;
      // Release the lock only if it's still ours.
      const lock = await c.store.get(tenant, LOCK_KEY);
      if (
        typeof lock === 'object' &&
        lock !== null &&
        !Array.isArray(lock) &&
        lock.owner === lockOwner
      ) {
        await c.store.delete(tenant, LOCK_KEY);
      }
    },
    get core(): Core {
      if (!core) {
        throw new GoToSmsError('goto-sms is not ready yet; await sms.ready first', 'not_ready');
      }
      return core;
    },
  };
  return sms;
}
