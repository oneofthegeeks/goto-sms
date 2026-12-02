// allowLogin: a host can refuse a GoTo login before its tokens are stored.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { createGoToSms, type GoToSmsOptions } from '../src/client.js';
import {
  GoToSmsError,
  LoginExpiredError,
  LoginRefusedError,
  TemporaryError,
} from '../src/errors.js';
import { LoginGate, tokenUserId, type AllowLogin, type GoToLogin } from '../src/login-gate.js';
import { createHandlers } from '../src/server/handlers.js';
import { MemoryStore } from '../src/store/memory.js';
import type { GoToSmsStore, Json } from '../src/store/types.js';
import { startFakeGoTo, type FakeGoTo } from './helpers/fake-goto.js';
import { connectedSms, FROM, PEER, recorder, silent } from './helpers/sms.js';

const T = 'default'; // createGoToSms's default tenant
const USER = 'user-1';
const BLOCKED = 'blocked-1';
const EMAIL = 'someone@example.com';
const WIPED = 'goto-sms: removed the stored GoTo login: the hook refused this account';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fakeGoTo(sub = USER): Promise<FakeGoTo> {
  const fake = await startFakeGoTo();
  cleanups.push(() => fake.close());
  fake.tokens.sub = sub;
  fake.me = { userName: 'Someone@Example.com', emails: [{ value: 'b@example.org' }] };
  return fake;
}

/** A started, not yet connected instance; client credentials come from options. */
async function start(fake: FakeGoTo, o: Partial<GoToSmsOptions> = {}) {
  const sms = await connectedSms(fake, {
    connect: false,
    clientId: 'cid',
    clientSecret: 'csecret',
    ...o,
  });
  cleanups.push(() => sms.close());
  return sms;
}

type Sms = Awaited<ReturnType<typeof start>>;

const stateFor = async (sms: Sms) =>
  new URL(await sms.core.auth.startConnect()).searchParams.get('state')!;
const connect = async (sms: Sms) => sms.core.auth.finishConnect('code-ok', await stateFor(sms));

const notBlocked: AllowLogin = ({ userId }) => userId !== BLOCKED;
const isCode = (code: string) => (err: unknown) => err instanceof GoToSmsError && err.code === code;
const identityCalls = (fake: FakeGoTo) =>
  fake.requests.filter((r) => r.path.startsWith('/identity/v1/Users/me')).length;
const tokenCalls = (fake: FakeGoTo) =>
  fake.requests.filter((r) => r.path === '/oauth/token').length;
const accessOf = async (sms: Sms, store: GoToSmsStore) =>
  sms.core.box.open(((await store.get(T, 'tokens')) as { access: string }).access);
const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** A store that already holds a login for the account `fake.tokens.sub` names. */
async function storeWithLogin(fake: FakeGoTo, now?: () => number): Promise<MemoryStore> {
  const store = new MemoryStore(now);
  const sms = await start(fake, { store, ...(now ? { now } : {}) });
  await connect(sms);
  await sms.close();
  return store;
}

/** Waits for `ok`, failing after 5 s. */
async function until(what: string, ok: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ok()) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** createGoToSms without awaiting `ready`, for tests of startup itself. */
function starting(fake: FakeGoTo, o: GoToSmsOptions) {
  const sms = createGoToSms({
    encryptionKey: 'test-key',
    publicUrl: 'https://app.example',
    env: {},
    logger: silent,
    authBaseUrl: fake.url,
    apiBaseUrl: fake.url,
    clientId: 'cid',
    clientSecret: 'csecret',
    ...o,
  });
  cleanups.push(() => sms.close());
  return sms;
}

