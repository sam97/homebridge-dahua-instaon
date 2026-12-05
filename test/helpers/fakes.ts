import { EventEmitter } from 'node:events';

import type { ListenOptions, SupervisorOptions, SupervisorState } from 'dahua-instaon-p2p';
import type { Logging } from 'homebridge';

import type { SupervisorLike } from '../../src/tunnel/tunnel.js';

export interface LogLine {
  level: 'info' | 'warn' | 'error' | 'debug';
  msg: string;
}

/** A Homebridge logger that keeps what it was given. */
export function fakeLog(): Logging & { lines: LogLine[] } {
  const lines: LogLine[] = [];
  const at = (level: LogLine['level']) => (msg: string) => void lines.push({ level, msg });
  return Object.assign(at('info'), {
    lines,
    prefix: 'test',
    info: at('info'),
    success: at('info'),
    warn: at('warn'),
    error: at('error'),
    debug: at('debug'),
    log: (_level: string, msg: string) => void lines.push({ level: 'info', msg }),
  }) as unknown as Logging & { lines: LogLine[] };
}

/** Stands in for the library's Supervisor: the test drives its state and events. */
export class FakeSupervisor extends EventEmitter implements SupervisorLike {
  state: SupervisorState = 'idle';
  listenError?: Error;
  listened?: ListenOptions;
  stoppedWith?: string;

  constructor(readonly opts: SupervisorOptions) {
    super();
  }

  get ready(): boolean {
    return this.state === 'ready';
  }

  readonly current = null;

  connected: number[] = [];

  async connect(port = 554): Promise<never> {
    this.connected.push(port);
    throw new Error('the fake supervisor has no device');
  }

  start(): void {}

  async stop(reason?: string): Promise<void> {
    this.stoppedWith = reason ?? '';
    this.set('stopped', reason);
  }

  async waitReady(timeoutMs = 0): Promise<boolean> {
    if (this.ready) {
      return true;
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      this.once('ready', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async listen(o: ListenOptions): Promise<number> {
    if (this.listenError) {
      throw this.listenError;
    }
    this.listened = o;
    return o.port || 40123;
  }

  set(state: SupervisorState, detail?: string): void {
    this.state = state;
    this.emit('state', state, detail);
    if (state === 'ready') {
      this.emit('ready');
    }
  }
}
