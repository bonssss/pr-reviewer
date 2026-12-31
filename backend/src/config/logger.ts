import pino from 'pino';
import { env } from './env.js';

/**
 * Pino only serialises `err` by default; any other key logs an Error as `{}`.
 * Fields are picked by name because API errors also carry the request, which
 * can include credentials and source code.
 */
export function serializeError(value: unknown): unknown {
  if (!(value instanceof Error)) return value;
  const { status, code } = value as { status?: unknown; code?: unknown };
  return {
    type: value.name,
    message: value.message,
    ...(status !== undefined ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    stack: value.stack,
  };
}

export const logger = pino({
  level: env.LOG_LEVEL,
  serializers: {
    err: serializeError,
    error: serializeError,
    reason: serializeError,
    publishError: serializeError,
    updateError: serializeError,
  },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-hub-signature-256"]',
      'password',
      'token',
      'accessToken',
      'privateKey',
      'GITHUB_PRIVATE_KEY',
      'OPENAI_API_KEY',
      '*.token',
      '*.accessToken',
    ],
    censor: '[redacted]',
  },
  transport:
    env.NODE_ENV !== 'production'
      ? {
          target: 'pino-pretty',
          options: {
            colorize: true,
            translateTime: 'SYS:standard',
            ignore: 'pid,hostname',
          },
        }
      : undefined,
});
