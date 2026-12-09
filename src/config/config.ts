import os from 'node:os';
import path from 'node:path';

import type { PlatformConfig } from 'homebridge';

export type Encoder = 'libx264' | 'h264_vaapi' | 'h264_v4l2m2m';
export type Profile = 'instaon' | 'easy4ip';
export type Mode = 'auto' | 'direct' | 'relay';
/** 'all': every camera the DVR has, found at startup. 'pick': only the `cameras` list. */
export type CameraMode = 'all' | 'pick';
/** How live-view sound is encoded for HomeKit: 'auto' picks what the FFmpeg in use can do. */
export type AudioCodecChoice = 'auto' | 'aac-eld' | 'opus';

export interface CameraConfig {
  name: string;
  channel: number;
  /** An RTSP or HTTP URL to use instead of the DVR (e.g. a restreamer). */
  source?: string;
}

/** One DVR: its cloud, login and cameras. Each gets its own P2P session. */
export interface DvrConfig {
  /** Shown in the log: "DVR" with one DVR, else its name or "DVR 2"... */
  name: string;
  serial: string;
  profile: Profile;
  mode: Mode;
  /** Device login (RTSP and channel authentication). */
  username: string;
  password: string;
  /** InstaOn client identity, supplied by the user. */
  clientUsername: string;
  clientUserkey: string;
  /** Local port for the tunnel's RTSP (127.0.0.1 only). 0 picks a free one. */
  tunnelPort: number;
  cameraMode: CameraMode;
  /** In 'pick' mode, the cameras to show. Ignored in 'all' mode. */
  cameras: CameraConfig[];
}

export interface PluginConfig {
  name: string;
  /**
   * The DVRs, from `dvrs`. A config from 0.1 or 0.2 has its one DVR at the top level of the
   * block instead; that is read when `dvrs` is empty (the settings page moves it into `dvrs`).
   */
  dvrs: DvrConfig[];
  ffmpegPath: string;
  encoder: Encoder;
  vaapiDevice: string;
  maxBitrate: number;
  minBitrate: number;
  hdLive: boolean;
  hdMinWidth: number;
  hdMinBitrate: number;
  /** Send the cameras' sound in live view. */
  audio: boolean;
  audioCodec: AudioCodecChoice;
  /** Fixed boost in dB (0-30) for quiet microphones. */
  audioGain: number;
  snapshotMaxAge: number;
  snapshotRefreshInterval: number;
  debugTunnel: boolean;
  debugFfmpeg: boolean;
  /** Settings that no longer do anything: from homebridge-instaon, or a top-level DVR beside `dvrs`. */
  retired: string[];
}

/** Settings from homebridge-instaon that this plugin doesn't read (credentials now live in the settings). */
const RETIRED = ['pythonPath', 'tunnelScript', 'recycleHours', 'secretsDir'];

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * Picks the FFmpeg binary: the configured one, else the system's for VAAPI (the bundled
 * ffmpeg-for-homebridge build has no VAAPI encoder), else the bundled one if installed.
 */
export function resolveFfmpeg(configured: string, encoder: Encoder, bundled: string | undefined): string {
  if (configured) {
    return expandHome(configured);
  }
  if (encoder === 'h264_vaapi') {
    return 'ffmpeg';
  }
  return bundled ?? 'ffmpeg';
}

function parseCameras(value: unknown): CameraConfig[] {
  return Array.isArray(value)
    ? value
      .filter((c: Partial<CameraConfig>) => c && Number.isInteger(Number(c.channel)) && Number(c.channel) >= 1)
      .map((c: Partial<CameraConfig>) => ({
        name: str(c.name) || `Camera ${c.channel}`,
        channel: Number(c.channel),
        ...(str(c.source) ? { source: str(c.source) } : {}),
      }))
    : [];
}

/**
 * One DVR's settings from `d`. The InstaOn client identity belongs to the app, not to a DVR, so
 * a DVR in `dvrs` without its own uses the one at the top level.
 */
