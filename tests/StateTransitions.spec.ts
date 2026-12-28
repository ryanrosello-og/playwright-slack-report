import { coveragePreload } from './helpers/coverage';
import { afterEach, expect, test } from 'bun:test';
import { WebClient } from '@slack/web-api';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sinon from 'ts-sinon';
import ResultsParser from '../src/ResultsParser';
import SlackClient from '../src/SlackClient';
import SlackReporter from '../src/SlackReporter';

const execute = promisify(execFile);
const summary = {
  passed: 0,
  failed: 1,
  flaky: 0,
  skipped: 0,
  tests: [],
  failures: [
    { suite: 'checkout', test: 'payment', failureReason: 'card declined' },
  ],
};
const jsonReport = (overrides: Record<string, unknown> = {}) => ({
  config: { projects: [] },
  suites: [],
  errors: [],
  stats: { expected: 1, unexpected: 0, flaky: 0, skipped: 0 },
  ...overrides,
});
const botConfig = (overrides: Record<string, unknown> = {}) => ({
  sendResults: 'always',
  slackLogLevel: 'error',
  sendUsingBot: { channels: ['unit'] },
  ...overrides,
});

afterEach(() => sinon.restore());

function failedAttempt(message = 'no') {
  return {
    title: 'pays',
    file: 'shared.spec.ts',
    tests: [
      {
        projectName: 'chromium',
        results: [
          {
            status: 'failed',
            retry: 0,
            startTime: '2026-01-01T00:00:00.000Z',
            duration: 1,
            error: { message },
          },
        ],
      },
    ],
  };
}

test('a suite with no title keeps its file name as the result key', async () => {
  const parser = new ResultsParser();
  const spec = failedAttempt();
  await parser.parseTestSuite({ file: 'a.ts', specs: [spec] }, 0);
  await parser.parseTestSuite({ file: 'b.ts', specs: [spec] }, 0);
  expect(await parser.getFailures()).toHaveLength(2);
});

test('a stored suite with no final-attempt map contributes no failures', async () => {
  const parser = new ResultsParser();
  (parser as unknown as { result: unknown[] }).result = [
    { testSuite: { title: 'orphan', tests: [] } },
  ];
  expect(await parser.getFailures()).toEqual([]);
});

test('browserName is stored and a later onBegin keeps the parsed attempt', async () => {
  const send = sinon.stub(SlackClient.prototype, 'sendMessage').resolves([]);
  const reporter = new SlackReporter();
  const begin = (projects: unknown[]) =>
    reporter.onBegin(
      {
        projects,
        reporter: [
          [
            'SlackReporter',
            {
              slackOAuthToken: 'unit-token',
              channels: ['unit'],
              sendResults: 'always',
            },
          ],
        ],
      } as any,
      { allTests: () => [] } as any,
    );
  begin([{ name: 'desktop', use: { browserName: 'firefox' } }]);
  reporter.log('before reset');
  reporter.onTestEnd(
    {
      parent: { title: 'checkout' },
      title: 'pays',
      _projectId: 'desktop',
      retries: 0,
      results: [
        {
          status: 'passed',
          retry: 0,
          startTime: new Date('2026-01-01'),
          duration: 5,
          errors: [],
        },
      ],
    } as any,
    {} as any,
  );
  begin([]);
  expect(reporter.logs).toEqual([]);
  await reporter.onEnd();
  await reporter.onEnd();
  expect(send.callCount).toBe(2);
  expect(send.firstCall.args[0].options.summaryResults.tests[0]).toMatchObject({
    browser: 'firefox',
    projectName: 'desktop',
  });
});

test('a rejected parent still receives the detail thread', async () => {
  const send = sinon.stub(SlackClient.prototype, 'sendMessage').resolves([
    {
      channel: 'failure',
      outcome: '❌ Message not sent to failure',
      ts: undefined,
    },
  ]);
  const attach = sinon
    .stub(SlackClient.prototype, 'attachDetailsToThread')
    .resolves([]);
  const reporter = new SlackReporter();
  reporter.onBegin(
    {
      projects: [],
      reporter: [
        [
          'SlackReporter',
          {
            slackOAuthToken: 'unit-token',
            channels: ['failure'],
            sendResults: 'on-failure',
            showInThread: true,
          },
        ],
      ],
    } as any,
    { allTests: () => [{ outcome: () => 'unexpected' }] } as any,
  );
  reporter.onTestEnd(
    {
      parent: { title: 'checkout' },
      title: 'pays',
      _projectId: 'missing',
      retries: 0,
      results: [
        {
          status: 'failed',
          retry: 0,
          startTime: new Date('2026-01-01'),
          duration: 1,
          errors: [{ message: 'card declined' }],
        },
      ],
    } as any,
    {} as any,
  );
  await reporter.onEnd();
  expect(send.calledOnce).toBe(true);
  expect(attach.calledOnce).toBe(true);
  expect(attach.firstCall.args[0]).toMatchObject({
    channelIds: ['failure'],
    ts: undefined,
  });
});

