import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { capabilitiesFor, parseVersion } from '../../src/cli/cli-info';

/**
 * Drives the real `obfusku-lsp` over stdio. `OBFUSKU_LSP_PATH` and
 * `OBFUSKU_PATH` select the pair under test (default: from PATH), so the
 * same file validates 1.0.x and 1.1.x servers; version-dependent
 * behaviour is asserted against what that version is documented to do.
 */
const lspPath = process.env.OBFUSKU_LSP_PATH ?? 'obfusku-lsp';
const cliPath = process.env.OBFUSKU_PATH ?? 'obfusku';
const project = path.resolve(__dirname, '../../examples/project-with-error');

function installedVersion() {
  try {
    return parseVersion(execFileSync(cliPath, ['--version'], { encoding: 'utf8' }));
  } catch {
    return undefined;
  }
}
const version = installedVersion();
const modern = version ? capabilitiesFor(version).safeFormat : false;
const v2 = version ? capabilitiesFor(version).v2 : false;

interface Published {
  uri: string;
  diagnostics: { message: string; severity?: number }[];
}

interface RpcResponse {
  result?: unknown;
  error?: { code: number; message: string };
}

class Session {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  readonly published: Published[] = [];
  private nextId = 1;
  private readonly pending = new Map<number, (response: RpcResponse) => void>();

  constructor() {
    this.child = spawn(lspPath, [], { stdio: 'pipe' });
    this.child.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const split = this.buffer.indexOf('\r\n\r\n');
      if (split < 0) {
        return;
      }
      const length = Number(
        /content-length: (\d+)/i.exec(this.buffer.toString('ascii', 0, split))?.[1],
      );
      const end = split + 4 + length;
      if (this.buffer.length < end) {
        return;
      }
      const message = JSON.parse(this.buffer.toString('utf8', split + 4, end));
      this.buffer = this.buffer.subarray(end);
      if (message.method === 'textDocument/publishDiagnostics') {
        this.published.push(message.params);
      } else if (typeof message.id === 'number') {
        this.pending.get(message.id)?.(message);
      }
    }
  }

  private send(message: object): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    this.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.child.stdin.write(body);
  }

  request(method: string, params: object): Promise<RpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ id, method, params });
    });
  }

  notify(method: string, params: object): void {
    this.send({ method, params });
  }

  async start(): Promise<void> {
    await this.request('initialize', { capabilities: {}, processId: null, rootUri: null });
    this.notify('initialized', {});
  }

  async waitFor(count: number, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.published.length < count && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  open(file: string, text: string): void {
    this.notify('textDocument/didOpen', {
      textDocument: { uri: pathToFileURL(file).href, languageId: 'obfusku', version: 1, text },
    });
  }

  close(file: string): void {
    this.notify('textDocument/didClose', { textDocument: { uri: pathToFileURL(file).href } });
  }

  async stop(): Promise<number | null> {
    await this.request('shutdown', {}).catch(() => undefined);
    this.notify('exit', {});
    return new Promise((resolve) => {
      this.child.on('exit', (code) => resolve(code));
      setTimeout(() => this.child.kill(), 3000);
    });
  }
}

let session: Session | undefined;
afterEach(async () => {
  await session?.stop();
  session = undefined;
});

const run = version ? describe : describe.skip;

