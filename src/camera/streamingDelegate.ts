import { spawn, type ChildProcess } from 'node:child_process';
import dgram from 'node:dgram';

import type {
  API,
  CameraController,
  CameraStreamingDelegate as HapStreamingDelegate,
  CameraStreamingOptions,
  HAP,
  Logging,
  PrepareStreamCallback,
  PrepareStreamRequest,
  SnapshotRequest,
  SnapshotRequestCallback,
  StartStreamRequest,
  StreamingRequest,
  StreamRequestCallback,
} from 'homebridge';

import type { Encoder, PluginConfig } from '../config/config.js';
import type { TunnelLease } from '../tunnel/lease.js';
import { audioOutputArgs, missingAudio, type LiveAudioCodec } from './audio.js';
import { onLines, redact, terminate } from './process.js';
import { JpegSplitter, type SnapshotCache } from './snapshot.js';
import type { StreamSource } from './source.js';

// Both DVR streams carry a 16:9 picture: main is 2560x1440, the substream squeezes it into
// 720x576 (non-square pixels, no SAR flag). Output is always 16:9 square-pixel, capped here.
const SD_MAX_WIDTH = 1024;
const HD_MAX_WIDTH = 1920;
const KEYFRAME_EVERY_S = 2;
const RTCP_TIMEOUT_MS = 30_000;
const LIVE_SNAPSHOT_EVERY_S = 5;

/** Round to the nearest even number (H.264 4:2:0 needs even dimensions). */
function even(n: number): number {
  return Math.max(2, 2 * Math.round(n / 2));
}

export interface EncodeTarget {
  width: number;
  height: number;
  /** H.264 profile HomeKit asked for: baseline, main or high. */
  profile: string;
  /** H.264 level, e.g. 3.1. */
  level: string;
}

/** FFmpeg filter and encoder arguments for each supported H.264 encoder. */
export function encoderArgs(encoder: Encoder, t: EncodeTarget): string[] {
  switch (encoder) {
  case 'h264_vaapi':
    return [
      // Scaling on the GPU saves ~20% of a core on the 2560x1440 main stream.
      '-vf', `format=nv12,hwupload,scale_vaapi=w=${t.width}:h=${t.height}`,
      '-c:v', 'h264_vaapi',
      '-profile:v', t.profile === 'baseline' ? 'constrained_baseline' : t.profile,
      '-rc_mode', 'CBR', '-bf', '0',
    ];
  case 'h264_v4l2m2m':
    // Raspberry Pi's hardware encoder. It takes no profile or level options.
    return [
      '-vf', `scale=${t.width}:${t.height},setsar=1`,
      '-pix_fmt', 'yuv420p',
      '-c:v', 'h264_v4l2m2m',
    ];
  default:
    return [
      '-vf', `scale=${t.width}:${t.height},setsar=1`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-pix_fmt', 'yuv420p',
      '-profile:v', t.profile, '-level:v', t.level,
      '-sc_threshold', '0',
    ];
  }
}

interface PendingSession {
  address: string;
  videoPort: number;
  srtp: string;
  ssrc: number;
  audioPort: number;
  audioSrtp: string;
  audioSsrc: number;
  socket: dgram.Socket;
}

interface StreamPlan {
  hd: boolean;
  width: number;
  height: number;
  bitrate: number;
}

interface ActiveSession {
  ffmpeg: ChildProcess;
  socket: dgram.Socket;
  release: () => void;
  watchdog: NodeJS.Timeout;
  lastRtcp: number;
  stopping: boolean;
}

export class CameraStreamingDelegate implements HapStreamingDelegate {
  controller?: CameraController;

  private readonly hap: HAP;
  private readonly pending = new Map<string, PendingSession>();
  private readonly sessions = new Map<string, ActiveSession>();
  /** Streams (0 main, 1 sub) found to have no audio track; live view skips sound for them. */
  private readonly silentStreams = new Set<number>();

  constructor(
    api: API,
    private readonly log: Logging,
    private readonly label: string,
    private readonly config: PluginConfig,
    private readonly source: StreamSource,
    private readonly lease: TunnelLease,
    private readonly snapshots: SnapshotCache,
    /** The codec for live-view sound, or null for none (sound off, or FFmpeg can't encode it). */
    private readonly liveAudio: LiveAudioCodec | null = null,
  ) {
    this.hap = api.hap;
  }

