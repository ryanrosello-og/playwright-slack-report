import { mock } from 'bun:test';
import { appendFileSync } from 'node:fs';
import { LogLevel } from '@slack/web-api';

// Child processes pass this file with --preload. It replaces Slack delivery
// and records each payload when HARNESS_CAPTURE is set.
let posts = 0;
const record = (transport: string, payload: unknown) => {
  if (!process.env.HARNESS_CAPTURE) return;
  appendFileSync(
    process.env.HARNESS_CAPTURE,
    `${JSON.stringify({ transport, payload })}\n`,
  );
};

mock.module('@slack/web-api', () => ({
  LogLevel,
  WebClient: class {
    chat = {
      postMessage: async (payload: { channel?: string }) => {
        posts += 1;
        const selected =
          posts === 1
            ? (process.env.SLACK_UNIT_PARENT ?? 'ok')
            : (process.env.SLACK_UNIT_THREAD ?? 'ok');
        record('bot', payload);
        if (selected === 'throw') throw new Error('transport down');
        if (selected === 'rejected') {
          return { ok: false, error: 'channel_not_found' };
        }
        return { ok: true, ts: `100.${posts}`, channel: payload.channel };
      },
    };
  },
}));

mock.module('@slack/webhook', () => ({
  IncomingWebhook: class {
    async send(payload: unknown) {
      record('webhook', payload);
      const selected = process.env.SLACK_UNIT_WEBHOOK ?? 'ok';
      if (selected === 'throw') throw new Error('webhook down');
      if (selected === 'bad-text') return { text: 'invalid_payload' };
      return { text: 'ok' };
    }
  },
}));
