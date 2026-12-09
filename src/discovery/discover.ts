import { captureKeyframe, openTunnel, type AudioTrack, type Tunnel, type TunnelOptions } from 'dahua-instaon-p2p';

import type { DvrConfig } from '../config/config.js';
import { credentialsOf, missingCredentials } from '../config/credentials.js';
import { readDvr, type ChannelInfo, type Connect, type Login } from './dvrHttp.js';
import { explainConnectError } from './explain.js';
import { keyframeToJpeg } from './thumbnail.js';

export interface DiscoveredChannel extends ChannelInfo {
  /** A small JPEG from the sub stream, as a data: URL. */
  thumbnail?: string;
  /** Why there is no thumbnail. */
  thumbnailError?: string;
  /** The sub stream's sound, e.g. "G.711 µ-law, 8 kHz"; null when it has none; absent when unknown. */
  sound?: string | null;
}

const CODEC_NAMES: Record<string, string> = {
  pcmu: 'G.711 µ-law', pcma: 'G.711 A-law', aac: 'AAC', g726: 'G.726', l16: 'PCM', opus: 'Opus',
};

/** "G.711 µ-law, 8 kHz" for the settings page. */
export function describeSound(track: AudioTrack | null | undefined): string | null {
  if (!track) {
    return null;
  }
  return `${CODEC_NAMES[track.codec] ?? track.encoding}, ${track.sampleRate / 1000} kHz`;
}

export interface DiscoveryResult {
  model: string;
  channels: DiscoveredChannel[];
  /** How the session connected, e.g. "direct". */
  mode: string;
  ms: number;
}

export interface DiscoverOptions {
  thumbnails?: boolean;
  /** Opens the P2P session (the library's openTunnel; a fake one in tests). */
  open?: (opts: TunnelOptions) => Promise<Tunnel>;
  /** Grabs one keyframe (the library's captureKeyframe; a fake one in tests). */
  capture?: typeof captureKeyframe;
  toJpeg?: typeof keyframeToJpeg;
  log?: (msg: string) => void;
}

const THUMBNAILS_AT_ONCE = 3;
const DVR_HTTP_PORT = 80;

/** Runs `fn` over `items`, at most `limit` at a time. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await fn(item);
    }
  }));
}

/**
 * Lists the DVR's channels for the settings page: opens one short P2P session, asks the DVR's
 * HTTP API for the model, channel count, names and (on NVRs) which channels have a camera, takes
 * a sub-stream thumbnail of each of those, and closes the session.
 */
export async function discoverCameras(config: DvrConfig, ffmpegPath: string, o: DiscoverOptions = {}): Promise<DiscoveryResult> {
  const creds = credentialsOf(config);
  const problems = [
    ...(!/^\w{8,}$/.test(config.serial) ? ['the DVR serial number'] : []),
    ...missingCredentials(config, creds),
  ];
  if (problems.length) {
    throw new Error(`Please enter ${problems.join(' and ')} first.`);
  }
  const login: Login = { username: creds.username, password: creds.password };
  const t0 = Date.now();
  const tunnel = await (o.open ?? openTunnel)({
    serial: config.serial,
    profile: config.profile,
    mode: config.mode,
    client: config.profile === 'instaon' ? { username: creds.clientUsername, userkey: creds.clientUserkey } : undefined,
    auth: login,
    channelAuth: 'auto',
    busyRetryMs: 10_000,
    log: o.log,
  }).catch((err: unknown) => {
    throw new Error(explainConnectError(err, config.profile), { cause: err });
  });
  try {
    const connect: Connect = () => tunnel.connect(DVR_HTTP_PORT);
    const { model, channels: found } = await readDvr(connect, login).catch((err: unknown) => {
      throw new Error(explainConnectError(err, config.profile), { cause: err });
    });
    const channels: DiscoveredChannel[] = found;

    if (o.thumbnails !== false) {
      const capture = o.capture ?? captureKeyframe;
      const toJpeg = o.toJpeg ?? keyframeToJpeg;
      await eachLimited(channels.filter((c) => c.enabled !== false), THUMBNAILS_AT_ONCE, async (c) => {
        try {
          const { frame, audio } = await capture(tunnel, {
            user: login.username, pass: login.password, channel: c.channel, subtype: 1, timeoutMs: 8000,
          });
          c.sound = describeSound(audio);
          c.thumbnail = `data:image/jpeg;base64,${(await toJpeg(frame, ffmpegPath)).toString('base64')}`;
        } catch (err) {
          c.thumbnailError = (err as Error).message;
        }
      });
    }
    return { model, channels, mode: tunnel.stats.mode, ms: Date.now() - t0 };
  } finally {
    tunnel.close('discovery done');
  }
}
