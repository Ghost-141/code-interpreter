import type { NextFunction, Request, Response } from 'express';
import { hostClockOffsetSeconds } from './metrics';
import { logger } from './logger';

/**
 * Host-clock correction for the sandbox runner.
 *
 * Under KVM the runner lives inside a libkrun microVM whose wall clock is set
 * once at boot and is not disciplined by the host's NTP, so it drifts (about
 * 1.7 s/day observed). Execution manifests are signed with host time and
 * rejected once the drift passes their 30 s tolerance. The runner therefore
 * measures its offset from a host-side service's HTTP `Date` header and
 * checks manifests against the corrected time.
 */

const SYNC_INTERVAL_MS = 60_000;
const SYNC_TIMEOUT_MS = 3_000;
/** A slow round trip makes the midpoint estimate unreliable. */
const MAX_ROUND_TRIP_MS = 2_000;
/** HTTP `Date` has one-second resolution, so smaller offsets are noise. */
const DEADBAND_MS = 2_000;
/** Bounds how far a wrong or tampered time source can move manifest checks. */
export const MAX_HOST_CLOCK_OFFSET_MS = 5 * 60_000;
const DRIFT_WARNING_MS = 10_000;
const LOG_CHANGE_MS = 1_000;

let offsetMs = 0;

export function hostNowMs(): number {
  return Date.now() + offsetMs;
}

export function hostNowSeconds(): number {
  return Math.floor(hostNowMs() / 1000);
}

export function currentHostClockOffsetMs(): number {
  return offsetMs;
}

export function resetHostClockOffset(): void {
  offsetMs = 0;
  hostClockOffsetSeconds.set(0);
}

/** Estimates host time minus local time from a response's HTTP `Date` header. */
export function offsetFromHttpDate(
  dateHeader: string | null,
  sentAtMs: number,
  receivedAtMs: number,
): number | undefined {
  if (!dateHeader) return undefined;
  const hostMs = Date.parse(dateHeader);
  if (!Number.isFinite(hostMs)) return undefined;
  return hostMs + 500 - (sentAtMs + receivedAtMs) / 2;
}

function applyOffset(measuredMs: number): void {
  const nextMs = Math.abs(measuredMs) < DEADBAND_MS ? 0 : Math.round(measuredMs);
  const previousMs = offsetMs;
  offsetMs = nextMs;
  hostClockOffsetSeconds.set(nextMs / 1000);

  if (Math.abs(nextMs - previousMs) < LOG_CHANGE_MS) return;
  const fields = { offsetSeconds: nextMs / 1000, previousOffsetSeconds: previousMs / 1000 };
  if (Math.abs(nextMs) >= DRIFT_WARNING_MS) {
    logger.warn(fields, 'Guest clock has drifted from the host; manifest checks use host time');
    return;
  }
  logger.info(fields, 'Host clock offset updated');
}

/** Measures and applies the host clock offset. Returns the applied offset, or undefined when the sample was rejected. */
export async function syncHostClock(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | undefined> {
  const sentAtMs = Date.now();
  let dateHeader: string | null;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(SYNC_TIMEOUT_MS) });
    dateHeader = response.headers.get('date');
    await response.body?.cancel();
  } catch (err) {
    logger.warn({ err, url }, 'Host clock check failed; keeping the previous offset');
    return undefined;
  }
  const receivedAtMs = Date.now();

  if (receivedAtMs - sentAtMs > MAX_ROUND_TRIP_MS) {
    logger.warn({ roundTripMs: receivedAtMs - sentAtMs }, 'Host clock check was too slow; keeping the previous offset');
    return undefined;
  }

  const measuredMs = offsetFromHttpDate(dateHeader, sentAtMs, receivedAtMs);
  if (measuredMs === undefined) {
    logger.warn({ url, dateHeader }, 'Host clock check returned no usable Date header; keeping the previous offset');
    return undefined;
  }

  if (Math.abs(measuredMs) > MAX_HOST_CLOCK_OFFSET_MS) {
    logger.error(
      { offsetSeconds: Math.round(measuredMs / 1000), limitSeconds: MAX_HOST_CLOCK_OFFSET_MS / 1000 },
      'Host clock offset is beyond the allowed range; keeping the previous offset',
    );
    return undefined;
  }

  applyOffset(measuredMs);
  return offsetMs;
}

/** Runs a first sync, then repeats every minute. Returns a stop function. */
export async function startHostClockSync(
  url: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<() => void> {
  if (!url) return () => {};
  await syncHostClock(url, fetchImpl);
  const timer = setInterval(() => void syncHostClock(url, fetchImpl), SYNC_INTERVAL_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** Sends host-corrected time in `Date` so the healthcheck measures the skew manifests actually see. */
export function hostDateHeader(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Date', new Date(hostNowMs()).toUTCString());
  next();
}
