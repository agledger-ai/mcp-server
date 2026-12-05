import { Transform, type TransformCallback } from 'node:stream';

const NEWLINE = 0x0a;

/**
 * Hands the stdio transport one chunk per message line.
 *
 * The MCP SDK's stdio read buffer concatenates every chunk onto what it holds
 * and searches the whole of it for a newline, so a message of N bytes read in
 * 64 KiB chunks costs on the order of N squared over 64 KiB: a 192 MB walk took
 * ten minutes to arrive, against under a minute to verify. This stream looks
 * for the newline in each new chunk only, keeps the pieces of an unfinished
 * line in a list, and joins them once. The transport then sees a whole line in
 * one chunk, and its own limit still applies to it.
 *
 * A line that passes `maxLineBytes` is handed over unfinished, so the
 * transport's limit refuses it as it does for any message that is too large.
 */
export class LineFramer extends Transform {
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(private readonly maxLineBytes: number) {
    super();
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    let rest = chunk;
    for (;;) {
      const newline = rest.indexOf(NEWLINE);
      if (newline === -1) break;
      this.push(this.joinPending(rest.subarray(0, newline + 1)));
      rest = rest.subarray(newline + 1);
    }
    if (rest.length > 0) {
      this.pending.push(rest);
      this.pendingBytes += rest.length;
      if (this.pendingBytes > this.maxLineBytes) this.push(this.joinPending());
    }
    callback();
  }

  override _flush(callback: TransformCallback): void {
    if (this.pendingBytes > 0) this.push(this.joinPending());
    callback();
  }

  /** The pending pieces plus `last`, joined once, and the list emptied. */
  private joinPending(last?: Buffer): Buffer {
    const parts = last === undefined ? this.pending : [...this.pending, last];
    this.pending = [];
    this.pendingBytes = 0;
    return Buffer.concat(parts);
  }
}
