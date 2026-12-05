/**
 * The largest message the stdio transport reads from the MCP client, and what
 * the process does when one is larger.
 *
 * The MCP SDK's stdio transport keeps a read buffer of 10 MiB by default. A
 * message past it (an `agledger_verify` call with the pages of a large walk is
 * one) closed the transport and the process exited 0 with no word to anyone.
 * The limit here is higher by default, can be set, and a message past it is
 * named on stderr with a non-zero exit.
 */

/** The default limit, in MiB. */
export const DEFAULT_MAX_MESSAGE_MIB = 256;

/** The environment variable that sets the limit, in MiB. */
export const MAX_MESSAGE_ENV = 'AGLEDGER_MAX_MESSAGE_MIB';

/** The most that is accepted: a message is held in memory whole, and a Buffer cannot pass 2 GiB. */
export const MAX_MESSAGE_MIB_CEILING = 1024;

/** Why a limit in MiB cannot be used, or undefined when it can. */
export function maxMessageProblem(raw: string): string | undefined {
  const mib = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(mib) || mib <= 0) return 'is not a positive number of MiB';
  if (mib < 1) return 'is less than 1 MiB';
  if (mib > MAX_MESSAGE_MIB_CEILING) return `is more than ${MAX_MESSAGE_MIB_CEILING} MiB`;
  return undefined;
}

/** The limit in bytes for a value of `--max-message-mib` or the environment variable. */
export function maxMessageBytes(mib: number): number {
  return Math.floor(mib * 1024 * 1024);
}

/** Whether a transport error is the read buffer passing its limit. */
export function isMessageTooLarge(err: unknown): boolean {
  return err instanceof Error && /ReadBuffer exceeded maximum size/.test(err.message);
}

/** The one stderr line a message past the limit gets: the limit, the setting, and where to go with a larger input. */
export function messageTooLargeText(limitMib: number): string {
  return (
    `Error: a message from the MCP client is larger than the ${limitMib} MiB limit, so this server closed. ` +
    `Raise the limit with --max-message-mib or ${MAX_MESSAGE_ENV}, or verify a walk too large to send as one message ` +
    'with agledger-verify or agledger verify on its page files.\n'
  );
}
