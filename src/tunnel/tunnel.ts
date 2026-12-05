import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

import { Supervisor, type ListenOptions, type SupervisorOptions, type SupervisorState, type Tunnel } from 'dahua-instaon-p2p';
import type { Logging } from 'homebridge';

export type TunnelState = 'stopped' | 'starting' | 'ready' | 'backoff';

export interface TunnelSettings {
  serial: string;
  profile: 'instaon' | 'easy4ip';
  mode: 'auto' | 'direct' | 'relay';
  username: string;
  password: string;
  clientUsername: string;
  clientUserkey: string;
  /** Local port (127.0.0.1 only); 0 picks a free one. */
  port: number;
  /** Log the library's protocol messages at info level instead of debug. */
  debug: boolean;
}

/** The part of the library's Supervisor this adapter uses (a fake one in tests). */
export interface SupervisorLike {
  readonly state: SupervisorState;
  readonly ready: boolean;
  /** The open session, if any. */
  readonly current: Tunnel | null;
  // EventEmitter's own listener type, so the real Supervisor fits.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: 'state' | 'ready' | 'down' | 'notice', listener: (...args: any[]) => void): unknown;
  start(): void;
  stop(reason?: string): Promise<void>;
  waitReady(timeoutMs?: number): Promise<boolean>;
  listen(opts: ListenOptions): Promise<number>;
  connect(port?: number, opts?: { timeoutMs?: number }): Promise<Duplex>;
}

const STATES: Record<SupervisorState, TunnelState> = {
  idle: 'starting',
  connecting: 'starting',
  ready: 'ready',
  backoff: 'backoff',
  stopped: 'stopped',
};

/**
 * One P2P session to the DVR, shared by every camera: each RTSP client that connects to
 * 127.0.0.1:<port> gets its own connection inside it. The library's Supervisor reconnects
 * with backoff and keeps the local port open across reconnects.
 * Events: 'ready' when a session is up, 'down' when it is lost.
 */
export class LibraryTunnel extends EventEmitter {
  port = 0;
  private readonly supervisor: SupervisorLike;
  private stopped = false;

  constructor(
    private readonly log: Logging,
    private readonly label: string,
    private readonly settings: TunnelSettings,
    makeSupervisor: (opts: SupervisorOptions) => SupervisorLike = (opts) => new Supervisor(opts),
  ) {
    super();
    this.setMaxListeners(50);
    const debug = (msg: string) => (settings.debug ? log.info(`[${label}] p2p: ${msg}`) : log.debug(`[${label}] p2p: ${msg}`));
    this.supervisor = makeSupervisor({
      serial: settings.serial,
      profile: settings.profile,
      mode: settings.mode,
      client: settings.profile === 'instaon'
        ? { username: settings.clientUsername, userkey: settings.clientUserkey }
        : undefined,
      auth: { username: settings.username, password: settings.password },
      channelAuth: 'auto',
      realms: 'concurrent',
      keepAlive: 'always',
      log: debug,
    });
    this.supervisor.on('state', (state: SupervisorState, detail?: string) => this.onState(state, detail));
    this.supervisor.on('ready', () => this.emit('ready'));
    this.supervisor.on('down', () => this.emit('down'));
    this.supervisor.on('notice', (message: string) => log.warn(`[${label}] ${message}`));
  }

  get state(): TunnelState {
    return STATES[this.supervisor.state];
  }

  get ready(): boolean {
    return this.supervisor.ready;
  }

  /** Opens the local port and starts connecting. Resolves once the port is listening. */
  async start(): Promise<void> {
    this.log.info(`[${this.label}] connecting to the DVR (${this.settings.profile}, ${this.settings.mode} mode)`);
    try {
      this.port = await this.supervisor.listen({ host: '127.0.0.1', port: this.settings.port, targetPort: 554 });
    } catch (err) {
      await this.supervisor.stop();
      throw new Error(`could not open 127.0.0.1:${this.settings.port}: ${(err as Error).message}`, { cause: err });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.supervisor.stop('Homebridge is shutting down');
  }

  /** Resolves true once ready, false on timeout. */
  waitReady(timeoutMs: number): Promise<boolean> {
    return this.supervisor.waitReady(timeoutMs);
  }

  /** A connection to another port on the DVR (e.g. its web API on 80), inside the same session. */
  connect(port: number, timeoutMs = 30_000): Promise<Duplex> {
    return this.supervisor.connect(port, { timeoutMs });
  }

  /** The open session (for one-off RTSP grabs), or null while down. */
  get session(): Tunnel | null {
    return this.supervisor.current;
  }

  private onState(state: SupervisorState, detail?: string): void {
    switch (state) {
    case 'ready':
      this.log.info(`[${this.label}] tunnel ready on 127.0.0.1:${this.port}${detail ? ` (${detail})` : ''}`);
      break;
    case 'backoff':
      this.log.warn(`[${this.label}] tunnel down${detail ? `: ${detail}` : ''}`);
      break;
    case 'stopped':
      if (!this.stopped) {
        // The library gives up only on configuration problems (e.g. keys it was never given,
        // or a login rejected for an hour). Homebridge has to be restarted after fixing them.
        this.log.error(`[${this.label}] tunnel stopped${detail ? `: ${detail}` : ''}. Please fix the configuration and restart Homebridge.`);
      }
      break;
    default:
      if (detail) {
        this.log.debug(`[${this.label}] tunnel ${state}: ${detail}`);
      }
    }
  }
}