  streamingOptions(): CameraStreamingOptions {
    const hap = this.hap;
    return {
      supportedCryptoSuites: [hap.SRTPCryptoSuites.AES_CM_128_HMAC_SHA1_80],
      video: {
        resolutions: [
          [320, 180, 30], [320, 240, 15], [320, 240, 30], [480, 270, 30], [480, 360, 30],
          [640, 360, 30], [640, 480, 30], [1280, 720, 30], [1280, 960, 30], [1920, 1080, 30],
        ],
        codec: {
          profiles: [hap.H264Profile.BASELINE, hap.H264Profile.MAIN, hap.H264Profile.HIGH],
          levels: [hap.H264Level.LEVEL3_1, hap.H264Level.LEVEL3_2, hap.H264Level.LEVEL4_0],
        },
      },
      // iOS rejects a camera whose audio configuration lists no codec ("No Response"), so with
      // sound off AAC-ELD is still declared, and nothing is sent.
      audio: {
        twoWayAudio: false,
        codecs: [this.liveAudio === 'opus'
          ? {
            type: hap.AudioStreamingCodecType.OPUS,
            samplerate: [hap.AudioStreamingSamplerate.KHZ_16, hap.AudioStreamingSamplerate.KHZ_24],
          }
          : { type: hap.AudioStreamingCodecType.AAC_ELD, samplerate: hap.AudioStreamingSamplerate.KHZ_16 }],
      },
    };
  }

  handleSnapshotRequest(request: SnapshotRequest, callback: SnapshotRequestCallback): void {
    this.snapshots.get().then(
      (jpeg) => callback(undefined, jpeg),
      (err: Error) => {
        this.log.debug(`[${this.label}] snapshot unavailable: ${err.message}`);
        callback(err);
      },
    );
  }

  prepareStream(request: PrepareStreamRequest, callback: PrepareStreamCallback): void {
    const socket = dgram.createSocket(request.addressVersion === 'ipv6' ? 'udp6' : 'udp4');
    socket.on('error', (err) => this.log.debug(`[${this.label}] return socket: ${err.message}`));
    socket.bind(0, () => {
      const ssrc = this.hap.CameraController.generateSynchronisationSource();
      const audioSsrc = this.hap.CameraController.generateSynchronisationSource();
      this.pending.set(request.sessionID, {
        address: request.targetAddress,
        videoPort: request.video.port,
        srtp: Buffer.concat([request.video.srtp_key, request.video.srtp_salt]).toString('base64'),
        ssrc,
        audioPort: request.audio.port,
        audioSrtp: Buffer.concat([request.audio.srtp_key, request.audio.srtp_salt]).toString('base64'),
        audioSsrc,
        socket,
      });
      const port = socket.address().port;
      callback(undefined, {
        video: {
          port,
          ssrc,
          srtp_key: request.video.srtp_key,
          srtp_salt: request.video.srtp_salt,
        },
        // The viewer's RTCP for audio lands on the same return socket as for video.
        audio: {
          port,
          ssrc: audioSsrc,
          srtp_key: request.audio.srtp_key,
          srtp_salt: request.audio.srtp_salt,
        },
      });
    });
  }

