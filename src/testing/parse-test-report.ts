/** Result for a single test file reported by `obfusku test --json`. */
export interface TestFileResult {
  /** Path to the test file (relative to the Project root or absolute). */
  file: string;
  /** `true` when the test file exited cleanly. */
  ok: boolean;
  /** Execution duration in milliseconds. */
  ms: number;
  /** `true` when the runner killed the test for exceeding `[test] timeout`. */
  timedOut: boolean;
  /** Failure or diagnostic message, when present. */
  message?: string;
}

/** Aggregated JSON report emitted by `obfusku test --json`. */
export interface TestReport {
  /** `true` when every test passed. */
  ok: boolean;
  /** Count of passing test files. */
  passed: number;
  /** Count of failing test files. */
  failed: number;
  /** Per-file test results. */
  tests: TestFileResult[];
}

/**
 * Parses `obfusku test --json`'s single-line report:
 * `{"ok","passed","failed","tests":[{"file","ok","ms","timed_out","message"}]}`.
 */
export function parseTestReport(output: string): TestReport | undefined {
  let raw: Partial<TestReport> & { tests?: unknown };
  try {
    raw = JSON.parse(output.trim());
  } catch {
    return undefined;
  }
  if (
    !raw ||
    typeof raw.ok !== 'boolean' ||
    !Number.isFinite(raw.passed) ||
    !Number.isFinite(raw.failed) ||
    !Array.isArray(raw.tests)
  ) {
    return undefined;
  }
  const tests: TestFileResult[] = [];
  for (const entry of raw.tests as Array<{
    file?: unknown;
    ok?: unknown;
    ms?: unknown;
    timed_out?: unknown;
    message?: unknown;
  }>) {
    if (
      typeof entry.file !== 'string' ||
      typeof entry.ok !== 'boolean' ||
      !Number.isFinite(entry.ms)
    ) {
      continue;
    }
    const result: TestFileResult = {
      file: entry.file,
      ok: entry.ok,
      ms: entry.ms as number,
      timedOut: Boolean(entry.timed_out),
    };
    if (typeof entry.message === 'string' && entry.message.length > 0) {
      result.message = entry.message;
    }
    tests.push(result);
  }
  return {
    ok: raw.ok,
    passed: raw.passed as number,
    failed: raw.failed as number,
    tests,
  };
}
