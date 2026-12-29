import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import * as vscode from 'vscode';
import { cliInfo } from '../cli/cli-info';
import { runObfusku } from '../cli/run-cli';
import { MANIFEST_FILE_NAME } from '../project/find-project-root';
import { parseTestReport } from './parse-test-report';

const DEFAULT_TEST_INCLUDE = ['tests/**/*.obk'];

/**
 * Integrates `obfusku test --json` (2.0+) with VS Code's Test Explorer,
 * discovering `.obk` tests per Project and reporting per-file pass/fail/duration.
 */
export class ObfuskuTestController implements vscode.Disposable {
  private readonly controller: vscode.TestController;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    this.controller = vscode.tests.createTestController('obfusku-tests', 'Obfusku Tests');
    this.controller.resolveHandler = async (item) => {
      if (!item) {
        await this.discoverAllProjects();
      }
    };
    this.controller.createRunProfile(
      'Run',
      vscode.TestRunProfileKind.Run,
      (request, token) => void this.runHandler(request, token),
      true,
    );

    const watcher = vscode.workspace.createFileSystemWatcher('**/{obfusku.toml,*.obk}');
    const refresh = () => void this.discoverAllProjects();
    this.disposables.push(
      watcher,
      watcher.onDidCreate(refresh),
      watcher.onDidDelete(refresh),
      watcher.onDidChange((uri) => {
        if (path.basename(uri.fsPath) === MANIFEST_FILE_NAME) {
          refresh();
        }
      }),
    );
  }

  private async discoverAllProjects(): Promise<void> {
    const manifests = await vscode.workspace.findFiles(`**/${MANIFEST_FILE_NAME}`);
    const seenRoots = new Set<string>();
    for (const manifestUri of manifests) {
      const root = path.dirname(manifestUri.fsPath);
      seenRoots.add(root);
      await this.discoverProjectTests(root, manifestUri);
    }
    for (const [id] of this.controller.items) {
      if (!seenRoots.has(id)) {
        this.controller.items.delete(id);
      }
    }
  }

  private async discoverProjectTests(root: string, manifestUri: vscode.Uri): Promise<void> {
    const projectItem =
      this.controller.items.get(root) ??
      this.controller.createTestItem(root, path.basename(root), vscode.Uri.file(root));
    this.controller.items.add(projectItem);

    const patterns = await readTestIncludes(manifestUri.fsPath);
    const files = new Map<string, vscode.Uri>();
    for (const pattern of patterns) {
      const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(root, pattern));
      for (const uri of matches) {
        files.set(uri.fsPath, uri);
      }
    }

    const nextIds = new Set<string>();
    for (const [fsPath, uri] of files) {
      nextIds.add(fsPath);
      if (!projectItem.children.get(fsPath)) {
        const label = path.relative(root, fsPath);
        projectItem.children.add(this.controller.createTestItem(fsPath, label, uri));
      }
    }
    for (const [id] of projectItem.children) {
      if (!nextIds.has(id)) {
        projectItem.children.delete(id);
      }
    }
  }

  private async runHandler(
    request: vscode.TestRunRequest,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const run = this.controller.createTestRun(request);
    try {
      const info = await cliInfo();
      if (!info) {
        vscode.window.showWarningMessage(
          "Obfusku: could not find the 'obfusku' executable. Set 'obfusku.path' in your settings.",
        );
        return;
      }
      if (!info.v2) {
        vscode.window.showWarningMessage(
          `Obfusku: Test Explorer needs obfusku 2.0 or newer for 'test --json' (found ${info.version}).`,
        );
        return;
      }

      const projectRoots = new Set<string>();
      if (request.include && request.include.length > 0) {
        for (const item of request.include) {
          const root = item.parent ? item.parent.id : item.id;
          projectRoots.add(root);
        }
      } else {
        for (const [id] of this.controller.items) {
          projectRoots.add(id);
        }
      }

      for (const root of projectRoots) {
        if (token.isCancellationRequested) {
          break;
        }
        await this.runProject(root, run);
      }
    } finally {
      run.end();
    }
  }

  private async runProject(root: string, run: vscode.TestRun): Promise<void> {
    const projectItem = this.controller.items.get(root);
    if (!projectItem) {
      return;
    }
    for (const [, child] of projectItem.children) {
      run.started(child);
    }

    const result = await runObfusku(['test', '--json', root]);
    if (result.stdout) {
      run.appendOutput(result.stdout.replace(/\r?\n/g, '\r\n'));
    }
    if (result.stderr) {
      run.appendOutput(result.stderr.replace(/\r?\n/g, '\r\n'));
    }

    const report = parseTestReport(result.stdout);
    if (!report) {
      const msg = new vscode.TestMessage(result.stderr.trim() || 'obfusku test --json failed');
      for (const [, child] of projectItem.children) {
        run.errored(child, msg);
      }
      return;
    }

    for (const entry of report.tests) {
      const resolved = path.isAbsolute(entry.file) ? entry.file : path.resolve(root, entry.file);
      const item =
        projectItem.children.get(resolved) ??
        this.controller.createTestItem(
          resolved,
          path.relative(root, resolved),
          vscode.Uri.file(resolved),
        );
      if (!projectItem.children.get(resolved)) {
        projectItem.children.add(item);
      }
      if (entry.ok) {
        run.passed(item, entry.ms);
      } else {
        const text = entry.timedOut
          ? `Timed out${entry.message ? `: ${entry.message}` : ''}`
          : (entry.message ?? 'Test failed');
        run.failed(item, new vscode.TestMessage(text), entry.ms);
      }
    }
  }

  /** Disposes the test controller and file system watchers. */
  dispose(): void {
    this.controller.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

async function readTestIncludes(manifestPath: string): Promise<string[]> {
  try {
    const text = await fs.readFile(manifestPath, 'utf8');
    const parsed = parseToml(text) as { test?: { include?: unknown } };
    const include = parsed.test?.include;
    if (Array.isArray(include) && include.every((x) => typeof x === 'string')) {
      return include.length > 0 ? include : DEFAULT_TEST_INCLUDE;
    }
  } catch {
    // Fall back to default test glob on unreadable or malformed manifest.
  }
  return DEFAULT_TEST_INCLUDE;
}
