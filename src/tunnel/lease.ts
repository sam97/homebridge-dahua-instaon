export type LeaseKind = 'live' | 'snapshot';
export type Release = () => void;

interface Holder {
  id: number;
  kind: LeaseKind;
  abort: () => void;
  released: Promise<void>;
  release: Release;
}

/**
 * Per-camera use of the shared tunnel. The tunnel can carry many RTSP clients at once, but a
 * camera never needs two: while live view runs, snapshots come from its decode, so a second
 * connection would only double the DVR's upload. This lease serialises one camera's clients:
 *  - a snapshot only runs if the camera is free, otherwise the caller uses its cache;
 *  - a live stream pre-empts a running snapshot (aborts it, waits for it to exit).
 * Cameras with a `source` URL get a lease too, so the rules are the same for every camera.
 */
export class TunnelLease {
  private holder?: Holder;
  private nextId = 1;

  get busy(): boolean {
    return this.holder !== undefined;
  }

  get liveActive(): boolean {
    return this.holder?.kind === 'live';
  }

  /** Take the lease for a snapshot, or return null if anything is using the tunnel. */
  trySnapshot(abort: () => void): Release | null {
    if (this.holder) {
      return null;
    }
    return this.take('snapshot', abort);
  }

  /** Take the lease for live view, aborting a running snapshot first. Throws if live is already active. */
  async acquireLive(abort: () => void, waitMs = 5000): Promise<Release> {
    const current = this.holder;
    if (current?.kind === 'live') {
      throw new Error('a live stream is already using this tunnel');
    }
    if (current) {
      current.abort();
      await Promise.race([current.released, new Promise((r) => setTimeout(r, waitMs))]);
      if (this.holder === current) {
        // The snapshot did not exit in time; take over anyway (its ffmpeg was SIGKILLed by now).
        current.release();
      }
    }
    if (this.holder) {
      throw new Error('tunnel lease was taken while waiting');
    }
    return this.take('live', abort);
  }

  private take(kind: LeaseKind, abort: () => void): Release {
    let resolve!: () => void;
    const released = new Promise<void>((r) => (resolve = r));
    const id = this.nextId++;
    const release: Release = () => {
      if (this.holder?.id === id) {
        this.holder = undefined;
      }
      resolve();
    };
    this.holder = { id, kind, abort, released, release };
    return release;
  }
}
