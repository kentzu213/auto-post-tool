import { INestApplication } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { createHash, createHmac } from 'crypto';
import { createServer, IncomingMessage, Server } from 'http';
import { AddressInfo } from 'net';

import { PrismaService } from '../../prisma/prisma.service';
import { AuthController } from '../auth/auth.controller';
import { AuthService } from '../auth/auth.service';
import { IzziSsoController } from './izzi-sso.controller';
import { IzziSsoService } from './izzi-sso.service';

const SECRET = 'auto-post-bridge-secret-for-tests-0000';
const PUBLIC_ORIGIN = 'https://autopost.example.test';
const ACCOUNT_A = '11111111-1111-4111-8111-111111111111';
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222';

/** Just enough of Prisma for the flow, with the unique constraints that matter. */
class FakePrisma {
  users: any[] = [];
  workspaces: any[] = [];
  members: any[] = [];
  tenants: any[] = [];
  private seq = 0;
  private id = (p: string) => `${p}-${++this.seq}`;
  private unique = (hit: boolean) => {
    if (hit) throw Object.assign(new Error('unique'), { code: 'P2002' });
  };

  user = {
    findUnique: async ({ where }: any) =>
      this.users.find((u) => u.id === where.id || u.email === where.email) ?? null,
    upsert: async ({ where, create, update }: any) => {
      const found = this.users.find((u) => u.email === where.email);
      if (found) return Object.assign(found, update);
      const row = { id: this.id('user'), ...create };
      this.users.push(row);
      return row;
    },
    update: async ({ where, data }: any) =>
      Object.assign(this.users.find((u) => u.id === where.id), data),
  };
  workspace = {
    create: async ({ data }: any) => {
      const row = { id: this.id('ws'), ...data };
      this.workspaces.push(row);
      return row;
    },
  };
  teamMember = {
    create: async ({ data }: any) => {
      this.members.push(data);
      return data;
    },
    findUnique: async ({ where: { workspaceId_userId: k } }: any) => {
      const m = this.members.find((x) => x.workspaceId === k.workspaceId && x.userId === k.userId);
      if (!m) return null;
      return {
        ...m,
        user: this.users.find((u) => u.id === m.userId),
        workspace: this.workspaces.find((w) => w.id === m.workspaceId),
      };
    },
    findFirst: async () => null,
  };
  izziTenant = {
    findUnique: async ({ where: { accountId_izziWorkspaceId: k } }: any) => {
      const t = this.tenants.find(
        (x) => x.accountId === k.accountId && x.izziWorkspaceId === k.izziWorkspaceId,
      );
      return t
        ? { ...t, workspace: this.workspaces.find((w) => w.id === t.workspaceId) }
        : null;
    },
    create: async ({ data }: any) => {
      this.unique(
        this.tenants.some(
          (x) => x.accountId === data.accountId && x.izziWorkspaceId === data.izziWorkspaceId,
        ),
      );
      const row = { id: this.id('tenant'), ...data };
      this.tenants.push(row);
      return row;
    },
    update: async ({ where, data }: any) =>
      Object.assign(this.tenants.find((x) => x.id === where.id), data),
  };
  $transaction = async (fn: any) => {
    const copy = [this.users, this.workspaces, this.members, this.tenants].map((t) => [...t]);
    try {
      return await fn(this);
    } catch (err) {
      [this.users, this.workspaces, this.members, this.tenants] = copy;
      throw err;
    }
  };
}