function parseDvr(d: Record<string, unknown>, top: Record<string, unknown>, name: unknown): DvrConfig {
  const cameras = parseCameras(d.cameras);
  return {
    name: str(name),
    serial: str(d.serial),
    profile: oneOf<Profile>(d.profile, ['instaon', 'easy4ip'], 'instaon'),
    mode: oneOf<Mode>(d.mode, ['auto', 'direct', 'relay'], 'auto'),
    username: str(d.username),
    password: typeof d.password === 'string' ? d.password : '',
    clientUsername: str(d.clientUsername) || str(top.clientUsername),
    clientUserkey: str(d.clientUserkey) || str(top.clientUserkey),
    tunnelPort: num(d.tunnelPort, 0, 0, 65535),
    // A config that lists cameras (including every config written before cameraMode existed)
    // keeps exactly those; a new one gets every camera on the DVR.
    cameraMode: oneOf<CameraMode>(d.cameraMode, ['all', 'pick'], cameras.length ? 'pick' : 'all'),
    cameras,
  };
}

/** A DVR's settings at the top level of the block, as in configs from 0.1 and 0.2. */
const TOP_LEVEL_DVR = ['serial', 'profile', 'mode', 'username', 'password', 'tunnelPort', 'cameraMode', 'cameras', 'dvrName'];

function dvrList(raw: PlatformConfig): Record<string, unknown>[] {
  return Array.isArray(raw.dvrs)
    ? raw.dvrs.filter((d: unknown): d is Record<string, unknown> => typeof d === 'object' && d !== null && !Array.isArray(d))
    : [];
}

/**
 * The DVRs in `dvrs`; without any, the one at the top level (configs from 0.1 and 0.2). With
 * DVRs in `dvrs`, top-level DVR settings are left over from before and ignored: the Homebridge
 * UI keeps keys a settings page removes, so they can linger after the move into `dvrs`.
 */
function parseDvrs(raw: PlatformConfig): DvrConfig[] {
  const listed = dvrList(raw);
  const dvrs = listed.length
    ? listed.map((d) => parseDvr(d, raw, d.name))
    : [parseDvr(raw, raw, raw.dvrName)];
  dvrs.forEach((d, i) => {
    d.name ||= dvrs.length === 1 ? 'DVR' : `DVR ${i + 1}`;
  });
  return dvrs;
}

/** Normalises the raw platform block, so the rest of the plugin never sees undefined. */
export function parseConfig(raw: PlatformConfig, bundledFfmpeg?: string): PluginConfig {
  const encoder = oneOf<Encoder>(raw.encoder, ['libx264', 'h264_vaapi', 'h264_v4l2m2m'], 'libx264');

  return {
    name: str(raw.name) || 'InstaOn DVR',
    dvrs: parseDvrs(raw),
    ffmpegPath: resolveFfmpeg(str(raw.ffmpegPath), encoder, bundledFfmpeg),
    encoder,
    vaapiDevice: str(raw.vaapiDevice) || '/dev/dri/renderD128',
    maxBitrate: num(raw.maxBitrate, 2500, 100, 8000),
    minBitrate: num(raw.minBitrate, 600, 0, 8000),
    hdLive: raw.hdLive !== false,
    hdMinWidth: num(raw.hdMinWidth, 1280, 320, 1920),
    hdMinBitrate: num(raw.hdMinBitrate, 1500, 0, 8000),
    audio: raw.audio === true,
    audioCodec: oneOf<AudioCodecChoice>(raw.audioCodec, ['auto', 'aac-eld', 'opus'], 'auto'),
    audioGain: num(raw.audioGain, 0, 0, 30),
    snapshotMaxAge: num(raw.snapshotMaxAge, 30, 5, 3600),
    snapshotRefreshInterval: num(raw.snapshotRefreshInterval, 300, 0, 86400),
    debugTunnel: Boolean(raw.debugTunnel),
    debugFfmpeg: Boolean(raw.debugFfmpeg),
    retired: [
      ...RETIRED.filter((k) => raw[k] !== undefined),
      ...(dvrList(raw).length ? TOP_LEVEL_DVR.filter((k) => raw[k] !== undefined) : []),
    ],
  };
}

/** True when the DVR is used: every camera in 'all' mode, else any camera without a `source` URL. */
export function usesDvr(dvr: DvrConfig): boolean {
  return dvr.cameraMode === 'all' || dvr.cameras.some((c) => !c.source);
}