test('an unset bot log level falls back to debug', async () => {
  const { stdout } = await execute(
    process.execPath,
    [
      ...coveragePreload(),
      path.resolve('tests/helpers/reporter-log-level.mjs'),
    ],
    { timeout: 15000 },
  );
  expect(stdout).toContain('LOG_LEVEL=debug');
});

test('a config error without a message is serialized', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'slack-precheck-'));
  const results = path.join(directory, 'results.json');
  const config = path.join(directory, 'no-message-config.json');
  writeFileSync(results, '{}');
  writeFileSync(config, '{}');
  const { stdout } = await execute(
    process.execPath,
    [
      ...coveragePreload(),
      path.resolve('tests/helpers/precheck-no-message.mjs'),
    ],
    {
      timeout: 15000,
      env: {
        ...process.env,
        PRECHECK_RESULTS: results,
        PRECHECK_CONFIG: config,
      },
    },
  );
  const line = stdout
    .split(/\r?\n/)
    .find((value) => value.startsWith('PRECHECK_RESULT='));
  const result = JSON.parse(line!.slice('PRECHECK_RESULT='.length));
  expect(result.status).toBe('error');
  expect(result.message).toContain('E_NO_MESSAGE');
}, 15000);

test('showInThread removes details from the default parent message', async () => {
  const web = new WebClient('unit-test');
  const post = sinon.stub(web.chat, 'postMessage').resolves({
    ok: true,
    ts: 'parent',
  });
  await new SlackClient(web).sendMessage({
    options: {
      channelIds: ['unit'],
      customLayout: undefined,
      customLayoutAsync: undefined,
      maxNumberOfFailures: 10,
      summaryResults: summary,
      showInThread: true,
    },
  });
  const text = JSON.stringify(post.firstCall.args[0]);
  expect(text).toContain('❌ *1*');
  expect(text).not.toContain('card declined');
});

test('a sync layout is used when an async layout is also configured', async () => {
  const web = new WebClient('unit-test');
  const post = sinon
    .stub(web.chat, 'postMessage')
    .resolves({ ok: true, ts: 'parent' });
  const customLayout = sinon.stub().returns([{ type: 'divider' }]);
  const customLayoutAsync = sinon.stub().resolves([{ type: 'section' }]);
  await new SlackClient(web).sendMessage({
    options: {
      channelIds: ['unit'],
      customLayout,
      customLayoutAsync,
      maxNumberOfFailures: 10,
      summaryResults: summary,
      showInThread: false,
    },
  });
  expect(customLayout.calledOnce).toBe(true);
  expect(customLayoutAsync.called).toBe(false);
  expect(post.firstCall.args[0]).toMatchObject({
    blocks: [{ type: 'divider' }],
  });
});

test('a zero thread index keeps every custom block in the parent', async () => {
  const web = new WebClient('unit-test');
  const post = sinon
    .stub(web.chat, 'postMessage')
    .resolves({ ok: true, ts: 'parent' });
  const blocks = [{ type: 'divider' }, { type: 'divider' }];
  await new SlackClient(web).sendMessage({
    options: {
      channelIds: ['unit'],
      customLayout: () => blocks,
      customLayoutAsync: undefined,
      maxNumberOfFailures: 10,
      summaryResults: summary,
      showInThread: false,
      sendCustomBlocksInThreadAfterIndex: 0,
    },
  });
  expect(post.callCount).toBe(1);
  expect(post.firstCall.args[0]).toMatchObject({ blocks });
});

test('a negative thread index splits with Array.slice rules', async () => {
  const web = new WebClient('unit-test');
  const post = sinon
    .stub(web.chat, 'postMessage')
    .resolves({ ok: true, ts: 'parent' });
  const blocks = [
    { type: 'divider' },
    { type: 'section', text: { type: 'plain_text', text: 'tail' } },
  ];
  await new SlackClient(web).sendMessage({
    options: {
      channelIds: ['unit'],
      customLayout: () => blocks,
      customLayoutAsync: undefined,
      maxNumberOfFailures: 10,
      summaryResults: summary,
      showInThread: false,
      sendCustomBlocksInThreadAfterIndex: -1,
    },
  });
  expect(post.getCall(0).args[0]).toMatchObject({ blocks: [blocks[0]] });
  expect(post.getCall(1).args[0]).toMatchObject({
    blocks: [blocks[1]],
    thread_ts: 'parent',
  });
});

test('a string channel list is posted one character at a time', async () => {
  const web = new WebClient('unit-test');
  const post = sinon
    .stub(web.chat, 'postMessage')
    .resolves({ ok: true, ts: 'parent' });
  await new SlackClient(web).sendMessage({
    options: {
      channelIds: 'ab' as unknown as string[],
      customLayout: () => [{ type: 'divider' }],
      customLayoutAsync: undefined,
      maxNumberOfFailures: 10,
      summaryResults: summary,
      showInThread: false,
    },
  });
  expect(
    post
      .getCalls()
      .map((call) => (call.args[0] as { channel: string }).channel),
  ).toEqual(['a', 'b']);
});

