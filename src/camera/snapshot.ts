import { spawn } from 'node:child_process';

import type { Logging } from 'homebridge';

import type { PluginConfig } from '../config/config.js';
import type { TunnelLease } from '../tunnel/lease.js';
import { onLines, redact, terminate } from './process.js';
import { inputArgs, type StreamSource } from './source.js';

const GRAB_TIMEOUT_MS = 10_000;
/**
 * After a ring, how long a snapshot request waits for the picture of that moment before taking
 * the older one. HAP warns at 8 s, and a main-stream grab takes ~2.5 s.
 */
const FRESH_WAIT_MS = 5000;

/**
 * Splits a concatenated MJPEG byte stream (ffmpeg `-f image2pipe -c:v mjpeg`) into JPEGs.
 * Entropy-coded JPEG data byte-stuffs 0xFF, so an FFD9 marker reliably ends a frame.
 */
export class JpegSplitter {
  private buf: Buffer = Buffer.alloc(0);

  constructor(private readonly onImage: (jpeg: Buffer) => void) {}

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const start = this.buf.indexOf(Buffer.from([0xff, 0xd8]));
      if (start < 0) {
        this.buf = Buffer.alloc(0);
        return;
      }
      const end = this.buf.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
      if (end < 0) {
        this.buf = start > 0 ? this.buf.subarray(start) : this.buf;
        if (this.buf.length > 8 * 1024 * 1024) {
          this.buf = Buffer.alloc(0);
        }
        return;
      }
      this.onImage(Buffer.from(this.buf.subarray(start, end + 2)));
      this.buf = this.buf.subarray(end + 2);
    }
  }
}

/**
 * Snapshot cache for one camera.
 *  - Idle: one-off frame from the MAIN stream (crisp 1440p), stale-while-revalidate.
 *  - Live: frames are fed by the live ffmpeg (substream), so no second RTSP client is needed.
 */
export class SnapshotCache {
  private image?: Buffer;
  private at = 0;
  private refreshing?: Promise<Buffer | undefined>;
  private warmStart?: NodeJS.Timeout;
  private warmTimer?: NodeJS.Timeout;
  private abortGrab: () => void = () => {};
  private stopped = false;
  private failures = 0;
  /** A ring asked for a picture of "now", and none has arrived yet. */
  private freshPending = false;

