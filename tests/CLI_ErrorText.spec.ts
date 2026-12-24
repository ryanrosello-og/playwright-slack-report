import { expect, test } from 'bun:test';
import ResultsParser from '../src/ResultsParser';

const reasonFor = async (error: unknown) => {
  const [result] = await new ResultsParser().parseTests(
    'suite',
    [
      {
        title: 'test',
        tests: [
          {
            projectName: 'chromium',
            results: [
              {
                status: 'failed',
                retry: 0,
                startTime: '2026-01-01T00:00:00.000Z',
                duration: 1,
                error,
              },
            ],
          },
        ],
      },
    ],
    0,
  );
  return result.reason;
};

test('CLI shows a timeout, which has no snippet', async () => {
  expect(
    await reasonFor({
      message: '\u001b[31mTest timeout of 1500ms exceeded.\u001b[39m',
      stack: '\u001b[31mTest timeout of 1500ms exceeded.\u001b[39m',
    }),
  ).toBe('Test timeout of 1500ms exceeded.');
});

test('CLI shows the message when the error has no stack', async () => {
  expect(await reasonFor({ message: 'Worker exited' })).toBe('Worker exited');
});

test('CLI shows a thrown value that is not an Error', async () => {
  expect(await reasonFor({ value: "'plain string'" })).toBe("'plain string'");
});

test('CLI keeps the snippet before the stack', async () => {
  expect(
    await reasonFor({ snippet: '> 2 | expect(1)', stack: 'Error: at a.ts:2' }),
  ).toBe('> 2 | expect(1)\r\nError: at a.ts:2');
});
