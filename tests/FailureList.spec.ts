import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, test } from 'bun:test';
import ResultsParser from '../src/ResultsParser';

const attempts = (statuses: string[]) =>
  statuses.map((status, retry) => ({
    status,
    retry,
    startTime: '2026-01-01T00:00:00.000Z',
    duration: 1,
    errors: [],
    attachments: [],
  }));

const jsonSpec = (
  title: string,
  projectName: string,
  statuses: string[],
  expectedStatus = 'passed',
) => ({
  id: `${title}-${projectName}`,
  title,
  file: 'a.spec.ts',
  tests: [{ projectName, expectedStatus, results: attempts(statuses) }],
});

const parseJson = async (retries: number[], specs: unknown[]) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'failure-list-'));
  const file = path.join(directory, 'results.json');
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        config: { projects: retries.map((value) => ({ retries: value })) },
        suites: [{ title: 'a.spec.ts', specs }],
        errors: [],
        stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
      }),
    );
    const { failures } = await new ResultsParser().parseFromJsonFile(file);
    return failures.map((failure) => failure.test);
  } finally {
    fs.rmSync(directory, { recursive: true });
  }
};

test('CLI lists failures of a project with fewer retries than the first one', async () => {
  expect(
    await parseJson(
      [2, 0],
      [
        jsonSpec('fails', 'chromium', ['failed', 'failed', 'failed']),
        jsonSpec('fails', 'firefox', ['failed']),
        jsonSpec('flaky', 'chromium', ['failed', 'passed']),
      ],
    ),
  ).toEqual(['fails [chromium]', 'fails [firefox]']);
});

test('CLI lists a failure when the run stopped before its retries were used up', async () => {
  expect(
    await parseJson(
      [2],
      [
        jsonSpec('not retried', 'chromium', ['failed']),
        jsonSpec('retry interrupted', 'chromium', ['timedOut', 'interrupted']),
        jsonSpec('only interrupted', 'chromium', ['interrupted']),
      ],
    ),
  ).toEqual(['not retried [chromium]', 'retry interrupted [chromium]']);
});

test('CLI lists a test.fail() test only when it does not fail', async () => {
  expect(
    await parseJson(
      [0],
      [
        jsonSpec('fails as expected', 'chromium', ['failed'], 'failed'),
        jsonSpec('passes', 'chromium', ['passed'], 'failed'),
        jsonSpec('times out', 'chromium', ['timedOut'], 'failed'),
      ],
    ),
  ).toEqual(['passes [chromium]', 'times out [chromium]']);
});

test('reporter applies the same rules as attempts arrive', async () => {
  const parser = new ResultsParser();
  const run = (
    title: string,
    statuses: string[],
    expectedStatus = 'passed',
  ) => {
    // Playwright calls onTestEnd after each attempt with all results so far.
    for (let count = 1; count <= statuses.length; count += 1) {
      parser.addTestResult(
        'suite',
        {
          id: title,
          title,
          retries: 2,
          expectedStatus,
          results: attempts(statuses.slice(0, count)),
        },
        [],
      );
    }
  };
  run('passes', ['passed']);
  run('not retried', ['failed']);
  run('retry interrupted', ['failed', 'interrupted']);
  run('flaky', ['failed', 'passed']);
  run('fails as expected', ['failed'], 'failed');
  run('skipped', ['skipped'], 'skipped');

  expect((await parser.getFailures()).map((failure) => failure.test)).toEqual([
    'not retried',
    'retry interrupted',
  ]);
});
