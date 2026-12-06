import type { LibraryTunnel } from '../tunnel/tunnel.js';

/** Where a camera's video comes from: the DVR through the tunnel, or a URL of the user's. */
/** FFmpeg's input options for `url`: RTSP over TCP for rtsp(s)://, nothing for an HTTP source. */
export function inputArgs(url: string): string[] {
  return [...(/^rtsps?:\/\//i.test(url) ? ['-rtsp_transport', 'tcp'] : []), '-i', url];
}

export interface StreamSource {
  readonly ready: boolean;
  readonly state: string;
  waitReady(timeoutMs: number): Promise<boolean>;
  /** Calls `listener` each time the source becomes ready. */
  onReady(listener: () => void): void;
  /** The URL FFmpeg opens, credentials included: never log it unredacted. */
  url(subtype: 0 | 1): string;
  /**
   * The DVR's sub stream squeezes a 16:9 picture into 720x576 with no aspect flag, so it is
   * un-squeezed when shown. A source URL is taken as it is.
   */
  readonly squeezedSub: boolean;
}

export interface DeviceLogin {
  username: string;
  password: string;
}

/** A DVR channel, through the shared tunnel's local port. */
export class DvrSource implements StreamSource {
  readonly squeezedSub = true;

  constructor(
    private readonly tunnel: LibraryTunnel,
    private readonly login: DeviceLogin,
    private readonly channel: number,
  ) {}

  get ready(): boolean {
    return this.tunnel.ready;
  }

  get state(): string {
    return this.tunnel.state;
  }

  waitReady(timeoutMs: number): Promise<boolean> {
    return this.tunnel.waitReady(timeoutMs);
  }

  /** On every (re)connect; and once right away if already connected (a camera added later). */
  onReady(listener: () => void): void {
    this.tunnel.on('ready', listener);
    if (this.tunnel.ready) {
      setImmediate(listener);
    }
  }

  url(subtype: 0 | 1): string {
    const user = encodeURIComponent(this.login.username);
    const pass = encodeURIComponent(this.login.password);
    return `rtsp://${user}:${pass}@127.0.0.1:${this.tunnel.port}/cam/realmonitor?channel=${this.channel}&subtype=${subtype}`;
  }
}

/** A URL from the camera's `source` setting, used for every view. */
export class UrlSource implements StreamSource {
  readonly ready = true;
  readonly state = 'ready';
  readonly squeezedSub = false;

  constructor(private readonly source: string) {}

  waitReady(): Promise<boolean> {
    return Promise.resolve(true);
  }

  onReady(listener: () => void): void {
    setImmediate(listener);
  }

  url(): string {
    return this.source;
  }
}
