import { ExecutionContext, INestApplication } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AddressInfo } from 'net';

import { AuthContext } from '../auth/decorators/auth-context.decorators';
import { RolesGuard } from '../auth/guards/roles.guard';
import { CredentialsController } from './credentials.controller';
import { CredentialsService } from './credentials.service';

/**
 * Provider API keys are per workspace. The workspace must come from the verified
 * membership (`req.authContext`), never from the request itself.
 */
describe('CredentialsController tenant isolation', () => {
  const service = {
    listCredentials: jest.fn().mockResolvedValue([]),
    saveCredentials: jest.fn().mockResolvedValue({}),
    deleteCredentials: jest.fn().mockResolvedValue(undefined),
  };
  const input = { platform: 'facebook', clientId: 'id', clientSecret: 'secret' };

  let app: INestApplication;
  let baseUrl: string;
  let authContext: AuthContext;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CredentialsController],
      providers: [
        { provide: CredentialsService, useValue: service },
        {
          // Stands in for JwtAuthGuard + WorkspaceContextGuard.
          provide: APP_GUARD,
          useValue: {
            canActivate: (ctx: ExecutionContext) => {
              ctx.switchToHttp().getRequest().authContext = authContext;
              return true;
            },
          },
        },
        {
          provide: APP_GUARD,
          useFactory: (reflector: Reflector) => new RolesGuard(reflector),
          inject: [Reflector],
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  });

  afterAll(() => app.close());

  beforeEach(() => {
    jest.clearAllMocks();
    authContext = { userId: 'user-a', workspaceId: 'ws-a', role: 'owner' };
  });

  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  it('lists keys of the caller workspace even when another one is requested', async () => {
    const res = await send('GET', '/credentials?workspaceId=ws-b');
    expect(res.status).toBe(200);
    expect(service.listCredentials).toHaveBeenCalledWith('ws-a');
  });

  it('saves keys to the caller workspace even when another one is requested', async () => {
    const res = await send('POST', '/credentials?workspaceId=ws-b', {
      ...input,
      workspaceId: 'ws-b',
    });
    expect(res.status).toBe(201);
    expect(service.saveCredentials).toHaveBeenCalledWith(
      'ws-a',
      expect.objectContaining(input),
    );
  });

  it('deletes keys of the caller workspace even when another one is requested', async () => {
    const res = await send('DELETE', '/credentials/facebook?workspaceId=ws-b');
    expect(res.status).toBe(200);
    expect(service.deleteCredentials).toHaveBeenCalledWith('ws-a', 'facebook');
  });

  it('does not let a read-only role change keys', async () => {
    authContext = { ...authContext, role: 'viewer' };
    expect((await send('POST', '/credentials', input)).status).toBe(403);
    expect((await send('DELETE', '/credentials/facebook')).status).toBe(403);
    expect(service.saveCredentials).not.toHaveBeenCalled();
    expect(service.deleteCredentials).not.toHaveBeenCalled();
  });
});