run(`obfusku-lsp ${version ? `${version.major}.${version.minor}.${version.patch}` : ''}`, () => {
  it('reports a type error as an error-severity diagnostic', async () => {
    session = new Session();
    await session.start();
    const file = path.join(project, 'main.obk');
    session.open(file, 'x ≔ ☄ 1\n❧\n');
    await session.waitFor(1);
    const [first] = session.published;
    expect(first?.diagnostics.length).toBeGreaterThan(0);
    expect(first?.diagnostics[0]?.severity).toBe(1);
  });

  it('publishes nothing for a valid document', async () => {
    session = new Session();
    await session.start();
    session.open(path.join(project, 'main.obk'), 'x ≔ 1\n❧\n');
    await session.waitFor(1);
    expect(session.published[0]?.diagnostics).toEqual([]);
  });

  it('shuts down cleanly on shutdown + exit', async () => {
    session = new Session();
    await session.start();
    const code = await session.stop();
    session = undefined;
    expect(code).toBe(0);
  });

  it.runIf(modern)('clears a file’s diagnostics when it closes', async () => {
    session = new Session();
    await session.start();
    const file = path.join(project, 'main.obk');
    session.open(file, 'x ≔ ☄ 1\n❧\n');
    await session.waitFor(1);
    session.close(file);
    await session.waitFor(2);
    expect(session.published.at(-1)?.diagnostics).toEqual([]);
  });

  it.runIf(modern)('checks a buffer whose file is not on disk yet', async () => {
    session = new Session();
    await session.start();
    session.open(path.join(project, 'NotSavedYet.obk'), 'x ≔ 1\n❧\n');
    await session.waitFor(1);
    expect(session.published[0]?.diagnostics).toEqual([]);
  });

  it.skipIf(modern)('1.0.x: a buffer not on disk yet is reported unreadable', async () => {
    session = new Session();
    await session.start();
    session.open(path.join(project, 'NotSavedYet.obk'), 'x ≔ 1\n❧\n');
    await session.waitFor(1);
    expect(session.published[0]?.diagnostics[0]?.message).toContain('could not read');
  });

  it.runIf(v2)('2.0.x: accepts loops, tuples, sized types and hash maps', async () => {
    session = new Session();
    await session.start();
    const src = [
      'pair: (⟁³², ⌘) ≔ (1³², "ok")',
      'm ≔ ⧈⊎(⧈, "k", 1)',
      'λrun(u: ∅): ∅ → ∀ x ← [1, 2, 3] { y ≔ x } ∅',
      '❧',
      '',
    ].join('\n');
    session.open(path.join(project, 'V2Smoke.obk'), src);
    await session.waitFor(1);
    expect(session.published[0]?.diagnostics).toEqual([]);
  });

  it.runIf(v2)('2.0.x: formats a document via LSP while preserving comments', async () => {
    session = new Session();
    await session.start();
    const file = path.join(project, 'FmtTest.obk');
    session.open(file, '// keep comment\nx≔1\n❧\n');
    await session.waitFor(1);
    const res = await session.request('textDocument/formatting', {
      textDocument: { uri: pathToFileURL(file).href },
      options: { tabSize: 2, insertSpaces: true },
    });
    const edits = res.result as { newText: string }[];
    expect(edits.length).toBeGreaterThan(0);
    expect(edits[0]?.newText).toContain('// keep comment');
    expect(edits[0]?.newText).toContain('x ≔ 1');
  });

  it.runIf(v2)('2.0.x: provides document symbols, hover, and go-to-definition', async () => {
    session = new Session();
    await session.start();
    const file = path.join(project, 'NavTest.obk');
    const uri = pathToFileURL(file).href;
    session.open(file, 'answer ≔ 42\nλdouble(n: ⟁): ⟁ → n ✚ answer\n❧\n');
    await session.waitFor(1);

    const symbols = await session.request('textDocument/documentSymbol', {
      textDocument: { uri },
    });
    expect(Array.isArray(symbols.result)).toBe(true);
    expect((symbols.result as { name: string }[]).map((s) => s.name)).toContain('double');

    const hover = await session.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 1, character: 25 },
    });
    expect(hover.result).toBeTruthy();

    const def = await session.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 1, character: 25 },
    });
    expect(def.result).toBeTruthy();
  });

  it.runIf(v2)('2.0.x: returns an error for unknown requests', async () => {
    session = new Session();
    await session.start();
    const res = await session.request('obfusku/unknownMethod', {});
    expect(res.error).toBeDefined();
  });

  it.runIf(v2)(
    '2.0.x: supports references, rename, inlay hints, semantic tokens, folding, completion, and workspace symbols',
    async () => {
      session = new Session();
      await session.start();
      const file = path.join(project, 'FullLsp.obk');
      const uri = pathToFileURL(file).href;
      const src = ['answer ≔ 42', 'λdouble(n: ⟁): ⟁ → n ✚ answer', '❧', ''].join('\n');
      session.open(file, src);
      await session.waitFor(1);

      const refs = await session.request('textDocument/references', {
        textDocument: { uri },
        position: { line: 0, character: 1 },
        context: { includeDeclaration: true },
      });
      expect(Array.isArray(refs.result)).toBe(true);

      const rename = await session.request('textDocument/rename', {
        textDocument: { uri },
        position: { line: 1, character: 8 },
        newName: 'm',
      });
      expect(rename.result).toBeTruthy();

      const hints = await session.request('textDocument/inlayHint', {
        textDocument: { uri },
        range: { start: { line: 0, character: 0 }, end: { line: 3, character: 0 } },
      });
      expect(Array.isArray(hints.result)).toBe(true);
      expect((hints.result as unknown[]).length).toBeGreaterThan(0);

      const tokens = await session.request('textDocument/semanticTokens/full', {
        textDocument: { uri },
      });
      expect((tokens.result as { data: number[] }).data.length).toBeGreaterThan(0);

      const folding = await session.request('textDocument/foldingRange', {
        textDocument: { uri },
      });
      expect(Array.isArray(folding.result)).toBe(true);

      const completion = await session.request('textDocument/completion', {
        textDocument: { uri },
        position: { line: 1, character: 20 },
      });
      expect(completion.result).toBeTruthy();

      const wsSymbols = await session.request('workspace/symbol', { query: 'double' });
      expect(Array.isArray(wsSymbols.result)).toBe(true);
    },
  );
});