const jwtOf = (payload: string) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(payload).toString('base64url')}.sig`;

test('C32 a refused login stores nothing and leaves the existing login alone', async () => {
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake);
  const before = await store.get(T, 'tokens');
  await store.set(T, 'login_expired', true);
  fake.tokens.sub = BLOCKED;
  const gated = await start(fake, { store, allowLogin: notBlocked });
  await assert.rejects(connect(gated), (err: unknown) => {
    assert.ok(err instanceof LoginRefusedError);
    assert.equal(err.code, 'login_refused');
    return true;
  });
  assert.deepEqual(await store.get(T, 'tokens'), before);
  assert.equal(await store.get(T, 'login_expired'), true, 'the expired flag is untouched');

  const empty = new MemoryStore();
  const fresh = await start(fake, { store: empty, allowLogin: notBlocked });
  await assert.rejects(connect(fresh), isCode('login_refused'));
  assert.equal(await empty.get(T, 'tokens'), undefined);

  // The same instance accepts an allowed account.
  fake.tokens.sub = USER;
  await connect(fresh);
  assert.equal((await fresh.status()).connected, true);
});

test('C32 the callback redirects with login_refused', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const sms = await start(fake, { allowLogin: () => false, authorize: () => true });
  const handle = createHandlers(sms.core, '<!doctype html>');
  const r = await handle({
    method: 'GET',
    path: '/callback',
    query: { code: 'code-ok', state: await stateFor(sms) },
    headers: { host: 'app.example' },
    body: undefined,
    raw: {} as IncomingMessage,
  });
  assert.equal(r.status, 302);
  assert.equal(r.redirect, './?error=login_refused');
  assert.ok(!r.redirect!.includes(BLOCKED) && !r.redirect!.includes(EMAIL));
});

test('C33 a refused seed stores nothing and is not retried', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const store = new MemoryStore();
  const sms = await start(fake, { store, refreshToken: 'refresh-1', allowLogin: notBlocked });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(sms.core.auth.getAccessToken(), (err: unknown) => {
      assert.ok(err instanceof LoginExpiredError);
      assert.equal(err.message, "The GOTO_REFRESH_TOKEN account isn't allowed for this app");
      return true;
    });
  }
  assert.equal(tokenCalls(fake), 1);
  assert.equal(await store.get(T, 'tokens'), undefined);
  assert.equal(await store.get(T, 'login_expired'), undefined);
});

test('C33 a refused seed keeps the existing login', async () => {
  const fake = await fakeGoTo(USER);
  const store = new MemoryStore();
  const first = await start(fake, { store, refreshToken: 'refresh-1' });
  const working = await first.core.auth.getAccessToken();
  await first.close();

  fake.tokens.refresh = 'refresh-2';
  fake.tokens.sub = BLOCKED;
  const { logger, lines } = recorder();
  const sms = await start(fake, {
    store,
    refreshToken: 'refresh-2',
    allowLogin: notBlocked,
    logger,
  });
  const before = (await store.get(T, 'tokens')) as Record<string, unknown>;
  const calls = tokenCalls(fake);
  assert.equal(await sms.core.auth.getAccessToken(), working);
  assert.equal(await sms.core.auth.getAccessToken(), working);
  assert.equal(tokenCalls(fake), calls + 1, 'the refused seed is exchanged once');
  assert.deepEqual(await store.get(T, 'tokens'), { ...before, seedHash: sha256hex('refresh-2') });
  assert.deepEqual(
    lines.filter((l) => l.level === 'warn').map((l) => l.m),
    ["GOTO_REFRESH_TOKEN changed but its account isn't allowed; keeping the existing login"],
  );
});

test('C34 a stored login the hook refuses is removed at start', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const store = await storeWithLogin(fake);
  await store.set(T, 'login_expired', true);
  const { logger, lines } = recorder();
  let seen: GoToLogin | undefined;
  // No client credentials: the check must not need them.
  const sms = await connectedSms(fake, {
    connect: false,
    store,
    logger,
    allowLogin: (login) => {
      seen = login;
      return false;
    },
  });
  cleanups.push(() => sms.close());
  assert.deepEqual(seen, { userId: BLOCKED, email: EMAIL, emails: [EMAIL, 'b@example.org'] });
  assert.equal(await store.get(T, 'tokens'), undefined);
  assert.deepEqual(await store.list(T, 'tokens'), []);
  assert.equal(await store.get(T, 'login_expired'), undefined);
  assert.deepEqual(
    lines.filter((l) => l.level === 'warn'),
    [{ level: 'warn', m: WIPED }],
  );
});

test('C34 a stored login the hook allows is kept', async () => {
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake);
  const before = await store.get(T, 'tokens');
  const sms = await start(fake, { store, allowLogin: notBlocked });
  assert.deepEqual(await store.get(T, 'tokens'), before);
  assert.equal((await sms.status()).connected, true);
});

test('C34 an expired stored login is judged by user id without a request', async () => {
  const clock = { t: 1_000_000_000 };
  const now = () => clock.t;
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake, now);
  clock.t += 3600_000;
  const seen: GoToLogin[] = [];
  await start(fake, {
    store,
    now,
    allowLogin: (login) => {
      seen.push(login);
      return true;
    },
  });
  assert.deepEqual(seen, [{ userId: 'user-1', email: null, emails: [] }]);
  assert.equal(identityCalls(fake), 0);
  assert.notEqual(await store.get(T, 'tokens'), undefined);
});

test('C34 an unreadable stored login is kept and the hook is not called', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const store = await storeWithLogin(fake);
  const before = await store.get(T, 'tokens');
  let called = 0;
  await start(fake, {
    store,
    encryptionKey: 'another-key',
    allowLogin: () => {
      called++;
      return false;
    },
  });
  assert.equal(called, 0);
  assert.deepEqual(await store.get(T, 'tokens'), before);
});

test('a login written while the stored one is judged is judged on its own', async () => {
  const fake = await fakeGoTo(USER);
  const good = await (await storeWithLogin(fake)).get(T, 'tokens');
  fake.tokens.sub = BLOCKED;
  const store = await storeWithLogin(fake);
  const { logger, lines } = recorder();
  const seen: Array<string | null> = [];
  await start(fake, {
    store,
    logger,
    allowLogin: async ({ userId }) => {
      seen.push(userId);
      // Another process replaces the refused login before this one can remove it.
      if (userId === BLOCKED) await store.set(T, 'tokens', good!);
      return userId !== BLOCKED;
    },
  });
  assert.deepEqual(seen, [BLOCKED, USER]);
  assert.deepEqual(await store.get(T, 'tokens'), good);
  assert.ok(!lines.some((l) => l.m === WIPED));
});

test('C35 a throwing, rejecting or non-boolean hook refuses', async () => {
  const fake = await fakeGoTo();
  const gate = (allow: unknown) =>
    new LoginGate({
      allow: allow as AllowLogin,
      fetch: (url, init) => fetch(url, init),
      apiBaseUrl: fake.url,
      logger: silent,
    });
  const cases: Array<[string, () => unknown]> = [
    [
      'throws',
      () => {
        throw new Error('no');
      },
    ],
    ['rejects', () => Promise.reject(new Error('no'))],
    ['1', () => 1],
    ["'yes'", () => 'yes'],
    ['undefined', () => undefined],
    ['resolves 1', () => Promise.resolve(1)],
    ['false', () => false],
  ];
  for (const [name, allow] of cases) {
    assert.equal(await gate(allow).allows(jwtOf('{"sub":"user-1"}')), false, name);
  }
  assert.equal(await gate(() => true).allows('opaque'), true);
  assert.equal(await gate(() => Promise.resolve(true)).allows('opaque'), true);
});

test('C36 no hook makes no identity request', async () => {
  const fake = await fakeGoTo();
  const store = await storeWithLogin(fake); // connect
  const again = await start(fake, { store }); // start with a stored login
  await again.core.auth.getAccessToken();
  const seeded = await start(fake, { refreshToken: 'refresh-1' }); // seed
  await seeded.core.auth.getAccessToken();
  assert.equal(identityCalls(fake), 0);
});

test('C37 user id and email never reach info logs or status', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const store = await storeWithLogin(fake);
  const { logger, lines } = recorder();
  const allowLogin: AllowLogin = ({ email }) => {
    throw new Error(String(email));
  };
  const wiped = await start(fake, { store, logger, allowLogin });
  assert.equal(await store.get(T, 'tokens'), undefined);
  await assert.rejects(connect(wiped), isCode('login_refused'));
  const seeded = await start(fake, { refreshToken: 'refresh-1', logger, allowLogin });
  await assert.rejects(seeded.core.auth.getAccessToken(), isCode('login_expired'));

  assert.ok(lines.some((l) => l.m === WIPED));
  assert.ok(
    lines.some((l) => l.level === 'debug' && JSON.stringify(l.x ?? {}).includes('"Error"')),
    'the hook error is logged by name',
  );
  for (const l of lines) {
    const text = JSON.stringify(l).toLowerCase();
    assert.ok(!text.includes(EMAIL), text);
    if (l.level !== 'debug') assert.ok(!text.includes(BLOCKED), text);
  }
  for (const sms of [wiped, seeded]) {
    const text = JSON.stringify(await sms.status()).toLowerCase();
    assert.ok(!text.includes(EMAIL) && !text.includes(BLOCKED), text);
  }
});

test('the hook is not called on refresh', async () => {
  const clock = { t: 1_000_000_000 };
  const fake = await fakeGoTo();
  let called = 0;
  const sms = await start(fake, {
    now: () => clock.t,
    allowLogin: () => {
      called++;
      return true;
    },
  });
  await connect(sms);
  assert.equal(called, 1);
  const first = await sms.core.auth.getAccessToken();
  clock.t += 3600_000;
  assert.notEqual(await sms.core.auth.getAccessToken(), first);
  await sms.core.auth.forceRefresh();
  assert.equal(called, 1);
});

test('the hook gets lower-cased deduped emails', async () => {
  const fake = await fakeGoTo();
  fake.me = {
    userName: 'Someone@Example.com',
    emails: [{ value: 'someone@example.com' }, { value: 'b@example.org' }, {}, null],
  };
  const store = new MemoryStore();
  let seen: GoToLogin | undefined;
  const sms = await start(fake, {
    store,
    allowLogin: (login) => {
      seen = login;
      return true;
    },
  });
  await connect(sms);
  assert.deepEqual(seen, {
    userId: USER,
    email: 'someone@example.com',
    emails: ['someone@example.com', 'b@example.org'],
  });
  // Asked with the login's own new token.
  const req = fake.requests.find((r) => r.path === '/identity/v1/Users/me')!;
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, `Bearer ${await accessOf(sms, store)}`);
});

test('identity failures leave the email unknown and still call the hook', async () => {
  const fake = await fakeGoTo();
  const access = jwtOf('{"sub":"user-1"}');
  fake.tokens.valid.add(access);
  const seen: GoToLogin[] = [];
  const gate = new LoginGate({
    allow: (login) => {
      seen.push(login);
      return true;
    },
    fetch: (url, init) => fetch(url, init),
    apiBaseUrl: fake.url,
    logger: silent,
    timeoutMs: 50,
  });
  const me = '/identity/v1/Users/me';
  const failures: Array<[string, () => void]> = [
    ['403', () => fake.failNext('GET', me, 403, { userName: EMAIL })],
    ['500', () => fake.failNext('GET', me, 500)],
    ['non-JSON', () => fake.failNext('GET', me, 200, 'not json')],
    ['JSON array', () => fake.failNext('GET', me, 200, [{ userName: EMAIL }])],
    ['odd shapes', () => fake.failNext('GET', me, 200, { userName: 7, emails: 'x' })],
    ['hang', () => fake.hangNext('GET', me)],
  ];
  for (const [name, fail] of failures) {
    seen.length = 0;
    fail();
    assert.equal(await gate.allows(access), true, name);
    assert.deepEqual(seen, [{ userId: USER, email: null, emails: [] }], name);
  }
  assert.equal(identityCalls(fake), failures.length);
});

test('tokenUserId', () => {
  assert.equal(tokenUserId(jwtOf('{"sub":"user-1"}')), 'user-1');
  for (const payload of ['{"sub":12345678901234567890}', '{"sub":""}', '{}', 'null']) {
    assert.equal(tokenUserId(jwtOf(payload)), null, payload);
  }
  for (const t of ['not-a-jwt', 'a.b.c', '', '..']) assert.equal(tokenUserId(t), null, t);
});

test('an empty userName or address counts as absent', async () => {
  const fake = await fakeGoTo();
  fake.me = { userName: '', emails: [{ value: '' }, { value: 'B@Example.org' }] };
  const store = new MemoryStore();
  let seen: GoToLogin | undefined;
  const sms = await start(fake, {
    store,
    allowLogin: (login) => {
      seen = login;
      return true;
    },
  });
  await connect(sms);
  assert.deepEqual(seen, { userId: USER, email: null, emails: ['b@example.org'] });
});

test('C34 nothing but the identity lookup is asked of GoTo before the hook settles', async () => {
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake);
  await store.set(T, 'inbound:mode', 'polling');
  fake.inbound.push({
    id: 'm1',
    from: PEER,
    to: FROM,
    body: 'hi',
    timestamp: new Date().toISOString(),
  });
  fake.requests.length = 0;
  let release!: () => void;
  const slow = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  const sms = starting(fake, {
    store,
    pollIntervalMs: 20,
    fromNumber: FROM,
    allowLogin: async () => {
      asked = true;
      await slow;
      return true;
    },
  });
  cleanups.push(async () => release()); // never leave startup waiting on the hook
  await until('the hook', () => asked);
  await new Promise((r) => setTimeout(r, 100)); // time for several polls, had polling started
  assert.deepEqual(
    [...new Set(fake.requests.map((r) => r.path))],
    ['/identity/v1/Users/me'],
    'only the lookup before the hook settles',
  );
  release();
  await sms.ready;
  await until('polling to start', () =>
    fake.requests.some((r) => r.path.startsWith('/messaging/')),
  );
});

test('sms.core is not available until the stored login is judged', async () => {
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake);
  let release!: () => void;
  const slow = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  const sms = starting(fake, {
    store,
    allowLogin: async () => {
      asked = true;
      await slow;
      return true;
    },
  });
  cleanups.push(async () => release());
  await until('the hook', () => asked);
  assert.throws(() => sms.core, isCode('not_ready'));
  release();
  await sms.ready;
  assert.equal(await sms.core.auth.getAccessToken(), await accessOf(sms, store));
});

test('a failed login check leaves sms.core unavailable and close() releases the lock', async () => {
  const fake = await fakeGoTo(USER);
  const store = await storeWithLogin(fake);
  const get = store.get.bind(store);
  store.get = async (tenant, key) => {
    if (key === 'tokens') throw new Error('disk error');
    return get(tenant, key);
  };
  const sms = starting(fake, { store, allowLogin: () => true });
  await assert.rejects(sms.ready, /disk error/);
  assert.throws(() => sms.core, isCode('not_ready'));
  assert.notEqual(await get(T, 'process-lock'), undefined, 'the lock was claimed');
  await sms.close();
  assert.equal(await get(T, 'process-lock'), undefined);
});

test('the login check gives up after three lost compares and startup fails', async () => {
  const fake = await fakeGoTo(BLOCKED);
  const store = await storeWithLogin(fake);
  const before = await store.get(T, 'tokens');
  const compareAndSet = store.compareAndSet.bind(store);
  store.compareAndSet = async (
    tenant: string,
    key: string,
    expected: Json | undefined,
    next: Json,
  ) => (key === 'tokens' ? false : compareAndSet(tenant, key, expected, next));
  let asked = 0;
  const sms = starting(fake, {
    store,
    allowLogin: () => {
      // Past the cap the hook allows, so a missing cap fails the test instead of hanging it.
      return ++asked > 10;
    },
  });
  const gaveUp = (err: unknown) => {
    assert.ok(err instanceof TemporaryError);
    assert.equal(err.message, 'The stored GoTo login kept changing while it was being checked');
    return true;
  };
  await assert.rejects(sms.ready, gaveUp);
  assert.equal(asked, 3);
  assert.deepEqual(await store.get(T, 'tokens'), before);
  assert.throws(() => sms.core, isCode('not_ready'));
  const calls = fake.requests.length;
  await assert.rejects(sms.send(PEER, 'hi'), gaveUp);
  assert.equal(fake.requests.length, calls, 'the login is not used');
});

test('allowLogin that is not a function throws', () => {
  for (const bad of [null, false, true, '', 0, {}]) {
    assert.throws(
      () => createGoToSms({ store: new MemoryStore(), logger: false, allowLogin: bad as never }),
      { name: 'TypeError', message: 'goto-sms: allowLogin must be a function' },
      JSON.stringify(bad),
    );
  }
});

test('the hook is called without a `this`', async () => {
  const fake = await fakeGoTo();
  let self: unknown = 'not called';
  const gate = new LoginGate({
    allow: function (this: unknown) {
      self = this;
      return true;
    },
    fetch: (url, init) => fetch(url, init),
    apiBaseUrl: fake.url,
    logger: silent,
  });
  await gate.allows('opaque', { lookup: false });
  assert.equal(self, undefined);
});
