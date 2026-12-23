import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import axios from 'axios';

import { AuthService } from './auth.service';

jest.mock('axios');

/**
 * `POST /auth/supabase-sync` is public and returns a session, so it must fail
 * closed: no verified Supabase token → no lookup, no account, no JWT.
 */
describe('AuthService.syncSupabaseUser', () => {
  const EMAIL = 'victim@example.com';
  const existingUser = { id: 'user-1', email: EMAIL, name: 'Victim' };
  const mockedGet = axios.get as jest.Mock;
  const originalEnv = process.env;

  let prisma: any;
  let jwt: { sign: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    process.env = {
      ...originalEnv,
      NEXT_PUBLIC_SUPABASE_URL: 'https://project.supabase.test',
      NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
    };
    mockedGet.mockReset();
    prisma = {
      user: { findUnique: jest.fn().mockResolvedValue(existingUser) },
      teamMember: {
        findFirst: jest.fn().mockResolvedValue({
          workspaceId: 'ws-1',
          role: 'owner',
          workspace: { id: 'ws-1', name: 'WS' },
        }),
      },
      $transaction: jest.fn(),
    };
    jwt = { sign: jest.fn().mockReturnValue('local-jwt') };
    service = new AuthService(prisma, jwt as any);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  const expectNoSession = () => {
    expect(prisma.user.findUnique).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  };

  it.each([
    ['empty', ''],
    ['blank', '   '],
    ['missing', undefined],
    ['null', null],
    ['not a string', { any: 'thing' }],
  ])('refuses a session when the token is %s', async (_label, token) => {
    await expect(
      service.syncSupabaseUser(EMAIL, 'x', token as any),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(mockedGet).not.toHaveBeenCalled();
    expectNoSession();
  });

  it.each(['NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY'])(
    'refuses a session when %s is not configured',
    async (name) => {
      delete process.env[name];
      await expect(
        service.syncSupabaseUser(EMAIL, 'x', 'some-token'),
      ).rejects.toBeInstanceOf(ServiceUnavailableException);
      expectNoSession();
    },
  );

  it('refuses a session when Supabase rejects the token', async () => {
    mockedGet.mockRejectedValue(new Error('401'));
    await expect(
      service.syncSupabaseUser(EMAIL, 'x', 'bad-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNoSession();
  });

  it('refuses a session when the token belongs to another email', async () => {
    mockedGet.mockResolvedValue({ data: { email: 'attacker@example.com' } });
    await expect(
      service.syncSupabaseUser(EMAIL, 'x', 'attacker-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNoSession();
  });

  it('refuses a session when neither side has an email', async () => {
    mockedGet.mockResolvedValue({ data: {} });
    await expect(
      service.syncSupabaseUser(undefined as any, 'x', 'phone-only-token'),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expectNoSession();
  });

  it('issues a session when Supabase confirms the same email', async () => {
    mockedGet.mockResolvedValue({ data: { email: EMAIL } });

    const result = await service.syncSupabaseUser(EMAIL, 'Victim', 'good-token');

    expect(mockedGet).toHaveBeenCalledWith(
      'https://project.supabase.test/auth/v1/user',
      { headers: { apikey: 'anon-key', Authorization: 'Bearer good-token' } },
    );
    expect(jwt.sign).toHaveBeenCalledWith({
      sub: 'user-1',
      email: EMAIL,
      workspaceId: 'ws-1',
    });
    expect(result.accessToken).toBe('local-jwt');
  });
});
