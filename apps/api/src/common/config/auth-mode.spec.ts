import { authMode, izziConfig } from './auth-mode';

const izziEnv = {
  AUTH_MODE: 'izzi',
  PUBLIC_APP_URL: 'https://autopost.example.test/',
  IZZI_BACKEND_INTERNAL_URL: 'http://izzi-api:8787/',
  IZZI_BRIDGE_HMAC_SECRET: 'x'.repeat(32),
};

describe('authMode', () => {
  it('defaults to the Izzi account in production and to standalone elsewhere', () => {
    expect(authMode({ NODE_ENV: 'production' })).toBe('izzi');
    expect(authMode({ NODE_ENV: 'development' })).toBe('standalone');
    expect(authMode({})).toBe('standalone');
  });

  it('follows an explicit value and rejects an unknown one', () => {
    expect(authMode({ NODE_ENV: 'production', AUTH_MODE: 'standalone' })).toBe('standalone');
    expect(authMode({ AUTH_MODE: 'izzi' })).toBe('izzi');
    expect(() => authMode({ AUTH_MODE: 'open' })).toThrow('AUTH_MODE');
  });
});

describe('izziConfig', () => {
  it('normalises the configured addresses', () => {
    expect(izziConfig(izziEnv)).toEqual({
      publicOrigin: 'https://autopost.example.test',
      backendUrl: 'http://izzi-api:8787',
      bridgeSecret: 'x'.repeat(32),
    });
  });

  it.each(['PUBLIC_APP_URL', 'IZZI_BACKEND_INTERNAL_URL', 'IZZI_BRIDGE_HMAC_SECRET'])(
    'names %s when it is missing',
    (name) => {
      expect(() => izziConfig({ ...izziEnv, [name]: ' ' })).toThrow(name);
    },
  );

  it('rejects a short secret and a plain-http public address in production', () => {
    expect(() => izziConfig({ ...izziEnv, IZZI_BRIDGE_HMAC_SECRET: 'short' })).toThrow(
      'IZZI_BRIDGE_HMAC_SECRET',
    );
    expect(() =>
      izziConfig({ ...izziEnv, NODE_ENV: 'production', PUBLIC_APP_URL: 'http://a.test' }),
    ).toThrow('PUBLIC_APP_URL');
  });
});
