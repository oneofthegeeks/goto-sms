// The host's `allowLogin` hook: whose GoTo login is this, and may this app use it?
import { GoToApiError } from './errors.js';
import { errorName } from './http.js';
import type { FetchLike, Logger } from './types.js';

const DEFAULT_TIMEOUT_MS = 10_000;

/** The GoTo account behind a login, as far as it is known. */
export interface GoToLogin {
  /** GoTo's user id; null when the access token doesn't carry one. */
  userId: string | null;
  /** Lower-cased; null when GoTo didn't say (usually the case at startup). */
  email: string | null;
  /** Every address GoTo gave, lower-cased, `email` first; empty when unknown. */
  emails: string[];
}

/** Only a literal `true` allows the login; any other value, a throw or a rejection refuses it. */
export type AllowLogin = (login: GoToLogin) => boolean | Promise<boolean>;

type Emails = Pick<GoToLogin, 'email' | 'emails'>;

const asObject = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * The `sub` of a JWT access token (unverified: it came straight from GoTo). Only a non-empty
 * string counts: a large numeric id would be silently rounded by JSON.parse.
 */
export function tokenUserId(accessToken: string): string | null {
  const parts = accessToken.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    const sub = asObject(payload)?.sub;
    return typeof sub === 'string' && sub !== '' ? sub : null;
  } catch {
    return null;
  }
}

export class LoginGate {
  private readonly allow: AllowLogin;
  private readonly fetch: FetchLike;
  private readonly apiBaseUrl: string;
  private readonly logger: Logger;
  private readonly timeoutMs: number;

  constructor(o: {
    allow: AllowLogin;
    fetch: FetchLike;
    apiBaseUrl: string;
    logger: Logger;
    /** Identity-request timeout; default 10 000 ms. */
    timeoutMs?: number;
  }) {
    this.allow = o.allow;
    this.fetch = o.fetch;
    this.apiBaseUrl = o.apiBaseUrl;
    this.logger = o.logger;
    this.timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Whether the hook allows the account behind this access token. Never throws.
   * `lookup: false` skips the identity request, so the hook gets the user id only.
   */
  async allows(accessToken: string, o: { lookup?: boolean } = {}): Promise<boolean> {
    const found: Emails =
      o.lookup === false ? { email: null, emails: [] } : await this.emails(accessToken);
    try {
      const { allow } = this; // detached, so the hook never gets this gate as its `this`
      const answer: unknown = await allow({ userId: tokenUserId(accessToken), ...found });
      return answer === true;
    } catch (err) {
      // By name only: the message may hold the email.
      this.logger.debug('goto-sms: the allowLogin hook failed', { error: errorName(err) });
      return false;
    }
  }

  /** Asked directly, not through the store-backed http: this login isn't stored yet. */
  private async emails(accessToken: string): Promise<Emails> {
    try {
      const res = await this.fetch(`${this.apiBaseUrl}/identity/v1/Users/me`, {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
        // The signal also covers reading the body below.
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new GoToApiError(res.status, '');
      const me = asObject(JSON.parse(await res.text()));
      const email =
        typeof me?.userName === 'string' && me.userName !== '' ? me.userName.toLowerCase() : null;
      const others = Array.isArray(me?.emails) ? (me.emails as unknown[]) : [];
      const all = [email, ...others.map((e) => asObject(e)?.value)]
        .filter((v): v is string => typeof v === 'string' && v !== '')
        .map((v) => v.toLowerCase());
      return { email, emails: [...new Set(all)] };
    } catch (err) {
      this.logger.debug('goto-sms: could not look up the GoTo account', {
        error: errorName(err),
      });
      return { email: null, emails: [] };
    }
  }
}
