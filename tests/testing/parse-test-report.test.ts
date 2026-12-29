import { describe, expect, it } from 'vitest';
import { parseTestReport } from '../../src/testing/parse-test-report';

describe('parseTestReport', () => {
  it('parses a mixed pass/fail report from obfusku test --json', () => {
    const json = JSON.stringify({
      ok: false,
      passed: 1,
      failed: 1,
      tests: [
        { file: 'tests/pass.obk', ok: true, ms: 12, timed_out: false, message: null },
        {
          file: 'tests/fail.obk',
          ok: false,
          ms: 45,
          timed_out: false,
          message: 'assertion failed',
        },
      ],
    });
    expect(parseTestReport(json)).toEqual({
      ok: false,
      passed: 1,
      failed: 1,
      tests: [
        { file: 'tests/pass.obk', ok: true, ms: 12, timedOut: false },
        {
          file: 'tests/fail.obk',
          ok: false,
          ms: 45,
          timedOut: false,
          message: 'assertion failed',
        },
      ],
    });
  });

  it('returns undefined on non-JSON or malformed output', () => {
    expect(parseTestReport('not json')).toBeUndefined();
    expect(parseTestReport('{}')).toBeUndefined();
  });
});