describe('Izzi account sign-in', () => {
  const savedEnv = { ...process.env };
  let prisma: FakePrisma;
  let app: INestApplication;
  let baseUrl: string;
  let backend: Server;
  let backendCalls: Array<{ req: IncomingMessage; body: string }>;
  let backendReply: { status: number; body: unknown };

  const tenantReply = (accountId: string, over: Record<string, unknown> = {}) => ({
    status: 200,
    body: {
      ok: true,
      accountId,
      workspaceId: 'default',
      appId: 'km-auto-post',
      origin: PUBLIC_ORIGIN,
      accountLabel: 'ng***@example.com',
      ...over,
    },
  });

  beforeEach(async () => {
    backendCalls = [];
    backendReply = tenantReply(ACCOUNT_A);
    backend = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        backendCalls.push({ req, body });
        res.writeHead(backendReply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(backendReply.body));
      });
    });
    await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));

    process.env = {
      ...savedEnv,
      AUTH_MODE: 'izzi',
      JWT_SECRET: 'jwt-secret-for-tests',
      PUBLIC_APP_URL: PUBLIC_ORIGIN,
      IZZI_BACKEND_INTERNAL_URL: `http://127.0.0.1:${(backend.address() as AddressInfo).port}`,
      IZZI_BRIDGE_HMAC_SECRET: SECRET,
    };

    prisma = new FakePrisma();
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'jwt-secret-for-tests', signOptions: { expiresIn: '1d' } })],
      controllers: [IzziSsoController, AuthController],
      providers: [IzziSsoService, AuthService, { provide: PrismaService, useValue: prisma }],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    process.env = savedEnv;
    await app.close();
    await new Promise((r) => backend.close(r));
  });

  const postTicket = (ticket = 't'.repeat(43), headers: Record<string, string> = {}) =>
    fetch(`${baseUrl}/auth/izzi-sso`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null', ...headers },
      body: `ticket=${encodeURIComponent(ticket)}`,
    });
  const cookieOf = (res: Response) => (res.headers.get('set-cookie') ?? '').split(';')[0];
  const exchange = (cookie: string) =>
    fetch(`${baseUrl}/auth/izzi-session`, { method: 'POST', headers: { cookie } });
  const signIn = async () => {
    const res = await postTicket();
    expect(res.headers.get('location')).toBe('/izzi');
    const session = await exchange(cookieOf(res));
    expect(session.status).toBe(201);
    return (await session.json()) as any;
  };
  const claims = (jwt: string) =>
    JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

  it('verifies the ticket with a signature only Auto Post can make', async () => {
    await postTicket('the-ticket-value-that-is-long-enough-000000');
    expect(backendCalls).toHaveLength(1);
    const { req, body } = backendCalls[0];
    expect(req.url).toBe('/internal/knowlead/verify-ticket');
    expect(JSON.parse(body)).toEqual({
      ticket: 'the-ticket-value-that-is-long-enough-000000',
      appId: 'km-auto-post',
      origin: PUBLIC_ORIGIN,
    });
    const payload = [
      'POST',
      '/internal/knowlead/verify-ticket',
      req.headers['x-izzi-timestamp'],
      '',
      '',
      'km-auto-post',
      '',
      createHash('sha256').update(body).digest('hex'),
    ].join('\n');
    expect(req.headers['x-izzi-app-id']).toBe('km-auto-post');
    expect(req.headers['x-izzi-bridge-signature']).toBe(
      createHmac('sha256', SECRET).update(payload).digest('hex'),
    );
  });

  it('hands over through a short-lived cookie and never puts a token in the URL', async () => {
    const res = await postTicket();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/izzi');
    const cookie = res.headers.get('set-cookie')!;
    expect(cookie).toMatch(/^__Host-autopost_sso=/);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=60']) {
      expect(cookie).toContain(flag);
    }
  });

  it('creates one workspace per Izzi account and reuses it', async () => {
    const first = await signIn();
    const second = await signIn();
    expect(second.defaultWorkspace.id).toBe(first.defaultWorkspace.id);
    expect(claims(first.accessToken)).toMatchObject({
      sub: first.user.id,
      workspaceId: first.defaultWorkspace.id,
    });
    expect(first.user.name).toBe('ng***@example.com');
    expect(prisma.workspaces).toHaveLength(1);

    backendReply = tenantReply(ACCOUNT_B, { accountLabel: undefined });
    const other = await signIn();
    expect(other.defaultWorkspace.id).not.toBe(first.defaultWorkspace.id);
    expect(other.user.id).not.toBe(first.user.id);
  });

  it('keeps two Izzi workspaces of one account apart', async () => {
    const personal = await signIn();
    backendReply = tenantReply(ACCOUNT_A, { workspaceId: 'team-1' });
    const team = await signIn();
    expect(team.user.id).toBe(personal.user.id);
    expect(team.defaultWorkspace.id).not.toBe(personal.defaultWorkspace.id);
    expect(claims(team.accessToken).workspaceId).toBe(team.defaultWorkspace.id);
  });

  it('does not attach to an existing account that has the same email', async () => {
    prisma.users.push({ id: 'old', email: 'nghia@example.com', name: 'Old', password: 'x' });
    expect((await signIn()).user.id).not.toBe('old');
  });

  it('creates a single workspace when the app is opened twice at once', async () => {
    const results = await Promise.all([signIn(), signIn(), signIn()]);
    expect(new Set(results.map((r) => r.defaultWorkspace.id)).size).toBe(1);
    expect(prisma.workspaces).toHaveLength(1);
  });

  it.each([
    ['a refused ticket', { status: 401, body: { ok: false } }, '/login?izzi=expired'],
    ['a ticket of another app', tenantReply(ACCOUNT_A, { appId: 'km-channel-atlas' }), '/login?izzi=expired'],
    ['a ticket of another origin', tenantReply(ACCOUNT_A, { origin: 'https://x.test' }), '/login?izzi=expired'],
    ['a malformed account', tenantReply('../etc'), '/login?izzi=expired'],
    ['a failing Izzi server', { status: 500, body: {} }, '/login?izzi=unavailable'],
  ])('gives no session for %s', async (_label, reply, location) => {
    backendReply = reply;
    const res = await postTicket();
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(location);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(prisma.users).toHaveLength(0);
  });

  it('refuses a foreign origin and a JSON body before asking Izzi', async () => {
    expect((await postTicket(undefined, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await postTicket(undefined, { 'content-type': 'application/json' })).status).toBeGreaterThanOrEqual(400);
    expect((await postTicket('')).headers.get('location')).toBe('/login?izzi=expired');
    expect(backendCalls).toHaveLength(0);
  });

  it('refuses a ticket that another web page submits', async () => {
    // Same `Origin: null` as the desktop app, which is why the browser's own header decides.
    for (const site of ['cross-site', 'same-site']) {
      expect((await postTicket(undefined, { 'sec-fetch-site': site })).status).toBe(403);
    }
    expect(backendCalls).toHaveLength(0);
    const desktop = await postTicket(undefined, { 'sec-fetch-site': 'none' });
    expect(desktop.headers.get('location')).toBe('/izzi');
  });

  it('accepts a handover cookie once', async () => {
    const cookie = cookieOf(await postTicket());
    expect((await exchange(cookie)).status).toBe(201);
    expect((await exchange(cookie)).status).toBe(401);
  });

  it('refuses a missing, forged or ordinary session token as handover cookie', async () => {
    const { accessToken } = await signIn();
    for (const cookie of ['', '__Host-autopost_sso=abc', `__Host-autopost_sso=${accessToken}`]) {
      expect((await exchange(cookie)).status).toBe(401);
    }
  });

  it('closes registration and the separate logins', async () => {
    for (const path of ['register', 'login', 'supabase-sync']) {
      const res = await fetch(`${baseUrl}/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'a@example.com', password: 'secret123', name: 'A' }),
      });
      expect(res.status).toBe(403);
    }
    expect(await (await fetch(`${baseUrl}/auth/mode`)).json()).toEqual({ mode: 'izzi' });
  });

  it('offers no Izzi sign-in in standalone mode', async () => {
    process.env.AUTH_MODE = 'standalone';
    expect((await postTicket()).status).toBe(404);
    expect(await (await fetch(`${baseUrl}/auth/mode`)).json()).toEqual({ mode: 'standalone' });
  });
});
