import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Platform } from '@prisma/client';
import { AddressInfo } from 'net';

import { CryptoService } from '../../common/services/crypto.service';
import { PrismaService } from '../../prisma/prisma.service';
import { TenantScopeService } from '../auth/authorization/tenant-scope.service';
import { CredentialsService } from './credentials.service';
import { signOAuthState } from './oauth-state';
import { ProviderManager } from './providers/provider-manager';
import { SocialAuthController } from './social-auth.controller';
import { SocialAuthService } from './social-auth.service';

const MINUTE = 60_000;

describe('connecting a social account', () => {
  const savedEnv = { ...process.env };
  let app: INestApplication;
  let baseUrl: string;
  let accounts: any[];
  let provider: { generateAuthUrl: jest.Mock; authenticate: jest.Mock };
  let credentials: any;

  const page = (id: string, name = `Page ${id}`) => ({
    platformAccountId: id,
    displayName: name,
    username: `@${id}`,
    accessToken: `token-${id}`,
  });

  beforeEach(async () => {
    process.env = { ...savedEnv, OAUTH_STATE_SECRET: 'state-secret', NODE_ENV: 'production' };
    accounts = [];
    credentials = { clientId: 'id', clientSecret: 'secret', redirectUri: 'https://a.test/cb' };
    provider = {
      generateAuthUrl: jest.fn((_c, state) => `https://www.facebook.com/dialog?state=${state}`),
      authenticate: jest.fn().mockResolvedValue({ accounts: [page('p1', 'Shop <b>Hoa</b>')] }),
    };
    const prisma = {
      workspace: {
        findUnique: async ({ where }: any) =>
          where.id === 'gone' ? null : { id: where.id, owner: { name: 'ng***@example.com' } },
      },
      socialAccount: {
        findMany: async ({ where }: any) =>
          accounts.filter(
            (a) =>
              a.platform === where.platform &&
              where.platformAccountId.in.includes(a.platformAccountId) &&
              a.workspaceId !== where.workspaceId.not,
          ),
        upsert: async ({ where, create, update }: any) => {
          const key = where.platform_platformAccountId;
          const found = accounts.find(
            (a) => a.platform === key.platform && a.platformAccountId === key.platformAccountId,
          );
          if (found) return Object.assign(found, update);
          accounts.push({ id: `acc-${accounts.length + 1}`, ...create });
          return accounts[accounts.length - 1];
        },
      },
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [SocialAuthController],
      providers: [
        SocialAuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: CryptoService, useValue: { encrypt: (v: string) => `enc:${v}` } },
        { provide: ProviderManager, useValue: { getProvider: () => provider } },
        {
          provide: CredentialsService,
          useValue: { getCredentials: async () => credentials, saveCredentials: jest.fn() },
        },
        { provide: TenantScopeService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    process.env = savedEnv;
    await app.close();
  });

  const callback = (query: Record<string, string>, platform = 'facebook') =>
    fetch(`${baseUrl}/social-auth/callback/${platform}?${new URLSearchParams(query)}`, {
      redirect: 'manual',
    });
  const confirm = (body: Record<string, string>, platform = 'facebook') =>
    fetch(`${baseUrl}/social-auth/callback/${platform}/confirm`, {
      method: 'POST',
      redirect: 'manual',
      body: new URLSearchParams(body),
    });

  it('asks before connecting and names the Izzi account that will receive the page', async () => {
    const res = await callback({ code: 'c1', state: signOAuthState('ws-1', 'facebook') });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(html).toContain('ng***@example.com');
    expect(html).toContain('Facebook');
    expect(html).toContain('action="facebook/confirm"');
    expect(provider.authenticate).not.toHaveBeenCalled();
    expect(accounts).toHaveLength(0);
  });

  it('connects after confirmation, escapes names and does not send people to localhost', async () => {
    const res = await confirm({ code: 'c1', state: signOAuthState('ws-1', 'facebook') });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('Shop &lt;b&gt;Hoa&lt;/b&gt;');
    expect(html).not.toContain('localhost');
    expect(accounts).toMatchObject([{ workspaceId: 'ws-1', platformAccountId: 'p1' }]);
  });

  it('accepts a connect link once', async () => {
    const state = signOAuthState('ws-1', 'facebook');
    expect((await confirm({ code: 'c1', state })).status).toBe(200);
    expect((await confirm({ code: 'c2', state })).status).toBe(400);
    expect(provider.authenticate).toHaveBeenCalledTimes(1);
  });

  it('refuses a connect link after 10 minutes', async () => {
    const issued = Date.now();
    const state = signOAuthState('ws-1', 'facebook');
    jest.spyOn(Date, 'now').mockReturnValue(issued + 9 * MINUTE);
    expect((await callback({ code: 'c', state })).status).toBe(200);
    jest.spyOn(Date, 'now').mockReturnValue(issued + 11 * MINUTE);
    expect((await callback({ code: 'c', state })).status).toBe(400);
    expect((await confirm({ code: 'c', state })).status).toBe(400);
    expect(provider.authenticate).not.toHaveBeenCalled();
  });

  it('refuses a forged state, a missing code, a deleted workspace and an unknown platform', async () => {
    const state = signOAuthState('ws-1', 'facebook');
    expect((await callback({ code: 'c', state: `${state}x` })).status).toBe(400);
    expect((await callback({ state })).status).toBe(400);
    expect((await callback({ code: 'c', state: signOAuthState('gone', 'facebook') })).status).toBe(400);
    expect((await callback({ code: 'c', state }, 'myspace')).status).toBe(404);
    expect((await confirm({ code: 'c', state }, 'myspace')).status).toBe(404);
  });

  it('refuses a connect link issued for another platform', async () => {
    const state = signOAuthState('ws-1', 'youtube');
    expect((await callback({ code: 'c', state })).status).toBe(400);
    expect((await confirm({ code: 'c', state })).status).toBe(400);
    expect(provider.authenticate).not.toHaveBeenCalled();
  });

  it('explains when the person cancels at the provider', async () => {
    const res = await callback({ error: 'access_denied', state: signOAuthState('ws-1', 'facebook') });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('chưa kết nối');
  });

  it('never moves an account that belongs to another workspace', async () => {
    accounts.push({ platform: 'facebook', platformAccountId: 'p1', workspaceId: 'ws-other', accessToken: 'keep' });
    const res = await confirm({ code: 'c', state: signOAuthState('ws-1', 'facebook') });
    expect(res.status).toBe(409);
    expect(accounts).toEqual([expect.objectContaining({ workspaceId: 'ws-other', accessToken: 'keep' })]);
  });

  it('connects the free pages when only some belong to another workspace', async () => {
    accounts.push({ platform: 'facebook', platformAccountId: 'p1', workspaceId: 'ws-other', accessToken: 'keep' });
    provider.authenticate.mockResolvedValue({ accounts: [page('p1'), page('p2')] });
    expect((await confirm({ code: 'c', state: signOAuthState('ws-1', 'facebook') })).status).toBe(200);
    expect(accounts.map((a) => [a.platformAccountId, a.workspaceId])).toEqual([
      ['p1', 'ws-other'],
      ['p2', 'ws-1'],
    ]);
  });

  it('has no mock connection in production', async () => {
    const service = app.get(SocialAuthService);
    credentials = null;
    await expect(service.getAuthRedirectUrl(Platform.facebook, 'ws-1')).rejects.toThrow('chưa');
    expect((await confirm({ code: 'mock_code_x', state: signOAuthState('ws-1', 'facebook') })).status).toBe(400);
    expect(accounts).toHaveLength(0);
  });
});

describe('default callback address', () => {
  const savedEnv = { ...process.env };
  afterEach(() => (process.env = savedEnv));

  const listed = async () => {
    const prisma = { providerCredential: { findUnique: async () => null } };
    const rows = await new CredentialsService(prisma as any, {} as any).listCredentials('ws-1');
    return Object.fromEntries(rows.map((r) => [r.platform, r.redirectUri]));
  };

  it('is the public address of the app when there is one', async () => {
    process.env = { ...savedEnv, PUBLIC_APP_URL: 'https://autopost.example.test/' };
    delete process.env.TIKTOK_REDIRECT_URI;
    const uris = await listed();
    for (const platform of ['facebook', 'youtube', 'tiktok']) {
      expect(uris[platform]).toBe(
        `https://autopost.example.test/api/social-auth/callback/${platform}`,
      );
    }
  });
});
