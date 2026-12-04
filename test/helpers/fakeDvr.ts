import { Duplex } from 'node:stream';

/** Answers to the DVR HTTP paths a test cares about (path without the query → body). */
export type Routes = Record<string, string | ((query: string) => string)>;

/**
 * A fake DVR HTTP server reached through a fake tunnel connection: it asks for Digest login,
 * accepts any Authorization with username="admin", and answers from `routes` (404 otherwise).
 */
export function fakeHttpConnection(routes: Routes, seen: string[] = []): Duplex {
  let request = '';
  const sock = new Duplex({
    read() {},
    write(chunk: Buffer, _enc, cb) {
      request += chunk.toString('latin1');
      if (request.includes('\r\n\r\n')) {
        const [line, ...headers] = request.split('\r\n');
        const target = line.split(' ')[1];
        const [path, query = ''] = target.split('?');
        const auth = headers.find((h) => h.toLowerCase().startsWith('authorization:')) ?? '';
        seen.push(target);
        let res: string;
        if (!auth) {
          res = 'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm="Login to TEST", qop="auth", nonce="abc", opaque="xyz"\r\n\r\n';
        } else if (!auth.includes('username="admin"')) {
          res = 'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Digest realm="Login to TEST", qop="auth", nonce="abc"\r\n\r\n';
        } else {
          const route = routes[`${path}?${query.split('&')[0]}`] ?? routes[path];
          const body = typeof route === 'function' ? route(query) : route;
          res = body === undefined ? 'HTTP/1.1 400 Bad Request\r\n\r\nError\r\nBad Request!\r\n' : `HTTP/1.1 200 OK\r\n\r\n${body}`;
        }
        setImmediate(() => {
          sock.push(Buffer.from(res, 'utf8'));
          sock.push(null);
        });
      }
      cb();
    },
  });
  return sock;
}
