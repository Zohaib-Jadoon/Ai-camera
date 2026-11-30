import 'reflect-metadata';
import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { APP_VALIDATION_PIPE_OPTIONS } from '../pipes/validation-pipe.options';
import { GlobalExceptionFilter } from './global-exception.filter';

class BooleanFlagDto {
  @IsBoolean()
  enabled!: boolean;
}

describe('safe error reporting', () => {
  afterEach(() => jest.restoreAllMocks());

  it('does not log request bodies or query tokens on validation errors', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const response: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host: any = {
      switchToHttp: () => ({
        getRequest: () => ({
          method: 'POST',
          path: '/api/cameras',
          url: '/api/cameras?token=private',
          body: { password: 'private' },
        }),
        getResponse: () => response,
      }),
    };
    new GlobalExceptionFilter().catch(
      new BadRequestException('Invalid request'),
      host,
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('private');
  });

  it('does not expose Prisma query diagnostics in responses or logs', () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const response: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host: any = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'POST', path: '/api/cameras' }),
        getResponse: () => response,
      }),
    };
    new GlobalExceptionFilter().catch(
      { code: 'P2000', clientVersion: 'test', message: 'SQL with private credentials' },
      host,
    );
    expect(response.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('private');
    expect(JSON.stringify(error.mock.calls)).not.toContain('private');
  });

  it('maps Prisma P2025 to 404 Not Found and P2003 to 400 Bad Request', () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const response404: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host404: any = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'GET', path: '/api/cameras/missing' }),
        getResponse: () => response404,
      }),
    };
    new GlobalExceptionFilter().catch(
      { code: 'P2025', clientVersion: '6.4.1' },
      host404,
    );
    expect(response404.status).toHaveBeenCalledWith(404);
    expect(response404.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 404, message: 'Record not found' }),
    );

    const response400: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const host400: any = {
      switchToHttp: () => ({
        getRequest: () => ({ method: 'DELETE', path: '/api/users/u1' }),
        getResponse: () => response400,
      }),
    };
    new GlobalExceptionFilter().catch(
      { code: 'P2003', clientVersion: '6.4.1' },
      host400,
    );
    expect(response400.status).toHaveBeenCalledWith(400);
  });

  it('rejects string "false" for @IsBoolean fields when implicit conversion is disabled', async () => {
    const pipe = new ValidationPipe(APP_VALIDATION_PIPE_OPTIONS);
    await expect(
      pipe.transform(
        { enabled: 'false' },
        { type: 'body', metatype: BooleanFlagDto },
      ),
    ).rejects.toThrow(BadRequestException);
    await expect(
      pipe.transform(
        { enabled: false },
        { type: 'body', metatype: BooleanFlagDto },
      ),
    ).resolves.toMatchObject({ enabled: false });
  });
});
