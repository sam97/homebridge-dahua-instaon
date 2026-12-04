import { spawn } from 'node:child_process';

import type { VideoFrame } from 'dahua-instaon-p2p';

import { terminate } from '../camera/process.js';

/**
 * Decodes one keyframe (Annex B, parameter sets included) into a small 16:9 JPEG.
 * The DVR's sub stream squeezes 16:9 into 720x576, so the fixed output size also un-squeezes it.
 */
export function keyframeToJpeg(frame: Pick<VideoFrame, 'codec' | 'data'>, ffmpegPath: string, width = 320, timeoutMs = 10_000): Promise<Buffer> {
  const height = Math.round((width * 9) / 16 / 2) * 2;
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-f', frame.codec === 'h264' ? 'h264' : 'hevc', '-i', 'pipe:0',
    '-frames:v', '1', '-vf', `scale=${width}:${height},setsar=1`,
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '5', 'pipe:1',
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    const timer = setTimeout(() => void terminate(child, 1000), timeoutMs);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`could not run FFmpeg (${ffmpegPath}): ${e.message}`, { cause: e }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const jpeg = Buffer.concat(out);
      if (code === 0 && jpeg[0] === 0xff && jpeg[1] === 0xd8) {
        resolve(jpeg);
      } else {
        reject(new Error(`FFmpeg could not decode the frame${err ? `: ${err.trim().split('\n').pop()}` : ''}`));
      }
    });
    child.stdin.on('error', () => {}); // FFmpeg may exit before reading everything
    child.stdin.end(frame.data);
  });
}
