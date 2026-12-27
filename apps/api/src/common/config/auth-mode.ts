/**
 * How people sign in to Auto Post.
 *
 * - `izzi`: Auto Post is a feature of the Izzi AI app. The only way in is an SSO ticket issued to a
 *   signed-in Izzi account; registration and every separate login are closed.
 * - `standalone`: the original login, for development.
 *
 * Production is `izzi` unless told otherwise, so a forgotten variable cannot reopen the old logins.
 */
export type AuthMode = 'izzi' | 'standalone';

type Env = Record<string, string | undefined>;

export function authMode(env: Env = process.env): AuthMode {
  const raw = env.AUTH_MODE?.trim();
  if (raw === 'izzi' || raw === 'standalone') return raw;
  if (raw) throw new Error('AUTH_MODE must be "izzi" or "standalone"');
  return env.NODE_ENV === 'production' ? 'izzi' : 'standalone';
}

export interface IzziConfig {
  /** Origin the app is served from; SSO tickets are bound to it. */
  publicOrigin: string;
  backendUrl: string;
  bridgeSecret: string;
}

const MIN_SECRET_LENGTH = 32;

/** Reads the settings Izzi sign-in needs. Errors name the variable, never its value. */
export function izziConfig(env: Env = process.env): IzziConfig {
  const read = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Missing ${name}`);
    return value;
  };
  const readUrl = (name: string): URL => {
    try {
      return new URL(read(name));
    } catch {
      throw new Error(`Missing or invalid ${name}`);
    }
  };

  const publicUrl = readUrl('PUBLIC_APP_URL');
  if (env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') {
    throw new Error('PUBLIC_APP_URL must use https in production');
  }
  const backendUrl = readUrl('IZZI_BACKEND_INTERNAL_URL');
  const bridgeSecret = read('IZZI_BRIDGE_HMAC_SECRET');
  if (bridgeSecret.length < MIN_SECRET_LENGTH) {
    throw new Error(`IZZI_BRIDGE_HMAC_SECRET must have at least ${MIN_SECRET_LENGTH} characters`);
  }
  return { publicOrigin: publicUrl.origin, backendUrl: backendUrl.origin, bridgeSecret };
}