async function runCli(options: {
  report?: unknown;
  config: Record<string, unknown>;
  preload?: boolean;
  env?: NodeJS.ProcessEnv;
  files?: Record<string, string>;
}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'slack-state-'));
  try {
    const results = path.join(directory, 'results.json');
    const config = path.join(directory, 'config.json');
    const capture = path.join(directory, 'capture.jsonl');
    await writeFile(results, JSON.stringify(options.report ?? jsonReport()));
    await writeFile(config, JSON.stringify(options.config));
    await writeFile(capture, '');
    for (const [name, contents] of Object.entries(options.files ?? {})) {
      await writeFile(path.join(directory, name), contents);
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.env,
      HARNESS_CAPTURE: capture,
    };
    delete env.SLACK_BOT_USER_OAUTH_TOKEN;
    if (options.config.sendUsingBot)
      env.SLACK_BOT_USER_OAUTH_TOKEN = 'unit-token';
    const args = [
      ...coveragePreload(),
      ...(options.preload
        ? ['--preload', path.resolve('tests/helpers/slack-outcome-preload.ts')]
        : []),
      path.resolve('cli.ts'),
      '-c',
      config,
      '-j',
      results,
    ];
    try {
      const result = await execute(process.execPath, args, {
        env,
        timeout: 15000,
        cwd: directory,
      });
      return {
        code: 0,
        stdout: result.stdout,
        stderr: result.stderr,
        captured: (await readFile(capture, 'utf8')).trim(),
        directory,
      };
    } catch (error: any) {
      return {
        code: error.code,
        stdout: `${error.stdout ?? ''}`,
        stderr: `${error.stderr ?? ''}`,
        captured: (await readFile(capture, 'utf8')).trim(),
        directory,
      };
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('malformed JSON leaves the CLI before a Slack send', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'slack-state-'));
  try {
    const results = path.join(directory, 'results.json');
    const config = path.join(directory, 'config.json');
    await writeFile(results, '{');
    await writeFile(config, JSON.stringify(botConfig()));
    await expect(
      execute(
        process.execPath,
        [
          ...coveragePreload(),
          path.resolve('cli.ts'),
          '-c',
          config,
          '-j',
          results,
        ],
        {
          env: { ...process.env, SLACK_BOT_USER_OAUTH_TOKEN: 'unit-token' },
          timeout: 15000,
        },
      ),
    ).rejects.toThrow(/Failed to parse results/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('JSON without suites or stats leaves the CLI before a Slack send', async () => {
  const result = await runCli({
    report: { config: { projects: [] } },
    config: botConfig(),
    preload: true,
  });
  expect(result.code).not.toBe(0);
  expect(`${result.stdout}\n${result.stderr}`).toMatch(/suites|not iterable/i);
  expect(result.captured).toBe('');
});

test('a rejected bot parent exits 1', async () => {
  const result = await runCli({
    config: botConfig(),
    preload: true,
    env: { SLACK_UNIT_PARENT: 'rejected' },
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('Failed to send results to Slack');
  expect(result.captured).not.toBe('');
});

test('a failed thread still exits 0 when the parent was accepted', async () => {
  const result = await runCli({
    report: jsonReport({
      errors: [{ message: 'Setup failed' }],
      stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
    }),
    config: botConfig({ sendResults: 'on-failure', showInThread: true }),
    preload: true,
    env: { SLACK_UNIT_THREAD: 'throw' },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('Results sent to Slack');
  expect(result.stderr).toContain('transport down');
});

test('a webhook rejection still exits 0', async () => {
  const result = await runCli({
    config: {
      sendResults: 'always',
      slackLogLevel: 'error',
      sendUsingWebhook: { webhookUrl: 'https://example.invalid/webhook' },
    },
    preload: true,
    env: { SLACK_UNIT_WEBHOOK: 'bad-text' },
  });
  expect(result.code).toBe(0);
  expect(result.stdout).toContain('Failed to send webhook message');
  expect(result.stdout).toContain('Results sent to Slack');
});

test('a missing layout function still sends the default layout', async () => {
  const result = await runCli({
    config: botConfig({
      customLayout: { source: 'layout.mjs', functionName: 'missing' },
    }),
    preload: true,
    files: {
      'layout.mjs': 'export default { present() { return []; } };\n',
    },
  });
  expect(result.code).toBe(0);
  expect(result.stderr).toContain('Function [missing] was not found');
  expect(result.captured).toContain('Playwright Results');
});

test('meta values replace set environment variables and keep a warning for missing ones', async () => {
  const result = await runCli({
    config: botConfig({
      meta: [
        { key: 'branch', value: '__ENV_STATE_BRANCH' },
        { key: 'build', value: '__ENV_STATE_BUILD' },
      ],
    }),
    preload: true,
    env: { STATE_BRANCH: 'release' },
  });
  expect(result.code).toBe(0);
  expect(result.captured).toContain('release');
  expect(result.captured).toContain('STATE_BUILD');
  expect(result.stdout).toContain('was not set');
});
