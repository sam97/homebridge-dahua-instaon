import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import * as hap from '@homebridge/hap-nodejs';
import type { API, PlatformConfig, PrepareStreamRequest, StartStreamRequest } from 'homebridge';

import type { LiveAudioCodec } from '../../src/camera/audio.js';
import type { SnapshotCache } from '../../src/camera/snapshot.js';
import type { StreamSource } from '../../src/camera/source.js';
import { CameraStreamingDelegate } from '../../src/camera/streamingDelegate.js';
import { parseConfig } from '../../src/config/config.js';
import { TunnelLease } from '../../src/tunnel/lease.js';
import { fakeLog } from '../helpers/fakes.js';

// A stand-in FFmpeg: it records its arguments, and fails like FFmpeg 8 does when asked for an
// audio track the stream doesn't have (the "stream" here has none); otherwise it keeps running.
const dir = mkdtempSync(path.join(os.tmpdir(), 'live-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const calls = path.join(dir, 'calls');
const ffmpeg = path.join(dir, 'ffmpeg');
writeFileSync(ffmpeg, `#!/bin/sh
echo "$*" >> "${calls}"
case "$*" in *"-map 0:a:0"*) echo "[fatal] Stream map '' matches no streams." >&2; echo "To ignore this, add a trailing '?' to the map." >&2; exit 234;; esac
exec sleep 30
`);
chmodSync(ffmpeg, 0o755);

const source: StreamSource = {
  ready: true,
  state: 'ready',
  waitReady: async () => true,
  onReady: () => {},
  url: (subtype) => `rtsp://u:p@127.0.0.1:1/cam/realmonitor?channel=1&subtype=${subtype}`,
  squeezedSub: true,
};

function delegate(liveAudio: LiveAudioCodec | null) {
  const log = fakeLog();
  const config = parseConfig({ platform: 'InstaOnDVR', ffmpegPath: ffmpeg, hdLive: false, audio: true } as PlatformConfig);
  const d = new CameraStreamingDelegate({ hap } as unknown as API, log, 'Gate (ch 1)', config, source, new TunnelLease(),
    { update: () => {} } as unknown as SnapshotCache, liveAudio);
  return { d, log };
}

const key = Buffer.alloc(16, 1);
const salt = Buffer.alloc(14, 2);

test('the declared codec follows the sound setting', () => {
  const codecs = (c: LiveAudioCodec | null) => delegate(c).d.streamingOptions().audio?.codecs?.map((x) => x.type);
  assert.deepEqual(codecs('opus'), ['OPUS']);
  assert.deepEqual(codecs('aac-eld'), ['AAC-eld']);
  assert.deepEqual(codecs(null), ['AAC-eld'], 'still declared with sound off: iOS needs a codec');
});

test('live view with sound: a stream without audio is retried once without it, and remembered', async () => {
  const { d, log } = delegate('opus');
  const start = async (sessionID: string) => {
    await new Promise<void>((resolve, reject) => d.prepareStream({
      sessionID, sourceAddress: '127.0.0.1', targetAddress: '127.0.0.1', addressVersion: 'ipv4',
      video: { port: 50000, srtp_key: key, srtp_salt: salt, srtpCryptoSuite: 0 },
      audio: { port: 50002, srtp_key: key, srtp_salt: salt, srtpCryptoSuite: 0 },
    } as PrepareStreamRequest, (err) => (err ? reject(err) : resolve())));
    await new Promise<void>((resolve) => d.handleStreamRequest({
      sessionID, type: hap.StreamRequestTypes.START,
      video: { profile: hap.H264Profile.MAIN, level: hap.H264Level.LEVEL3_1, width: 640, height: 360, fps: 30, pt: 99, ssrc: 1,
        max_bit_rate: 300, rtcp_interval: 0.5, mtu: 1378 },
      audio: { codec: hap.AudioStreamingCodecType.OPUS, channel: 1, bit_rate: 0, sample_rate: 24, packet_time: 20, pt: 110, ssrc: 2,
        max_bit_rate: 24, rtcp_interval: 5, comfort_pt: 13, comfortNoiseEnabled: false },
    } as unknown as StartStreamRequest, () => resolve()));
  };
  const runs = () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []);
  const waitFor = async (n: number) => {
    for (let i = 0; i < 100 && (runs().length < n); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  await start('one');
  await waitFor(2);
  const [first, second] = runs();
  assert.match(first, /-map 0:a:0 -vn -sn -dn -c:a libopus .* -ar 24000 -frame_duration 20 .* -payload_type 110 /);
  assert.match(first, /srtp:\/\/127\.0\.0\.1:50002\?rtcpport=50002&pkt_size=188$/, 'sound goes to the audio port');
  assert.doesNotMatch(second, /0:a:0/, 'restarted without sound');
  assert.match(second, /srtp:\/\/127\.0\.0\.1:50000\?/, 'video still goes to the viewer');
  assert.ok(log.lines.some((l) => l.msg.includes('the sub stream has no sound, so live view continues without it')));
  assert.ok(!log.lines.some((l) => l.level === 'warn'), 'not reported as a failure');

  await d.stopAll();
  await start('two');
  await waitFor(3);
  assert.doesNotMatch(runs()[2], /0:a:0/, 'the next live view skips sound on that stream at once');
  await d.stopAll();
});
