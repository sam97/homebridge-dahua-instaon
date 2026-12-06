import assert from 'node:assert/strict';
import { test } from 'node:test';

import { redact } from '../../src/camera/process.js';
import { JpegSplitter } from '../../src/camera/snapshot.js';
import { DvrSource, inputArgs, UrlSource } from '../../src/camera/source.js';
import { encoderArgs } from '../../src/camera/streamingDelegate.js';
import type { LibraryTunnel } from '../../src/tunnel/tunnel.js';

const jpeg = (body: number[]) => Buffer.from([0xff, 0xd8, ...body, 0xff, 0xd9]);

test('JPEGs are split out of an MJPEG stream, across chunk boundaries', () => {
  const got: Buffer[] = [];
  const s = new JpegSplitter((j) => got.push(j));
  const a = jpeg([1, 2, 3]);
  const b = jpeg([4, 5]);
  const stream = Buffer.concat([Buffer.from([9, 9]), a, b]);
  s.push(stream.subarray(0, 6));
  s.push(stream.subarray(6));
  assert.deepEqual(got, [a, b]);
});

test('URLs are redacted in logs', () => {
  assert.equal(
    redact('Error opening rtsp://admin:p%40ss@127.0.0.1:18600/cam and http://u:p@host/x'),
    'Error opening rtsp://***@127.0.0.1:18600/cam and http://***@host/x',
  );
  assert.equal(redact('rtsp://127.0.0.1/cam'), 'rtsp://127.0.0.1/cam');
});

test("a DVR source points FFmpeg at the tunnel's local port, login encoded", () => {
  const tunnel = { port: 18600, ready: true, state: 'ready' } as unknown as LibraryTunnel;
  const src = new DvrSource(tunnel, { username: 'admin', password: 'p@ss:w/rd' }, 5);
  assert.equal(src.url(1), 'rtsp://admin:p%40ss%3Aw%2Frd@127.0.0.1:18600/cam/realmonitor?channel=5&subtype=1');
  assert.equal(src.url(0).endsWith('channel=5&subtype=0'), true);
  assert.equal(src.squeezedSub, true);
});

test('a URL source is always ready and used as is', async () => {
  const src = new UrlSource('rtsp://nvr.local/live');
  assert.equal(src.url(), 'rtsp://nvr.local/live');
  assert.equal(await src.waitReady(), true);
  assert.equal(src.squeezedSub, false);
});

test('encoder arguments for each encoder', () => {
  const t = { width: 1280, height: 720, profile: 'baseline', level: '3.1' };
  const x264 = encoderArgs('libx264', t);
  assert.deepEqual(x264.slice(0, 4), ['-vf', 'scale=1280:720,setsar=1', '-c:v', 'libx264']);
  assert.ok(x264.includes('baseline'));
  const vaapi = encoderArgs('h264_vaapi', t);
  assert.ok(vaapi.includes('scale_vaapi=w=1280:h=720') || vaapi.some((a) => a.includes('scale_vaapi=w=1280:h=720')));
  assert.ok(vaapi.includes('constrained_baseline'));
  const pi = encoderArgs('h264_v4l2m2m', t);
  assert.ok(pi.includes('h264_v4l2m2m'));
  assert.ok(!pi.includes('-profile:v'), 'v4l2m2m takes no profile option');
});

test('a camera added while the tunnel is up hears "ready" at once, and again on each reconnect', async () => {
  const { EventEmitter } = await import('node:events');
  const tunnel = Object.assign(new EventEmitter(), { ready: true, port: 1 }) as unknown as LibraryTunnel;
  const src = new DvrSource(tunnel, { username: 'admin', password: 'x' }, 1);
  let calls = 0;
  src.onReady(() => calls++);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  (tunnel as unknown as InstanceType<typeof EventEmitter>).emit('ready');
  assert.equal(calls, 2);
});

test('FFmpeg gets the RTSP transport option for RTSP sources only', () => {
  assert.deepEqual(inputArgs('rtsp://u:p@127.0.0.1:1554/x'), ['-rtsp_transport', 'tcp', '-i', 'rtsp://u:p@127.0.0.1:1554/x']);
  assert.deepEqual(inputArgs('http://127.0.0.1/cam.jpg'), ['-i', 'http://127.0.0.1/cam.jpg']);
});
