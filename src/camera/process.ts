import type { ChildProcess } from 'node:child_process';

/** SIGTERM, then SIGKILL after `graceMs`. Resolves once the process has exited. */
export function terminate(child: ChildProcess | undefined, graceMs = 3000): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/** Split a stream into lines and hand each complete line to `onLine`. */
export function onLines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void): void {
  if (!stream) {
    return;
  }
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    pending += chunk;
    const parts = pending.split(/\r?\n|\r/);
    pending = parts.pop() ?? '';
    for (const part of parts) {
      if (part.trim()) {
        onLine(part);
      }
    }
    if (pending.length > 64 * 1024) {
      pending = '';
    }
  });
}

/** Hides user:pass in any rtsp(s):// or http(s):// URL before it reaches a log. */
export function redact(text: string): string {
  return text.replace(/((?:rtsps?|https?):\/\/)[^@/\s]*@/gi, '$1***@');
}
