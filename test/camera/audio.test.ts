import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { PlatformConfig } from 'homebridge';

import { audioOutputArgs, chooseAudioCodec, missingAudio, parseEncoders } from '../../src/camera/audio.js';
import { parseConfig } from '../../src/config/config.js';

const ENCODERS = `Encoders:
 V..... = Video
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
 A....D libfdk_aac           Fraunhofer FDK AAC (codec aac)
 A....D libopus              libopus Opus (codec opus)
`;

test('encoders: AAC-ELD needs libfdk_aac, Opus needs libopus (not the native encoders)', () => {
  assert.deepEqual(parseEncoders(ENCODERS), { aacEld: true, opus: true });
  assert.deepEqual(parseEncoders(' A....D aac   AAC\n A..X.. opus   Opus\n'), { aacEld: false, opus: false });
});

test('codec choice: AAC-ELD where possible, else Opus; an impossible choice falls back with a note', () => {
  const both = { aacEld: true, opus: true };
  const opusOnly = { aacEld: false, opus: true };
  assert.deepEqual(chooseAudioCodec('auto', both), { codec: 'aac-eld' });
  assert.deepEqual(chooseAudioCodec('auto', opusOnly), { codec: 'opus' });
  assert.deepEqual(chooseAudioCodec('opus', both), { codec: 'opus' });
  const fallback = chooseAudioCodec('aac-eld', opusOnly);
  assert.equal(fallback.codec, 'opus');
  assert.match(fallback.note ?? '', /can't encode AAC-ELD/);
  const none = chooseAudioCodec('auto', { aacEld: false, opus: false });
  assert.equal(none.codec, null);
  assert.match(none.note ?? '', /no sound/);
});

const target = { address: '10.0.0.9', port: 50000, ssrc: 1234, srtp: 'S2V5QW5kU2FsdA==' };

test('AAC-ELD output: 16 kHz mono, one 480-sample frame per 30 ms packet, SRTP to the audio port', () => {
  const args = audioOutputArgs('aac-eld', { sampleRateKhz: 16, packetTimeMs: 30, maxBitrateKbps: 24, payloadType: 110 }, target, 0);
  const s = args.join(' ');
  assert.match(s, /^-map 0:a:0 -vn -sn -dn /, 'a required map, so a stream without audio fails visibly');
  assert.match(s, /-c:a libfdk_aac -profile:a aac_eld -flags \+global_header -ar 16000 -frame_size 480/);
  assert.match(s, /-ac 1 -b:a 24k -payload_type 110 -ssrc 1234 -f rtp/);
  assert.match(s, /-srtp_out_params S2V5QW5kU2FsdA== srtp:\/\/10\.0\.0\.9:50000\?rtcpport=50000&pkt_size=188$/);
  assert.ok(!s.includes('volume='), 'no gain filter at 0 dB');
});

test('Opus output: the requested rate and packet time, the gain as a volume filter', () => {
  const s = audioOutputArgs('opus', { sampleRateKhz: 24, packetTimeMs: 20, maxBitrateKbps: 0, payloadType: 111 }, target, 12).join(' ');
  assert.match(s, /-af volume=12dB -c:a libopus -application lowdelay -flags \+global_header -ar 24000 -frame_duration 20/);
  assert.match(s, /-b:a 24k -payload_type 111/, 'a missing bitrate becomes 24k');
  const odd = audioOutputArgs('opus', { sampleRateKhz: 48, packetTimeMs: 30, maxBitrateKbps: 200, payloadType: 111 }, target, 0).join(' ');
  assert.match(odd, /-ar 24000 -frame_duration 20 -ac 1 -b:a 64k/, 'unsupported values fall back; bitrate capped');
});

test('a stream without audio is recognised from FFmpeg\'s error', () => {
  assert.ok(missingAudio(['[fatal] Stream map \'\' matches no streams.', 'To ignore this, add a trailing \'?\' to the map.']));
  assert.ok(missingAudio(['[error] Output file does not contain any stream']));
  assert.ok(!missingAudio(['[error] Connection refused']));
});

test('settings: sound off by default; codec and gain checked', () => {
  const base = { platform: 'InstaOnDVR', serial: 'ABCDEFGH12345678' } as PlatformConfig;
  const off = parseConfig(base);
  assert.equal(off.audio, false);
  assert.equal(off.audioCodec, 'auto');
  assert.equal(off.audioGain, 0);
  const on = parseConfig({ ...base, audio: true, audioCodec: 'opus', audioGain: 99 });
  assert.deepEqual([on.audio, on.audioCodec, on.audioGain], [true, 'opus', 30]);
  assert.equal(parseConfig({ ...base, audio: 'yes', audioCodec: 'mp3' }).audio, false);
  assert.equal(parseConfig({ ...base, audioCodec: 'mp3' }).audioCodec, 'auto');
});