  handleStreamRequest(request: StreamingRequest, callback: StreamRequestCallback): void {
    switch (request.type) {
    case this.hap.StreamRequestTypes.START:
      void this.startStream(request, callback);
      break;
    case this.hap.StreamRequestTypes.RECONFIGURE:
      // Keep the running encode; reconfigure is rarely worth an RTSP reconnect.
      this.log.debug(`[${this.label}] reconfigure ignored: ${JSON.stringify(request.video)}`);
      callback();
      break;
    case this.hap.StreamRequestTypes.STOP:
      void this.stopStream(request.sessionID).then(() => callback());
      break;
    }
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stopStream(id)));
    for (const p of this.pending.values()) {
      p.socket.close();
    }
    this.pending.clear();
  }

  /**
   * HAP waits for the START callback before answering iOS, and Homebridge flags any handler slower
   * than ~3 s. Waiting for the tunnel, the lease and the first frame can take 3-10 s, so the
   * request is accepted at once and the stream is prepared afterwards; iOS shows its spinner until
   * video arrives. A failure after that point ends the session with forceStopStreamingSession.
   */
  private async startStream(request: StartStreamRequest, callback: StreamRequestCallback): Promise<void> {
    const id = request.sessionID;
    const pending = this.pending.get(id);
    if (!pending) {
      callback(new Error('unknown session'));
      return;
    }
    callback();

    // stopStream() removes the pending entry, so a STOP that arrives while we wait cancels us.
    const cancelled = () => this.pending.get(id) !== pending;
    const fail = (msg: string) => {
      if (cancelled()) {
        return;
      }
      this.log.warn(`[${this.label}] cannot start live view: ${msg}`);
      this.forceStop(id);
    };

    if (!this.source.ready && !(await this.source.waitReady(8000))) {
      fail(`tunnel is ${this.source.state}, not ready`);
      return;
    }
    if (cancelled()) {
      return;
    }

    let release: () => void;
    try {
      release = await this.lease.acquireLive(() => void this.stopStream(id));
    } catch (err) {
      fail((err as Error).message);
      return;
    }
    if (cancelled()) {
      release();
      return;
    }
    this.pending.delete(id);

    const plan = this.planStream(request);
    const v = request.video;
    const stream = plan.hd ? 0 : 1;
    const withSound = this.liveAudio !== null && !this.silentStreams.has(stream);
    this.log.info(`[${this.label}] starting live view: requested ${v.width}x${v.height}@${v.fps} ${v.max_bit_rate}kbps, ` +
      `sending ${plan.width}x${plan.height} ${plan.bitrate}kbps from the ${plan.hd ? 'main' : 'sub'} stream via ${this.config.encoder}` +
      (withSound ? `, with sound (${this.liveAudio === 'opus' ? 'Opus' : 'AAC-ELD'})` : ''));

    const session: ActiveSession = {
      ffmpeg: undefined as unknown as ChildProcess,
      socket: pending.socket,
      release,
      lastRtcp: Date.now(),
      stopping: false,
      watchdog: setInterval(() => {
        if (Date.now() - session.lastRtcp > RTCP_TIMEOUT_MS) {
          this.log.info(`[${this.label}] no RTCP from the viewer for ${RTCP_TIMEOUT_MS / 1000}s - stopping live view`);
          this.forceStop(id);
        }
      }, 5000),
    };
    this.sessions.set(id, session);
    pending.socket.on('message', () => {
      session.lastRtcp = Date.now();
    });
    const splitter = new JpegSplitter((jpeg) => this.snapshots.update(jpeg));

    const launch = (sound: boolean) => {
      const args = this.ffmpegArgs(request, pending, plan, sound);
      this.log.debug(`[${this.label}] ffmpeg ${redact(args.join(' '))}`);
      const ffmpeg = spawn(this.config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      session.ffmpeg = ffmpeg;

      let streaming = false;
      ffmpeg.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));

      const recent: string[] = [];
      let statLines = 0;
      onLines(ffmpeg.stderr, (raw) => {
        const line = redact(raw);
        if (line.startsWith('frame=')) {
          if (!streaming && !/^frame=\s*0\s/.test(line)) {
            streaming = true;
            this.log.info(`[${this.label}] live view streaming`);
          }
          if (this.config.debugFfmpeg && ++statLines % 5 === 1) {
            this.log.info(`[${this.label}] ${line.trim()}`);
          }
          return;
        }
        recent.push(line);
        if (recent.length > 10) {
          recent.shift();
        }
        if (this.config.debugFfmpeg) {
          this.log.info(`[${this.label}] ffmpeg: ${line}`);
        } else {
          this.log.debug(`[${this.label}] ffmpeg: ${line}`);
        }
      });

      ffmpeg.on('error', (err) => this.log.error(`[${this.label}] ffmpeg failed to start (${this.config.ffmpegPath}): ${err.message}`));
      ffmpeg.on('exit', (code, signal) => {
        if (session.stopping || session.ffmpeg !== ffmpeg) {
          return;
        }
        if (sound && missingAudio(recent)) {
          // Learnt once per stream; the viewer still gets the picture, just later by a moment.
          this.silentStreams.add(stream);
          this.log.info(`[${this.label}] the ${plan.hd ? 'main' : 'sub'} stream has no sound, so live view continues without it ` +
            '(turn on audio for this channel in the DVR\'s encode settings, main and sub stream, then restart Homebridge)');
          launch(false);
          return;
        }
        this.log.warn(`[${this.label}] live ffmpeg exited unexpectedly (code ${code}, signal ${signal})` +
          (recent.length ? `: ${recent.slice(-3).join(' | ')}` : ''));
        this.forceStop(id);
      });
    };
    launch(withSound);
  }

  private forceStop(id: string): void {
    void this.stopStream(id);
    try {
      this.controller?.forceStopStreamingSession(id);
    } catch {
      // Session may already be gone on the HAP side.
    }
  }

  private async stopStream(id: string): Promise<void> {
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      pending.socket.close();
    }
    const session = this.sessions.get(id);
    if (!session) {
      return;
    }
    this.sessions.delete(id);
    session.stopping = true;
    clearInterval(session.watchdog);
    try {
      session.socket.close();
    } catch {
      // already closed
    }
    await terminate(session.ffmpeg, 2000);
    session.release();
    this.log.info(`[${this.label}] live view stopped`);
  }

  /**
   * Pick the source stream, output size and bitrate for a HomeKit request.
   * Large requests (full screen, usually on Wi-Fi) decode the 2560x1440 main stream; small ones
   * (tiles, remote viewing) use the cheap substream. HomeKit's bitrate is a hint and tends to be
   * very low, so requests 640 wide or more get a floor.
   */
  private planStream(request: StartStreamRequest): StreamPlan {
    const v = request.video;
    const c = this.config;
    const hd = c.hdLive && v.width >= c.hdMinWidth;
    // Largest 16:9 frame inside the requested box, never beyond what the source can fill.
    const width = even(Math.min(v.width, (v.height * 16) / 9, hd ? HD_MAX_WIDTH : SD_MAX_WIDTH));
    const height = even((width * 9) / 16);
    const floor = v.width >= 640 ? (hd ? c.hdMinBitrate : c.minBitrate) : 0;
    const bitrate = Math.min(Math.max(v.max_bit_rate, floor), c.maxBitrate);
    return { hd, width, height, bitrate };
  }

  private ffmpegArgs(request: StartStreamRequest, pending: PendingSession, plan: StreamPlan, sound: boolean): string[] {
    const v = request.video;
    const { width, height, bitrate } = plan;

    const hap = this.hap;
    const profile = v.profile === hap.H264Profile.HIGH ? 'high' : v.profile === hap.H264Profile.MAIN ? 'main' : 'baseline';
    const level = v.level === hap.H264Level.LEVEL4_0 ? '4.0' : v.level === hap.H264Level.LEVEL3_2 ? '3.2' : '3.1';

    const input = [
      '-hide_banner', '-nostdin', '-loglevel', 'level+warning', '-stats', '-stats_period', '1',
      ...(this.config.encoder === 'h264_vaapi' ? ['-vaapi_device', this.config.vaapiDevice] : []),
      // Both streams are known HEVC with parameter sets in the SDP; a short probe cuts ~4 s off
      // time-to-first-frame.
      '-analyzeduration', '1000000', '-probesize', '500000',
      '-fflags', '+genpts',
      '-rtsp_transport', 'tcp',
      '-i', this.source.url(plan.hd ? 0 : 1),
    ];

    const encode = encoderArgs(this.config.encoder, { width, height, profile, level });

    const live = [
      '-map', '0:v:0', '-an', '-sn', '-dn',
      ...encode,
      // Pass the DVR's real frame rate through (it sends ~10 fps whatever the SDP claims) instead
      // of duplicating frames up to a constant rate; keyframes go by time, not frame count.
      '-fps_mode', 'vfr',
      '-g', '300', '-force_key_frames', `expr:gte(t,n_forced*${KEYFRAME_EVERY_S})`,
      '-b:v', `${bitrate}k`, '-maxrate', `${bitrate}k`, '-bufsize', `${bitrate * 2}k`,
      '-payload_type', String(v.pt),
      '-ssrc', String(pending.ssrc),
      '-f', 'rtp',
      '-srtp_out_suite', 'AES_CM_128_HMAC_SHA1_80',
      '-srtp_out_params', pending.srtp,
      `srtp://${pending.address}:${pending.videoPort}?rtcpport=${pending.videoPort}&pkt_size=${v.mtu}`,
    ];

    // Second output: a JPEG every few seconds from the same decode feeds the snapshot cache.
    // The DVR's substream is un-squeezed to 16:9 so cached tiles keep the right shape.
    const squeezed = !plan.hd && this.source.squeezedSub;
    const snapshot = [
      '-map', '0:v:0', '-an',
      '-vf', squeezed ? `fps=1/${LIVE_SNAPSHOT_EVERY_S},scale=1024:576,setsar=1` : `fps=1/${LIVE_SNAPSHOT_EVERY_S}`,
      '-fps_mode', 'vfr',
      '-c:v', 'mjpeg', '-q:v', '4',
      '-f', 'image2pipe', 'pipe:1',
    ];

    const a = request.audio;
    const audio = sound && this.liveAudio
      ? audioOutputArgs(this.liveAudio,
        { sampleRateKhz: a.sample_rate, packetTimeMs: a.packet_time, maxBitrateKbps: a.max_bit_rate, payloadType: a.pt },
        { address: pending.address, port: pending.audioPort, ssrc: pending.audioSsrc, srtp: pending.audioSrtp },
        this.config.audioGain)
      : [];

    return [...input, ...live, ...snapshot, ...audio];
  }
}