  constructor(
    private readonly log: Logging,
    private readonly label: string,
    private readonly config: PluginConfig,
    private readonly source: StreamSource,
    private readonly lease: TunnelLease,
    /** This camera's place among `count` cameras, to spread their snapshot grabs out over time. */
    stagger: { index: number; count: number } = { index: 0, count: 1 },
  ) {
    // After each (re)connect, one camera every 3 s rather than all at once.
    source.onReady(() => setTimeout(() => void this.refresh(), 2000 + stagger.index * 3000));
    if (config.snapshotRefreshInterval > 0) {
      const everyMs = config.snapshotRefreshInterval * 1000;
      // Each camera's background refresh runs at its own point within the interval.
      this.warmStart = setTimeout(() => {
        this.warmTimer = setInterval(() => void this.refresh(), everyMs);
      }, Math.round((stagger.index * everyMs) / Math.max(1, stagger.count)));
    }
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.warmStart);
    clearInterval(this.warmTimer);
    this.abortGrab();
  }

  /** Called by the live stream with frames decoded from the substream. */
  update(jpeg: Buffer): void {
    this.image = jpeg;
    this.at = Date.now();
    this.freshPending = false;
  }

  /**
   * A ring: starts a grab now, so that the snapshot iOS asks for next shows this moment rather
   * than a cached picture. While live view runs, its next frame does the same.
   */
  fresh(): void {
    this.freshPending = true;
    if (!this.lease.liveActive) {
      void this.refresh();
    }
  }

  async get(): Promise<Buffer> {
    if (this.freshPending) {
      const fresh = await this.waitForUpdate(FRESH_WAIT_MS, () => !this.refreshing && !this.lease.liveActive);
      this.freshPending = false;
      if (fresh) {
        return fresh;
      }
    }

    const age = Date.now() - this.at;
    if (this.image && age < this.config.snapshotMaxAge * 1000) {
      return this.image;
    }

    if (this.image) {
      // Serve stale immediately; HAP warns after 5 s and a main-stream grab takes ~2.5 s.
      if (!this.lease.liveActive) {
        void this.refresh();
      }
      return this.image;
    }

    if (this.lease.liveActive) {
      const fromLive = await this.waitForUpdate(6000);
      if (fromLive) {
        return fromLive;
      }
    } else {
      const fresh = await this.refresh();
      if (fresh) {
        return fresh;
      }
    }
    throw new Error('no snapshot available yet');
  }

  /** Grab one main-stream frame if the source is ready and the camera is free. */
  refresh(): Promise<Buffer | undefined> {
    if (!this.refreshing) {
      this.refreshing = this.grab().finally(() => {
        this.refreshing = undefined;
      });
    }
    return this.refreshing;
  }

  private async grab(): Promise<Buffer | undefined> {
    if (this.stopped || !this.source.ready) {
      return undefined;
    }

    let aborted = false;
    let timedOut = false;
    let abort = () => {};
    const release = this.lease.trySnapshot(() => {
      aborted = true;
      abort();
    });
    if (!release) {
      return undefined;
    }

    const started = Date.now();
    const args = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      ...inputArgs(this.source.url(0)),
      '-frames:v', '1', '-an',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '3',
      'pipe:1',
    ];

    const lastError: string[] = [];
    try {
      const jpeg = await new Promise<Buffer | undefined>((resolve) => {
        const child = spawn(this.config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
        const chunks: Buffer[] = [];
        abort = () => void terminate(child, 1000);
        this.abortGrab = () => {
          aborted = true;
          abort();
        };
        const timer = setTimeout(() => {
          timedOut = true;
          void terminate(child, 1000);
        }, GRAB_TIMEOUT_MS);

        child.stdout.on('data', (c: Buffer) => chunks.push(c));
        onLines(child.stderr, (raw) => {
          const line = redact(raw);
          lastError.splice(0, lastError.length, line);
          this.log.debug(`[${this.label}] snapshot ffmpeg: ${line}`);
        });
        child.on('error', (err) => this.log.error(`[${this.label}] snapshot ffmpeg failed to start: ${err.message}`));
        child.on('close', (code) => {
          clearTimeout(timer);
          const out = Buffer.concat(chunks);
          resolve(code === 0 && out.length > 2 && out[0] === 0xff && out[1] === 0xd8 ? out : undefined);
        });
      });

      if (jpeg) {
        this.update(jpeg);
        this.log.debug(`[${this.label}] snapshot refreshed (${jpeg.length} bytes, ${Date.now() - started} ms)`);
        if (this.failures > 0) {
          this.log.info(`[${this.label}] snapshots working again after ${this.failures} failed attempt(s)`);
          this.failures = 0;
        }
      } else if (!aborted && !this.stopped) {
        // Warn once per run of failures so a long outage doesn't flood the log.
        const why = timedOut ? `timed out after ${GRAB_TIMEOUT_MS / 1000}s` : (lastError[0] ?? 'no image returned');
        const msg = `[${this.label}] snapshot failed: ${why}`;
        if (this.failures++ === 0) {
          this.log.warn(msg);
        } else {
          this.log.debug(msg);
        }
      }
      return jpeg;
    } finally {
      this.abortGrab = () => {};
      release();
    }
  }

  /** Resolves with the next new picture, or undefined after `timeoutMs` or once `giveUp()` says none is coming. */
  private waitForUpdate(timeoutMs: number, giveUp: () => boolean = () => false): Promise<Buffer | undefined> {
    const since = this.at;
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const tick = setInterval(() => {
        if (this.at > since && this.image) {
          clearInterval(tick);
          resolve(this.image);
        } else if (Date.now() >= deadline || giveUp()) {
          clearInterval(tick);
          resolve(undefined);
        }
      }, 200);
    });
  }
}
