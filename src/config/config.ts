import os from 'node:os';
import path from 'node:path';

import type { PlatformConfig } from 'homebridge';

export type Encoder = 'libx264' | 'h264_vaapi' | 'h264_v4l2m2m';
export type Profile = 'instaon' | 'easy4ip';
export type Mode = 'auto' | 'direct' | 'relay';

export interface CameraConfig {
  name: string;
  channel: number;
  /** An RTSP or HTTP URL to use instead of the DVR (e.g. a restreamer). */
  source?: string;
}

export interface PluginConfig {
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
  /** Optional folder with instaon-client.json and rtsp-auth.json, for blank credential fields. */
  secretsDir: string;
  ffmpegPath: string;
  encoder: Encoder;
  vaapiDevice: string;
  /** Local port for the tunnel's RTSP (127.0.0.1 only). 0 picks a free one. */
  tunnelPort: number;
  maxBitrate: number;
  minBitrate: number;
  hdLive: boolean;
  hdMinWidth: number;
  hdMinBitrate: number;
  snapshotMaxAge: number;
  snapshotRefreshInterval: number;
  debugTunnel: boolean;
  debugFfmpeg: boolean;
  cameras: CameraConfig[];
  /** Settings from homebridge-instaon that no longer do anything. */
  retired: string[];
}

const RETIRED = ['pythonPath', 'tunnelScript', 'recycleHours'];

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

/** Normalises the raw platform block, so the rest of the plugin never sees undefined. */
export function parseConfig(raw: PlatformConfig, bundledFfmpeg?: string): PluginConfig {
  const cameras: CameraConfig[] = Array.isArray(raw.cameras)
    ? raw.cameras
      .filter((c: Partial<CameraConfig>) => c && Number.isInteger(Number(c.channel)) && Number(c.channel) >= 1)
      .map((c: Partial<CameraConfig>) => ({
        name: str(c.name) || `Camera ${c.channel}`,
        channel: Number(c.channel),
        ...(str(c.source) ? { source: str(c.source) } : {}),
      }))
    : [];
  const encoder = oneOf<Encoder>(raw.encoder, ['libx264', 'h264_vaapi', 'h264_v4l2m2m'], 'libx264');

  return {
    name: str(raw.name) || 'InstaOn DVR',
    serial: str(raw.serial),
    profile: oneOf<Profile>(raw.profile, ['instaon', 'easy4ip'], 'instaon'),
    mode: oneOf<Mode>(raw.mode, ['auto', 'direct', 'relay'], 'auto'),
    username: str(raw.username),
    password: typeof raw.password === 'string' ? raw.password : '',
    clientUsername: str(raw.clientUsername),
    clientUserkey: str(raw.clientUserkey),
    secretsDir: str(raw.secretsDir) ? expandHome(str(raw.secretsDir)) : '',
    ffmpegPath: resolveFfmpeg(str(raw.ffmpegPath), encoder, bundledFfmpeg),
    encoder,
    vaapiDevice: str(raw.vaapiDevice) || '/dev/dri/renderD128',
    tunnelPort: num(raw.tunnelPort, 0, 0, 65535),
    maxBitrate: num(raw.maxBitrate, 2500, 100, 8000),
    minBitrate: num(raw.minBitrate, 600, 0, 8000),
    hdLive: raw.hdLive !== false,
    hdMinWidth: num(raw.hdMinWidth, 1280, 320, 1920),
    hdMinBitrate: num(raw.hdMinBitrate, 1500, 0, 8000),
    snapshotMaxAge: num(raw.snapshotMaxAge, 30, 5, 3600),
    snapshotRefreshInterval: num(raw.snapshotRefreshInterval, 300, 0, 86400),
    debugTunnel: Boolean(raw.debugTunnel),
    debugFfmpeg: Boolean(raw.debugFfmpeg),
    cameras,
    retired: RETIRED.filter((k) => raw[k] !== undefined),
  };
}

/** True when at least one camera is reached through the DVR (not a `source` URL). */
export function usesDvr(config: PluginConfig): boolean {
  return config.cameras.some((c) => !c.source);
}
