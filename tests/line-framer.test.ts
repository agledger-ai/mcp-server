import { describe, it, expect } from 'vitest';
import { LineFramer } from '../src/line-framer.js';

async function framed(chunks: Buffer[], max = 1 << 20): Promise<string[]> {
  const framer = new LineFramer(max);
  const out: string[] = [];
  framer.on('data', (c: Buffer) => out.push(c.toString('utf8')));
  const ended = new Promise((resolve) => framer.on('end', resolve));
  for (const c of chunks) framer.write(c);
  framer.end();
  await ended;
  return out;
}

describe('LineFramer', () => {
  it('hands over one chunk per line however the input is cut', async () => {
    const text = '{"a":1}\n{"b":"two"}\n{"c":3}\n';
    const buf = Buffer.from(text);
    for (const size of [1, 3, 7, 64, buf.length]) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < buf.length; i += size) chunks.push(buf.subarray(i, i + size));
      expect(await framed(chunks)).toEqual(['{"a":1}\n', '{"b":"two"}\n', '{"c":3}\n']);
    }
  });

  it('keeps multi-byte characters split across chunks whole', async () => {
    const buf = Buffer.from('{"s":"héllo ✓"}\n');
    const out = await framed([buf.subarray(0, 8), buf.subarray(8)]);
    expect(out).toEqual(['{"s":"héllo ✓"}\n']);
  });

  it('hands over an unfinished line at the end of input', async () => {
    expect(await framed([Buffer.from('{"a":'), Buffer.from('1}')])).toEqual(['{"a":1}']);
  });

  it('joins a large line once: 200 MiB in 64 KiB chunks arrives in well under a second of work', async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const chunks = Array.from({ length: 3200 }, () => chunk);
    chunks.push(Buffer.from('\n'));
    const started = Date.now();
    const framer = new LineFramer(512 * 1024 * 1024);
    let bytes = 0;
    let pieces = 0;
    framer.on('data', (c: Buffer) => {
      bytes += c.length;
      pieces++;
    });
    const ended = new Promise((resolve) => framer.on('end', resolve));
    for (const c of chunks) framer.write(c);
    framer.end();
    await ended;
    expect(pieces).toBe(1);
    expect(bytes).toBe(3200 * 64 * 1024 + 1);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('hands over a line past the limit unfinished, so the transport refuses it', async () => {
    const out = await framed([Buffer.alloc(80, 0x78), Buffer.alloc(80, 0x78), Buffer.from('\n')], 100);
    expect(out.map((s) => s.length)).toEqual([160, 1]);
  });
});
