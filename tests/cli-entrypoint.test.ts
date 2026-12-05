/**
 * Exit-code contract for the `agledger-mcp` entrypoint.
 *
 * These spawn the built `dist/index.js` rather than importing it, because the
 * defect they guard against lived entirely in process-level wiring: the
 * `uncaughtException` handler printed the error and returned, which suppresses
 * Node's default non-zero exit. A server that could not start reported a fatal
 * error and then exited 0, so any launcher or supervisor reading the exit code
 * saw a clean shutdown. Nothing importable can observe that; only a real
 * process can.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname;
const entrypoint = join(here, '..', 'dist', 'index.js');

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the entrypoint with stdin closed, so a server that DOES start exits cleanly on EOF. */
function run(args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [entrypoint, ...args],
      {
        // A bare `env` would inherit a real AGLEDGER_API_KEY/URL from the
        // developer's shell and quietly make the missing-flag cases pass.
        env: { PATH: process.env.PATH ?? '', ...env },
        timeout: 20_000,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (err as { code?: unknown }).code === 'number'
            ? ((err as { code: number }).code as number)
            : err
              ? 1
              : 0;
        resolve({ code, stdout, stderr });
      },
    );
    child.stdin?.end();
  });
}

describe('agledger-mcp exit codes', () => {
  beforeAll(() => {
    // Build on demand rather than depending on step order. These tests need
    // the compiled binary, so a `npm test` on a clean checkout would otherwise
    // fail on a missing artifact rather than on anything about the code. A
    // dist/ older than the sources is rebuilt too: testing a stale binary
    // would pass or fail on code that is no longer there.
    const newestSource = Math.max(
      ...readdirSync(join(here, '..', 'src'), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => statSync(join(e.parentPath, e.name)).mtimeMs),
    );
    if (!existsSync(entrypoint) || statSync(entrypoint).mtimeMs < newestSource) {
      execFileSync('npm', ['run', 'build'], { cwd: join(here, '..'), stdio: 'inherit' });
    }
  }, 120_000);

  it('exits 2 when --api-url is missing, not 0', async () => {
    const r = await run(['--api-key', 'k']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--api-url/);
  });

  it('exits 2 when --api-key is missing', async () => {
    const r = await run(['--api-url', 'https://example.invalid']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--api-key/);
  });

  it('exits 2 on an unknown flag, and says so as usage rather than as a crash', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid', '--nope']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--help/);
  });

  // A URL that does not parse used to start the server and exit 0 on EOF,
  // leaving every tool call to fail later.
  for (const [label, url] of [
    ['--api-url', 'not-a-url'],
    ['--api-url', 'localhost:3000'],
    ['AGLEDGER_API_URL', 'not-a-url'],
  ] as const) {
    it(`exits 2 when ${label} is ${url}`, async () => {
      const r =
        label === '--api-url'
          ? await run(['--api-key', 'k', '--api-url', url])
          : await run(['--api-key', 'k'], { AGLEDGER_API_URL: url });
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(`the API URL from ${label}`);
    });
  }

  it('exits 0 for --help', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
  });

  it('names the export walks agledger_verify takes in --help', async () => {
    const out = (await run(['--help'])).stdout.replaceAll(/\s+/g, ' ');
    expect(out).toContain('agledger_verify Verify an audit export, or a walk of the bulk or schema-chain export, offline');
  });

  it.each(['--version', '-V'])('prints the version on stdout and exits 0 for %s, with no credential set', async (flag) => {
    const r = await run([flag]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^agledger-mcp \d+\.\d+\.\d+\n$/);
    expect((await run(['--help'])).stdout).toContain('--version, -V');
  });

  it.each([
    ['--timeout', ['--timeout', 'soon']],
    ['--timeout', ['--timeout', '0']],
    ['--timeout', ['--timeout', '-5']],
    ['--timeout', ['--timeout', '']],
    ['--timeout', ['--timeout', '99999999999']],
  ])('exits 2 on a %s that is not a positive number of seconds', async (flag, extra) => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid', ...extra]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(flag);
  });

  it('exits 2 on a bad AGLEDGER_TIMEOUT, naming the variable, and starts on a good one', async () => {
    const base = ['--api-key', 'k', '--api-url', 'https://example.invalid'];
    const bad = await run(base, { AGLEDGER_TIMEOUT: 'abc' });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('AGLEDGER_TIMEOUT');
    expect((await run(base, { AGLEDGER_TIMEOUT: '60' })).code).toBe(0);
    expect((await run([...base, '--timeout', '0.5'])).code).toBe(0);
  });

  it('takes a timeout up to the 2147483 s that --help names, and refuses one past it', async () => {
    const base = ['--api-key', 'k', '--api-url', 'https://example.invalid'];
    expect((await run([...base, '--timeout', '2147483'])).code).toBe(0);
    expect((await run([...base, '--timeout', '2147484'])).code).toBe(2);
    expect((await run(['--help'])).stdout).toMatch(/Default 30, at most 2147483\./);
  });

  it('documents --api-url as required, not optional, in --help', async () => {
    const r = await run(['--help']);
    // The usage line carried `[--api-url <url>]` for a full release after the
    // flag became mandatory, so the shipped help told readers the opposite of
    // what the binary does.
    expect(r.stdout).not.toMatch(/\[--api-url/);
    expect(r.stdout).toMatch(/Usage: agledger-mcp --api-key <key> --api-url <url>/);
  });

  it('starts and exits 0 on stdin EOF when both flags are supplied', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid']);
    expect(r.code).toBe(0);
  });

  it('accepts the env-var forms', async () => {
    const r = await run([], {
      AGLEDGER_API_KEY: 'k',
      AGLEDGER_API_URL: 'https://example.invalid',
    });
    expect(r.code).toBe(0);
  });

  it('lists all three credential sources when none is set', async () => {
    const r = await run(['--api-url', 'https://example.invalid']);
    expect(r.code).toBe(2);
    for (const source of ['AGLEDGER_API_KEY', 'AGLEDGER_OIDC_TOKEN_CMD', 'AGLEDGER_OIDC_TOKEN_FILE']) {
      expect(r.stderr).toContain(source);
    }
  });

  it('documents all three credential sources and the agent id in --help', async () => {
    const r = await run(['--help']);
    for (const name of ['AGLEDGER_API_KEY', 'AGLEDGER_OIDC_TOKEN_CMD', 'AGLEDGER_OIDC_TOKEN_FILE', 'AGLEDGER_OIDC_AGENT_ID']) {
      expect(r.stdout).toContain(name);
    }
  });

  it('starts with only AGLEDGER_OIDC_TOKEN_FILE set, without exchanging at startup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agledger-mcp-entry-'));
    try {
      const file = join(dir, 'token');
      writeFileSync(file, 'not-read-until-a-tool-call');
      const r = await run([], { AGLEDGER_OIDC_TOKEN_FILE: file, AGLEDGER_API_URL: 'https://example.invalid' });
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts with only AGLEDGER_OIDC_TOKEN_CMD set', async () => {
    const r = await run([], { AGLEDGER_OIDC_TOKEN_CMD: 'false', AGLEDGER_API_URL: 'https://example.invalid' });
    expect(r.code).toBe(0);
  });

  it('exits 2 when AGLEDGER_OIDC_TOKEN_FILE names a file that cannot be read', async () => {
    const r = await run([], {
      AGLEDGER_OIDC_TOKEN_FILE: '/nonexistent/agledger/token',
      AGLEDGER_API_URL: 'https://example.invalid',
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('AGLEDGER_OIDC_TOKEN_FILE names a file that cannot be read: /nonexistent/agledger/token');
  });

  it('says which lower-precedence source it ignores', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid'], {
      AGLEDGER_OIDC_TOKEN_CMD: 'false',
      AGLEDGER_OIDC_TOKEN_FILE: '/nonexistent',
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      'Note: AGLEDGER_OIDC_TOKEN_CMD and AGLEDGER_OIDC_TOKEN_FILE are set but not used: the API key takes precedence.',
    );
    const c = await run([], {
      AGLEDGER_API_URL: 'https://example.invalid',
      AGLEDGER_OIDC_TOKEN_CMD: 'false',
      AGLEDGER_OIDC_TOKEN_FILE: '/nonexistent',
    });
    expect(c.code).toBe(0);
    expect(c.stderr).toContain('Note: AGLEDGER_OIDC_TOKEN_FILE is set but not used: AGLEDGER_OIDC_TOKEN_CMD takes precedence.');
  });

  it('documents the delegation sources in --help', async () => {
    const r = await run(['--help']);
    for (const name of ['AGLEDGER_ON_BEHALF_OF_CMD', 'AGLEDGER_ON_BEHALF_OF_FILE', 'AGLedger-On-Behalf-Of']) {
      expect(r.stdout).toContain(name);
    }
  });

  it('exits 2 when AGLEDGER_ON_BEHALF_OF_FILE names a file that cannot be read', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid'], {
      AGLEDGER_ON_BEHALF_OF_FILE: '/nonexistent/obo',
    });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('AGLEDGER_ON_BEHALF_OF_FILE names a file that cannot be read: /nonexistent/obo');
  });

  it('prefers the delegation command over the file, and says so', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid'], {
      AGLEDGER_ON_BEHALF_OF_CMD: 'false',
      AGLEDGER_ON_BEHALF_OF_FILE: '/nonexistent/obo',
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain(
      'Note: AGLEDGER_ON_BEHALF_OF_FILE is set but not used: AGLEDGER_ON_BEHALF_OF_CMD takes precedence.',
    );
  });

  it('never names a placeholder host in a configuration error', async () => {
    const r = await run(['--api-key', 'k']);
    expect(r.stderr).not.toContain('agledger.example.com');
  });

  it('exits 2 on a message limit that is not a positive number of MiB', async () => {
    for (const bad of ['0', 'abc', '-3', '2000']) {
      const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid', '--max-message-mib', bad]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('--max-message-mib');
    }
    const env = await run(['--api-key', 'k', '--api-url', 'https://example.invalid'], { AGLEDGER_MAX_MESSAGE_MIB: 'x' });
    expect(env.code).toBe(2);
    expect(env.stderr).toContain('AGLEDGER_MAX_MESSAGE_MIB');
  });

  it('names the limit and the setting and exits 1 on a message past it, instead of closing silently with 0', async () => {
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { pad: 'x'.repeat(2 * 1024 * 1024) } });
    const result = await new Promise<Run>((resolve) => {
      const child = execFile(
        process.execPath,
        [entrypoint, '--api-key', 'k', '--api-url', 'https://example.invalid', '--max-message-mib', '1'],
        { env: { PATH: process.env.PATH ?? '' }, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          resolve({ code, stdout, stderr });
        },
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(`${big}\n`);
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('larger than the 1 MiB limit');
    expect(result.stderr).toContain('--max-message-mib');
    expect(result.stderr).toContain('AGLEDGER_MAX_MESSAGE_MIB');
    expect(result.stderr.trim().split('\n')).toHaveLength(1);
  });

  it('accepts a message under the limit', async () => {
    const r = await run(['--api-key', 'k', '--api-url', 'https://example.invalid', '--max-message-mib', '512']);
    expect(r.code).toBe(0);
  });
});

describe('importing the package', () => {
  it('loads the library without starting the server', async () => {
    const out = await new Promise<Run>((resolve) => {
      execFile(
        process.execPath,
        ['--input-type=module', '-e', "import('@agledger/mcp-server').then((m) => console.log(typeof m.AgledgerMcpServer))"],
        { cwd: join(here, '..'), env: { PATH: process.env.PATH ?? '' }, timeout: 20_000 },
        (err, stdout, stderr) => resolve({ code: err ? 1 : 0, stdout, stderr }),
      );
    });
    expect(out).toEqual({ code: 0, stdout: 'function\n', stderr: '' });
  });
});
