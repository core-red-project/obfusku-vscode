import { execFile } from 'node:child_process';
import * as vscode from 'vscode';

/** Outcome of a single `obfusku` CLI invocation. */
export interface CliResult {
  /** Captured standard output. */
  stdout: string;
  /** Captured standard error. */
  stderr: string;
  /** Process exit code, or `-1` when the executable was not found. */
  code: number;
  /** `true` when spawning failed with `ENOENT`. */
  notFound: boolean;
}

/** Configured path (or command name) for the `obfusku` CLI executable. */
export function obfuskuPath(): string {
  return vscode.workspace.getConfiguration('obfusku').get<string>('path', 'obfusku');
}

/** Configured path (or command name) for the `obfusku-lsp` executable. */
export function obfuskuLspPath(): string {
  return vscode.workspace.getConfiguration('obfusku').get<string>('lspPath', 'obfusku-lsp');
}

/**
 * Executes the configured `obfusku` CLI with `args` in `cwd`.
 * Never rejects: missing executables are reported via `notFound: true`.
 */
export function runObfusku(args: string[], cwd?: string): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(obfuskuPath(), args, { cwd, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      const notFound = !!error && (error as NodeJS.ErrnoException).code === 'ENOENT';
      const code = error && typeof error.code === 'number' ? error.code : notFound ? -1 : 0;
      resolve({ stdout, stderr, code, notFound });
    });
  });
}
