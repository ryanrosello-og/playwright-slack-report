import { mock } from 'bun:test';

const seen = [];
mock.module('@slack/web-api', () => ({
  LogLevel: { DEBUG: 'debug' },
  WebClient: class {
    constructor(_token, options) {
      seen.push(options?.logLevel);
    }

    chat = {
      postMessage: async () => ({ ok: true, ts: '1' }),
    };
  },
}));

const { default: SlackReporter } = await import('../../src/SlackReporter.ts');
const reporter = new SlackReporter();
const options = {
  slackOAuthToken: 'unit-token',
  channels: ['unit'],
  sendResults: 'always',
};
reporter.onBegin(
  { projects: [], reporter: [['SlackReporter', options]] },
  { allTests: () => [{ outcome: () => 'expected' }] },
);
// configure() always stores a log level. Clearing it reaches the onEnd fallback.
reporter.slackLogLevel = undefined;
await reporter.onEnd();
console.log(`LOG_LEVEL=${seen.join(',')}`);
