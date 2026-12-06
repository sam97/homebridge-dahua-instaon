import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Logging } from 'homebridge';

/** What a ring request gets back. */
export interface RingReply {
  status: number;
  body: Record<string, unknown>;
}

/** Rings a doorbell: the one on `channel`, or the only one there is when `channel` is undefined. */
export type RingHandler = (channel: number | undefined) => RingReply;

/** The doorbells the trigger can ring, for `GET /doorbells`. */
export type DoorbellList = () => { channel: number; name: string }[];

const HOST = '127.0.0.1';

/**
 * Answers one request to the ring trigger. Kept apart from the server so it can be tested alone.
 *
 *  - `POST /ring` rings the only doorbell; `POST /ring?channel=N` rings the one on channel N.
 *  - `GET /doorbells` lists the doorbells.
 *
 * A request from a web page is refused: browsers send `Origin` on a cross-site POST, and a
 * `Host` other than this address and port means a DNS-rebinding page. Only local programs
 * (curl, the chime detector) get through.
 */
export function answer(
  req: { method?: string; url?: string; headers: http.IncomingHttpHeaders },
  port: number,
  ring: RingHandler,
  list: DoorbellList,
): RingReply {
  if (req.headers.origin !== undefined) {
    return { status: 403, body: { ok: false, error: 'requests from web pages are not accepted' } };
  }
  const host = req.headers.host ?? '';
  if (host !== `${HOST}:${port}` && host !== `localhost:${port}`) {
    return { status: 403, body: { ok: false, error: 'unexpected Host header' } };
  }

  const url = new URL(req.url ?? '/', `http://${HOST}:${port}`);
  if (url.pathname === '/doorbells') {
    return req.method === 'GET'
      ? { status: 200, body: { ok: true, doorbells: list() } }
      : { status: 405, body: { ok: false, error: 'use GET' } };
  }
  if (url.pathname !== '/ring') {
    return { status: 404, body: { ok: false, error: 'not found: use POST /ring or GET /doorbells' } };
  }
  if (req.method !== 'POST') {
    return { status: 405, body: { ok: false, error: 'use POST' } };
  }

  const raw = url.searchParams.get('channel');
  if (raw === null) {
    return ring(undefined);
  }
  const channel = Number(raw);
  if (!Number.isInteger(channel) || channel < 1) {
    return { status: 400, body: { ok: false, error: `not a channel number: ${raw}` } };
  }
  return ring(channel);
}

/** The ring trigger: a small HTTP server on 127.0.0.1, for a local program to ring a doorbell. */
export class RingServer {
  private server?: http.Server;

  constructor(
    private readonly log: Logging,
    private readonly port: number,
    private readonly ring: RingHandler,
    private readonly list: DoorbellList,
  ) {}

  /** Starts listening. Resolves with the port (useful with port 0 in tests), rejects if it is taken. */
  start(): Promise<number> {
    const server = http.createServer((req, res) => {
      req.resume();
      const port = (server.address() as AddressInfo).port;
      let reply: RingReply;
      try {
        reply = answer(req, port, this.ring, this.list);
      } catch (err) {
        reply = { status: 500, body: { ok: false, error: (err as Error).message } };
      }
      if (reply.status >= 400) {
        this.log.debug(`Ring trigger: ${req.method} ${req.url} -> ${reply.status} ${String(reply.body.error)}`);
      }
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(`${JSON.stringify(reply.body)}\n`);
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, HOST, () => {
        server.off('error', reject);
        server.on('error', (err) => this.log.warn(`Ring trigger: ${err.message}`));
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server?.listening) {
      return Promise.resolve();
    }
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  }
}
