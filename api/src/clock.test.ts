import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import {
  MAX_HOST_CLOCK_OFFSET_MS,
  currentHostClockOffsetMs,
  hostDateHeader,
  hostNowSeconds,
  offsetFromHttpDate,
  resetHostClockOffset,
  syncHostClock,
} from './clock';
import { hostClockUrl } from './config';
import { signExecutionManifest, verifyExecutionManifest } from './execution-manifest';
import type { ExecutionManifestClaims } from './execution-manifest';

/** A host-side stand-in whose `Date` header reports local time shifted by `hostShiftMs`. */
let hostShiftMs = 0;
let sendDate = true;
let server: http.Server;
let url: string;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    if (sendDate) res.setHeader('Date', new Date(Date.now() + hostShiftMs).toUTCString());
    else res.sendDate = false;
    res.end('OK');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/live`;
});

afterAll(() => {
  server.close();
});

afterEach(() => {
  hostShiftMs = 0;
  sendDate = true;
  resetHostClockOffset();
});

function claims(iat: number): ExecutionManifestClaims {
  return {
    v: 1,
    exec_id: 'exec',
    tenant_id: 'tenant',
    user_id: 'user',
    session_key: 'session',
    input_files: [],
    read_sessions: [],
    output_session_id: 'out',
    max_upload_bytes: 1,
    max_output_files: 1,
    max_requests: 1,
    iat,
    exp: iat + 300,
  };
}

describe('hostClockUrl', () => {
  test('points at the egress gateway liveness route', () => {
    expect(hostClockUrl('http://10.0.0.5:3190/')).toBe('http://10.0.0.5:3190/live');
    expect(hostClockUrl('  ')).toBeUndefined();
  });
});

describe('offsetFromHttpDate', () => {
  test('uses the middle of the Date second and of the round trip', () => {
    const hostMs = Date.parse('Wed, 02 Dec 2026 03:55:51 GMT');
    expect(offsetFromHttpDate('Wed, 02 Dec 2026 03:55:51 GMT', hostMs - 33_000, hostMs - 32_000)).toBe(33_000);
  });

  test('rejects missing or invalid headers', () => {
    expect(offsetFromHttpDate(null, 0, 0)).toBeUndefined();
    expect(offsetFromHttpDate('not a date', 0, 0)).toBeUndefined();
  });
});

describe('syncHostClock', () => {
  test('applies the host offset when the guest clock is behind', async () => {
    hostShiftMs = 33_000;
    const applied = await syncHostClock(url);
    expect(applied).toBeGreaterThan(31_500);
    expect(applied).toBeLessThan(34_500);
    expect(Math.abs(hostNowSeconds() - Math.floor((Date.now() + 33_000) / 1000))).toBeLessThanOrEqual(2);
  });

  test('treats sub-second differences as no drift', async () => {
    expect(await syncHostClock(url)).toBe(0);
  });

  test('keeps the previous offset when the measured offset is out of range', async () => {
    hostShiftMs = 33_000;
    const first = await syncHostClock(url);
    hostShiftMs = MAX_HOST_CLOCK_OFFSET_MS + 60_000;
    expect(await syncHostClock(url)).toBeUndefined();
    expect(currentHostClockOffsetMs()).toBe(first as number);
  });

  test('keeps the previous offset when the host is unreachable or sends no Date', async () => {
    hostShiftMs = -40_000;
    const first = await syncHostClock(url);
    expect(await syncHostClock('http://127.0.0.1:1/live')).toBeUndefined();
    sendDate = false;
    expect(await syncHostClock(url)).toBeUndefined();
    expect(currentHostClockOffsetMs()).toBe(first as number);
  });
});

describe('manifest checks with a drifted guest clock', () => {
  const secret = 'test-secret';

  test('a manifest signed on a host 33 s ahead is rejected by guest time and accepted by corrected time', async () => {
    const hostNow = Math.floor(Date.now() / 1000) + 33;
    const token = signExecutionManifest(claims(hostNow), secret);

    expect(() => verifyExecutionManifest(token, secret)).toThrow('Execution manifest is not valid yet');

    hostShiftMs = 33_000;
    await syncHostClock(url);
    expect(verifyExecutionManifest(token, secret, { nowSeconds: hostNowSeconds() }).iat).toBe(hostNow);
  });
});

describe('hostDateHeader', () => {
  test('sends host-corrected time in the Date response header', async () => {
    hostShiftMs = 45_000;
    await syncHostClock(url);

    const app = express();
    app.use(hostDateHeader);
    app.get('/api/v2/health', (_req, res) => res.sendStatus(200));
    const appServer = app.listen(0, '127.0.0.1');
    await new Promise(resolve => appServer.once('listening', resolve));
    try {
      const port = (appServer.address() as AddressInfo).port;
      const response = await fetch(`http://127.0.0.1:${port}/api/v2/health`);
      const reportedSeconds = Date.parse(response.headers.get('date') ?? '') / 1000;
      const expectedSeconds = (Date.now() + 45_000) / 1000;
      expect(Math.abs(reportedSeconds - expectedSeconds)).toBeLessThan(3);
    } finally {
      appServer.close();
    }
  });
});
