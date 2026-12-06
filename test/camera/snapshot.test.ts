import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import type { PlatformConfig } from 'homebridge';

import { SnapshotCache } from '../../src/camera/snapshot.js';
import type { StreamSource } from '../../src/camera/source.js';
import { parseConfig } from '../../src/config/config.js';
import { TunnelLease } from '../../src/tunnel/lease.js';
import { fakeLog } from '../helpers/fakes.js';

// A stand-in FFmpeg: after a moment, prints a tiny "JPEG" (SOI ... EOI).
const dir = mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
const ffmpeg = path.join(dir, 'ffmpeg');
writeFileSync(ffmpeg, "#!/bin/sh\nsleep 0.3\nprintf '\\377\\330NEW\\377\\331'\n");
chmodSync(ffmpeg, 0o755);
after(() => rmSync(dir, { recursive: true, force: true }));

const OLD = Buffer.from([0xff, 0xd8, 0x4f, 0x4c, 0x44, 0xff, 0xd9]);

function cache(ready: boolean): SnapshotCache {
  const config = parseConfig({ platform: 'InstaOnDVR', ffmpegPath: ffmpeg, snapshotRefreshInterval: 0 } as PlatformConfig);
  const source = {
    ready, state: ready ? 'ready' : 'connecting', squeezedSub: true,
    onReady: () => {}, waitReady: async () => ready, url: () => 'rtsp://127.0.0.1:1/x',
  } as StreamSource;
  return new SnapshotCache(fakeLog(), 'test', config, source, new TunnelLease());
}

test('after a ring, the next snapshot waits for the picture of that moment', async () => {
  const snapshots = cache(true);
  snapshots.update(OLD); // a recent picture, which would otherwise be served from the cache
  snapshots.fresh();
  const jpeg = await snapshots.get();
  assert.equal(jpeg.subarray(2, 5).toString(), 'NEW');
  snapshots.stop();
});

test('after a ring with the camera unreachable, the older picture comes at once', async () => {
  const snapshots = cache(false);
  snapshots.update(OLD);
  snapshots.fresh();
  const started = Date.now();
  assert.deepEqual(await snapshots.get(), OLD);
  assert.ok(Date.now() - started < 1000);
  snapshots.stop();
});
