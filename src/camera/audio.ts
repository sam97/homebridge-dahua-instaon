import { execFile } from 'node:child_process';

import type { AudioCodecChoice } from '../config/config.js';

/** The two codecs HomeKit plays for camera sound. */
export type LiveAudioCodec = 'aac-eld' | 'opus';

/** Which of them an FFmpeg build can encode: AAC-ELD needs libfdk_aac, Opus needs libopus. */
export interface AudioEncoders {
  aacEld: boolean;
  opus: boolean;
}

/** Reads `ffmpeg -encoders` output. */
export function parseEncoders(list: string): AudioEncoders {
  return {
    aacEld: /^\s*A\S*\s+libfdk_aac\s/m.test(list),
    opus: /^\s*A\S*\s+libopus\s/m.test(list),
  };
}

/** Asks an FFmpeg binary which audio encoders it has. Neither, if it can't be run. */
export function probeAudioEncoders(ffmpegPath: string): Promise<AudioEncoders> {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-hide_banner', '-encoders'], { timeout: 10_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      resolve(err ? { aacEld: false, opus: false } : parseEncoders(stdout));
    });
  });
}

export interface AudioChoice {
  codec: LiveAudioCodec | null;
  /** Why the setting couldn't be followed exactly, for the log. */
  note?: string;
}

/**
 * Picks the live-view codec: AAC-ELD when the FFmpeg in use can encode it (the bundled build can),
 * else Opus (most system builds, including the one used for VAAPI). An explicit choice the FFmpeg
 * can't encode falls back to the other codec.
 */
export function chooseAudioCodec(pref: AudioCodecChoice, enc: AudioEncoders): AudioChoice {
  const can = (c: LiveAudioCodec) => (c === 'aac-eld' ? enc.aacEld : enc.opus);
  const order: LiveAudioCodec[] = pref === 'opus' ? ['opus', 'aac-eld'] : ['aac-eld', 'opus'];
  const codec = order.find(can) ?? null;
  if (!codec) {
    return { codec, note: 'this FFmpeg can encode neither AAC-ELD (libfdk_aac) nor Opus (libopus), so live view has no sound' };
  }
  if (pref !== 'auto' && codec !== pref) {
    return { codec, note: `this FFmpeg can't encode ${pref === 'opus' ? 'Opus (libopus)' : 'AAC-ELD (libfdk_aac)'}, so ${codec === 'opus' ? 'Opus' : 'AAC-ELD'} is used` };
  }
  return { codec };
}

/** What the viewer asked for, from HomeKit's start request (kHz, ms, kbps). */
export interface AudioRequest {
  sampleRateKhz: number;
  packetTimeMs: number;
  maxBitrateKbps: number;
  payloadType: number;
}

export interface AudioTarget {
  address: string;
  port: number;
  ssrc: number;
  /** SRTP key and salt, base64. */
  srtp: string;
}

const OPUS_FRAME_MS = [2.5, 5, 10, 20, 40, 60];

/** FFmpeg output arguments: the camera's sound as SRTP to the viewer, in the codec HomeKit expects. */
export function audioOutputArgs(codec: LiveAudioCodec, req: AudioRequest, target: AudioTarget, gainDb: number): string[] {
  const bitrate = Math.min(64, Math.max(16, req.maxBitrateKbps || 24));
  const encode = codec === 'aac-eld'
    ? [
      '-c:a', 'libfdk_aac', '-profile:a', 'aac_eld', '-flags', '+global_header',
      '-ar', '16000',
      // One ELD frame per packet: 480 samples is 30 ms at 16 kHz, HomeKit's usual packet time.
      ...([480, 512].includes(req.packetTimeMs * 16) ? ['-frame_size', String(req.packetTimeMs * 16)] : []),
    ]
    : [
      '-c:a', 'libopus', '-application', 'lowdelay', '-flags', '+global_header',
      '-ar', String([8, 12, 16, 24].includes(req.sampleRateKhz) ? req.sampleRateKhz * 1000 : 24000),
      '-frame_duration', String(OPUS_FRAME_MS.includes(req.packetTimeMs) ? req.packetTimeMs : 20),
    ];
  return [
    // No '?': a stream without audio must fail here, so the caller can retry without sound.
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    ...(gainDb > 0 ? ['-af', `volume=${gainDb}dB`] : []),
    ...encode,
    '-ac', '1', '-b:a', `${bitrate}k`,
    '-payload_type', String(req.payloadType),
    '-ssrc', String(target.ssrc),
    '-f', 'rtp',
    '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
    '-srtp_out_params', target.srtp,
    `srtp://${target.address}:${target.port}?rtcpport=${target.port}&pkt_size=188`,
  ];
}

/** True when FFmpeg stopped because the camera's stream has no audio track. */
export function missingAudio(lines: string[]): boolean {
  return lines.some((l) => /Stream map '[^']*' matches no streams|does not contain any stream/i.test(l));
}
