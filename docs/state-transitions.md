# State transitions

This package has no interactive UI and no route state. The website is a static documentation page. The runtime has two domain machines that share one delivery machine: the Playwright reporter and the CLI.

Slack posts are not retried. Slack posts are not idempotent.

The tests in `tests/StateTransitions.spec.ts` lock the current behavior of the transitions that the older suite did not reach. This note does not change that behavior.

## 1. State inventory

| Machine       | State              | Type                    | Entry condition                                                                                            | Allowed events                                               |
| ------------- | ------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Reporter      | Unconfigured       | initial                 | The reporter is constructed with no options. `sendResults` stays `on-failure`.                             | Constructor options, `onBegin`                               |
| Reporter      | Configured         | normal                  | The constructor or `onBegin` calls `configure`. A missing `sendResults` becomes `always`.                  | `onBegin`, `onTestEnd`, `onError`, `onEnd`                   |
| Reporter      | Collecting         | normal                  | `onBegin` stores the suite, clears `logs`, and records project browsers. The result parser is not cleared. | `onTestEnd`, `onError`, `onEnd`                              |
| Reporter      | Rejected           | error, terminal         | `onEnd` calls `preChecks`, and `okToProceed` is false.                                                     | None. The same `onEnd` does not post to Slack.               |
| Reporter      | SkippedNoFailure   | terminal                | `sendResults` is `on-failure` and `hasRunFailure` is false.                                                | None. A repeated `onEnd` logs again and still does not post. |
| Reporter      | SkippedNoFlaky     | terminal                | `sendResults` is `on-flaky` and `flaky` is `0`. Failures do not override this skip.                        | None. No Slack post.                                         |
| Reporter      | SkippedNoTests     | terminal                | Passed, failed, flaky, skipped, failures, and tests are all empty, and `hasRunFailure` is false.           | None. No Slack post.                                         |
| CLI           | AwaitingInputs     | initial                 | The process starts with `--json-results` and `--config`.                                                   | `doPreChecks`                                                |
| CLI           | PrecheckFailed     | error, terminal         | A precheck returns `status: error`.                                                                        | None. The process exits `1`.                                 |
| CLI           | JsonReady          | normal                  | Prechecks return `status: ok`.                                                                             | Parse JSON, optional `--run-status`                          |
| CLI           | ParseFailed        | error, terminal         | `parseFromJsonFile` throws. This file does not call `process.exit`.                                        | None inside this package.                                    |
| CLI           | SkippedNoFailure   | terminal                | `sendResults` is `on-failure` and `hasRunFailure` is false.                                                | None. The process exits `0`.                                 |
| CLI           | SkippedNoFlaky     | terminal                | `sendResults` is `on-flaky` and `flaky` is `0`.                                                            | None. The process exits `0`.                                 |
| Delivery      | ProxyReady         | normal                  | `proxy` is set and the `undici` import succeeds.                                                           | One webhook send, or bot send                                |
| Delivery      | BlocksReady        | normal                  | The layout function returns blocks.                                                                        | `chat.postMessage` or `webhook.send`                         |
| Delivery      | LayoutFailed       | error, terminal         | The layout function or the proxy import throws. No catch surrounds that call.                              | None inside this package.                                    |
| Delivery      | WebhookAttempted   | terminal                | `IncomingWebhook.send` returns or throws inside `SlackWebhookClient`.                                      | None.                                                        |
| Delivery      | ParentPosted       | normal                  | A bot parent post returns `ok` with a `ts`.                                                                | Thread-chunk posts, failure-detail posts, next channel       |
| Delivery      | ParentRejected     | error                   | The parent post returns not `ok` or throws. The channel loop continues.                                    | The code still attempts thread work for that result row.     |
| Delivery      | ThreadChunksPosted | normal                  | Custom blocks after the split index are posted with `thread_ts`.                                           | Failure-detail posts when the reporter or CLI asks for them  |
| Delivery      | ThreadChunksFailed | error                   | A chunk post throws. The error is logged. The parent outcome string stays unchanged.                       | Later channels, then the CLI success check                   |
| Delivery      | DetailsAttached    | normal                  | `attachDetailsToThread` posts every non-empty chunk.                                                       | Next channel, then completion                                |
| Delivery      | DetailsFailed      | error                   | A detail chunk throws. The error is logged. The CLI success check ignores this outcome.                    | Next channel                                                 |
| Delivery      | DetailsOmitted     | terminal for the thread | There are no detail blocks, or `showInThread` is false.                                                    | Completion                                                   |
| Delivery      | BotFinished        | terminal                | Every channel parent attempt has an outcome.                                                               | Reporter logs JSON and returns. CLI exits from that result.  |
| CLI           | Exit0              | terminal                | Every bot parent outcome contains `✅ Message sent to`, or the webhook path finishes.                      | None.                                                        |
| CLI           | Exit1              | terminal                | At least one bot parent outcome does not contain `✅ Message sent to`.                                     | None.                                                        |
| Result record | Empty              | initial                 | A new `ResultsParser` is created.                                                                          | `addTestResult`, `addRunError`, `setRunStatus`, JSON parse   |
| Result record | Accumulating       | normal                  | A test attempt or a run error is stored.                                                                   | More attempts, `getParsedResults`, end of JSON parse         |
| Result record | SummaryReady       | terminal for the record | `getParsedResults` or `parseFromJsonFile` returns a summary.                                               | `hasRunFailure`, layout, send                                |

`hasRunFailure` is true when `failed > 0`. It is also true when `getRunStatus` is `failed`, `timedout`, or `interrupted`. `getRunStatus` keeps `failed` when `runErrors` is non-empty, including after `--run-status passed`.

A flaky-only run is not a failure. The reporter sends that run to `onSuccessChannels`, or to `channels` when the specific list is absent. The CLI has one channel list, `sendUsingBot.channels`.

## 2. Transitions

| From                               | Event                             | Guard                                                                                                           | To                                                | Post-condition                                                                                                                                  | Side effects                                                                                                      |
| ---------------------------------- | --------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Unconfigured                       | Construct with options            | Options are present.                                                                                            | Configured                                        | Fields from `configure` are stored.                                                                                                             | None.                                                                                                             |
| Unconfigured or Configured         | `onBegin`                         | Playwright supplies a config and a suite.                                                                       | Collecting                                        | `suite` is set and `logs` is empty.                                                                                                             | `configure` runs again when the Playwright config names SlackReporter.                                            |
| Collecting                         | `onTestEnd`                       | A test case exists.                                                                                             | Accumulating                                      | The suite result is updated.                                                                                                                    | `addTestResult`. No Slack call.                                                                                   |
| Collecting                         | `onError`                         | Playwright reports a run-level error.                                                                           | Accumulating                                      | One more run error is stored.                                                                                                                   | `addRunError`. A repeat stores another error.                                                                     |
| Collecting                         | `onEnd`                           | `sendResults` is `off`.                                                                                         | Rejected                                          | No Slack call.                                                                                                                                  | Log `Slack reporter is disabled`.                                                                                 |
| Collecting                         | `onEnd`                           | No webhook URL and no bot token.                                                                                | Rejected                                          | No Slack call.                                                                                                                                  | Log that no credential was found.                                                                                 |
| Collecting                         | `onEnd`                           | A webhook URL and a bot token are both present.                                                                 | Rejected                                          | No Slack call.                                                                                                                                  | Log that only one credential is allowed.                                                                          |
| Collecting                         | `onEnd`                           | A webhook URL is set and `showInThread` is true.                                                                | Rejected                                          | No Slack call.                                                                                                                                  | Log that threads require a bot token.                                                                             |
| Collecting                         | `onEnd`                           | `sendResults` is outside `always`, `on-failure`, `on-flaky`, and `off`.                                         | Rejected                                          | No Slack call.                                                                                                                                  | Log the invalid value. `configure` replaces a missing value with `always`.                                        |
| Collecting                         | `onEnd`                           | The bot token exists, `sendResults` is `always` or `on-flaky`, and success channels are missing.                | Rejected                                          | No Slack call.                                                                                                                                  | Log the missing success-channel message.                                                                          |
| Collecting                         | `onEnd`                           | The bot token exists, `sendResults` is `always`, `on-failure`, or `on-flaky`, and failure channels are missing. | Rejected                                          | No Slack call.                                                                                                                                  | Log the missing failure-channel message.                                                                          |
| Collecting                         | `onEnd`                           | `layout` or `layoutAsync` is present and is not a function.                                                     | Rejected                                          | No Slack call.                                                                                                                                  | Log the matching layout error.                                                                                    |
| Collecting                         | `onEnd`                           | `meta` is present and is not an array.                                                                          | Rejected                                          | No Slack call.                                                                                                                                  | Log `Meta is not an array`.                                                                                       |
| Collecting                         | `onEnd`                           | `maxNumberOfFlakyTestsToShow` is not a non-negative integer.                                                    | Rejected                                          | No Slack call.                                                                                                                                  | Log that validation error.                                                                                        |
| Collecting                         | `onEnd`                           | `artifactLinks` fails `ArtifactLinksSchema`.                                                                    | Rejected                                          | No Slack call.                                                                                                                                  | Log `Invalid artifactLinks`.                                                                                      |
| Collecting                         | `onEnd`                           | All `preChecks` pass.                                                                                           | SummaryReady                                      | Valid artifact options are stored on the parser.                                                                                                | `setRunStatus` when Playwright passed a result. `getParsedResults`.                                               |
| SummaryReady                       | Filter `on-failure`               | `hasRunFailure` is false.                                                                                       | SkippedNoFailure                                  | No Slack call.                                                                                                                                  | Log `no failures found`.                                                                                          |
| SummaryReady                       | Filter `on-flaky`                 | `flaky` is `0`.                                                                                                 | SkippedNoFlaky                                    | No Slack call.                                                                                                                                  | Log `no flaky tests found`.                                                                                       |
| SummaryReady                       | Empty-run filter                  | All counts, failures, and tests are empty, and `hasRunFailure` is false.                                        | SkippedNoTests                                    | No Slack call.                                                                                                                                  | Log `No tests found`. The CLI does not have this filter.                                                          |
| SummaryReady                       | Select webhook                    | `slackWebHookUrl` is set.                                                                                       | BlocksReady                                       | The bot branch is not used.                                                                                                                     | Optional proxy import. `new IncomingWebhook`.                                                                     |
| SummaryReady                       | Select bot                        | `slackWebHookUrl` is absent.                                                                                    | BlocksReady                                       | Failure routes to failure channels. Any other run routes to success channels.                                                                   | Optional proxy import. `new WebClient` with `slackOAuthToken` or `SLACK_BOT_USER_OAUTH_TOKEN`.                    |
| BlocksReady                        | Build blocks                      | `layout` is a function.                                                                                         | BlocksReady                                       | `layoutAsync` is ignored.                                                                                                                       | Call `layout(summary)`.                                                                                           |
| BlocksReady                        | Build blocks                      | `layout` is absent and `layoutAsync` is a function.                                                             | BlocksReady                                       | Blocks are the async result.                                                                                                                    | Await `layoutAsync(summary)`.                                                                                     |
| BlocksReady                        | Build default blocks              | Both layout functions are absent.                                                                               | BlocksReady                                       | With `showInThread`, the parent summary has empty failures, run errors, and flaky tests.                                                        | `generateBlocks`.                                                                                                 |
| BlocksReady                        | `webhook.send`                    | The webhook client is active.                                                                                   | WebhookAttempted                                  | The outcome is `ok`, the failed-URL text, or `error: ...`.                                                                                      | `IncomingWebhook.send`. Reporter logs the JSON. CLI logs the JSON, logs success, and exits `0` for every outcome. |
| BlocksReady                        | `chat.postMessage`                | `channelIds` is a non-empty array.                                                                              | ParentPosted or ParentRejected                    | One outcome is stored per channel.                                                                                                              | `WebClient.chat.postMessage`. A channel error does not stop the next channel.                                     |
| BlocksReady                        | `chat.postMessage`                | `channelIds` is null or undefined.                                                                              | LayoutFailed                                      | The error leaves `sendMessage`.                                                                                                                 | Throw `Channel ids [undefined] is not valid`.                                                                     |
| ParentPosted                       | Split custom blocks               | `sendCustomBlocksInThreadAfterIndex` is truthy and extra blocks remain.                                         | ThreadChunksPosted or ThreadChunksFailed          | The parent `ts` is the thread id.                                                                                                               | More `chat.postMessage` calls, at most 50 blocks each. `0` is falsy, so index `0` does not split.                 |
| ParentPosted or ThreadChunksPosted | `showInThread` follow-up          | `showInThread` is true and failures, run errors, or flaky tests exist.                                          | DetailsAttached, DetailsFailed, or DetailsOmitted | Detail blocks follow the same 50-block chunks.                                                                                                  | `attachDetailsToThread` for every parent result, including a parent that was not `ok`.                            |
| BotFinished                        | CLI parent check                  | Every parent outcome contains `✅ Message sent to`.                                                             | Exit0                                             | Thread errors do not change this decision.                                                                                                      | Log success and exit `0`.                                                                                         |
| BotFinished                        | CLI parent check                  | Any parent outcome lacks that text.                                                                             | Exit1                                             | The Playwright reporter does not inspect this text.                                                                                             | Log failure and exit `1`. The reporter only logs the JSON and returns.                                            |
| AwaitingInputs                     | `doPreChecks`                     | The JSON path or the config path does not exist.                                                                | PrecheckFailed                                    | No parse and no Slack call.                                                                                                                     | Log the missing-file message and exit `1`.                                                                        |
| AwaitingInputs                     | `doPreChecks`                     | The config is not valid JSON or fails `ZodCliSchema`.                                                           | PrecheckFailed                                    | No Slack call.                                                                                                                                  | Log `Config file is not valid`. Exit `1`.                                                                         |
| AwaitingInputs                     | `doPreChecks`                     | Either custom-layout source path does not exist.                                                                | PrecheckFailed                                    | No Slack call.                                                                                                                                  | Log the missing layout path. Exit `1`.                                                                            |
| AwaitingInputs                     | `doPreChecks`                     | Both `sendUsingBot` and `sendUsingWebhook` are set, or neither is set.                                          | PrecheckFailed                                    | No Slack call.                                                                                                                                  | Log the transport error. Exit `1`.                                                                                |
| AwaitingInputs                     | `doPreChecks`                     | Webhook mode includes `showInThread` or `sendCustomBlocksInThreadAfterIndex`.                                   | PrecheckFailed                                    | No Slack call.                                                                                                                                  | Log that the feature requires `sendUsingBot`. Exit `1`.                                                           |
| AwaitingInputs                     | `doPreChecks`                     | Bot mode has no `SLACK_BOT_USER_OAUTH_TOKEN`.                                                                   | PrecheckFailed                                    | No Slack call.                                                                                                                                  | Log the missing token. Exit `1`.                                                                                  |
| AwaitingInputs                     | `doPreChecks`                     | All CLI checks pass.                                                                                            | JsonReady                                         | Paths are absolute and the parsed config is kept.                                                                                               | Read and parse the config file.                                                                                   |
| JsonReady                          | `parseFromJsonFile`               | The file is readable JSON with `config`, `suites`, and `stats`.                                                 | SummaryReady                                      | The inferred status is `failed` when failures or run errors exist, otherwise `interrupted` when an attempt was interrupted, otherwise `passed`. | `readFileSync`, `JSON.parse`, suite walk.                                                                         |
| JsonReady                          | `--run-status`                    | The choice is `passed`, `failed`, `timedout`, or `interrupted`.                                                 | SummaryReady                                      | `runStatus` is overwritten. Run errors still make `getRunStatus` return `failed`.                                                               | No Slack call.                                                                                                    |
| SummaryReady                       | Import layout                     | `source` and `functionName` are both set.                                                                       | BlocksReady                                       | A missing function or import error yields the default layout.                                                                                   | Dynamic `import`. Log the failure. Continue.                                                                      |
| SummaryReady                       | Replace meta                      | A meta value starts with `__ENV`.                                                                               | BlocksReady                                       | A missing variable becomes the warning text inside the meta value.                                                                              | Read `process.env`. Log the warning. Continue.                                                                    |
| Empty                              | Record an attempt                 | The status is not `skipped` or `interrupted`, and `retry` is greater than or equal to the stored retry.         | Accumulating                                      | That attempt becomes the final attempt for its suite, file, project, and name.                                                                  | Update the in-memory map.                                                                                         |
| Accumulating                       | Record `skipped` or `interrupted` | The status is one of those two values.                                                                          | Accumulating                                      | The stored final attempt stays unchanged.                                                                                                       | The attempt can still appear in the suite test list.                                                              |
| Empty or Accumulating              | `setRunStatus`                    | The reporter received `FullResult.status`.                                                                      | Accumulating                                      | The new status replaces the old status.                                                                                                         | No Slack call.                                                                                                    |

`chat.postMessage` and `webhook.send` are not idempotent. A second `onEnd` or a second CLI run sends another message. The skip transitions are idempotent only with respect to Slack: they do not create a Slack message.

There is no application retry state. A rejected channel is recorded, and the loop moves to the next channel. Playwright retry numbers are test data, not delivery retries.

## 3. Invalid or ignored transitions

| State                                                             | Event                                                  | Expected behavior                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Rejected, SkippedNoFailure, SkippedNoFlaky, SkippedNoTests        | `chat.postMessage` or `webhook.send`                   | Do not call Slack.                                                                                      |
| Reporter webhook mode                                             | `showInThread`                                         | `preChecks` rejects the run before delivery.                                                            |
| CLI webhook mode                                                  | `showInThread` or `sendCustomBlocksInThreadAfterIndex` | `doPreChecks` exits `1` before delivery.                                                                |
| Reporter with both credentials                                    | `onEnd`                                                | Reject the run. Do not choose a transport.                                                              |
| CLI with both transports                                          | Startup                                                | Exit `1`. Do not send.                                                                                  |
| `sendResults: on-flaky` and `flaky === 0`                         | Failures or a failed run status                        | Skip the send. Do not route to failure channels.                                                        |
| `showInThread` false, or no failures, run errors, and flaky tests | `attachDetailsToThread`                                | The reporter and CLI do not call it.                                                                    |
| Detail generation returns no blocks                               | Thread post                                            | `attachDetailsToThread` returns an empty result and posts nothing.                                      |
| Custom layout is selected                                         | Default thread summary                                 | `showInThread` does not clear the parent blocks. `attachDetailsToThread` can still add a detail thread. |
| CLI webhook outcome is not `ok`                                   | Process completion                                     | Exit `0` after logging the outcome.                                                                     |
| Bot thread chunk or detail post fails                             | CLI success check                                      | Keep the parent outcome. Exit from the parent outcomes only.                                            |
| Parent post is not `ok`                                           | Thread follow-up                                       | Still pass that result row, including a missing `ts`, into the thread calls.                            |
| `sendCustomBlocksInThreadAfterIndex` is `0`                       | Block split                                            | Do not split, because the value is checked as truthy.                                                   |
| Final-attempt update                                              | `skipped` or `interrupted`                             | Do not replace the stored final attempt.                                                                |
| CLI config                                                        | `sendResults: off`                                     | `ZodCliSchema` rejects it. The reporter accepts `off`.                                                  |
| Collecting                                                        | Slack send before `onEnd`                              | No reporter event sends early.                                                                          |
| Reporter channel value is a string                                | Bot send                                               | The string has a length, so the empty-list check passes. The send loop posts one character at a time.   |

## 4. State diagrams

```mermaid
stateDiagram-v2
  [*] --> Unconfigured
  Unconfigured --> Configured: constructor options
  Unconfigured --> Collecting: onBegin
  Configured --> Collecting: onBegin
  Collecting --> Collecting: onTestEnd or onError
  Collecting --> Rejected: preChecks fail
  Collecting --> SkippedNoFailure: on-failure and no run failure
  Collecting --> SkippedNoFlaky: on-flaky and flaky is 0
  Collecting --> SkippedNoTests: empty run and no run failure
  Collecting --> WebhookAttempted: webhook URL
  Collecting --> ParentPosted: bot parent ok
  Collecting --> ParentRejected: bot parent not ok
  ParentPosted --> ThreadChunksPosted: truthy split index
  ParentPosted --> DetailsAttached: showInThread and details
  ParentRejected --> DetailsAttached: showInThread still uses the result row
  ThreadChunksPosted --> DetailsAttached: showInThread and details
  ParentPosted --> ReporterDone: no thread work
  WebhookAttempted --> ReporterDone
  DetailsAttached --> ReporterDone
  Rejected --> [*]
  SkippedNoFailure --> [*]
  SkippedNoFlaky --> [*]
  SkippedNoTests --> [*]
  ReporterDone --> [*]
```

```mermaid
stateDiagram-v2
  [*] --> AwaitingInputs
  AwaitingInputs --> PrecheckFailed: doPreChecks error
  AwaitingInputs --> JsonReady: status ok
  JsonReady --> ParseFailed: read or JSON parse throws
  JsonReady --> SummaryReady: parseFromJsonFile
  SummaryReady --> SkippedNoFailure: on-failure and no run failure
  SummaryReady --> SkippedNoFlaky: on-flaky and flaky is 0
  SummaryReady --> WebhookAttempted: sendUsingWebhook
  SummaryReady --> ParentPosted: sendUsingBot and parent ok
  SummaryReady --> ParentRejected: sendUsingBot and parent not ok
  WebhookAttempted --> Exit0: every webhook outcome
  ParentPosted --> Exit0: all parent outcomes are sent
  ParentRejected --> Exit1: any parent outcome is not sent
  PrecheckFailed --> [*]
  ParseFailed --> [*]
  SkippedNoFailure --> [*]
  SkippedNoFlaky --> [*]
  Exit0 --> [*]
  Exit1 --> [*]
```

The reporter machine ends by logging and returning. It does not set the Playwright process exit code from the Slack outcome.

## 5. Open questions

These are the gaps that block a reliable test of intent. Each one starts with what the source code does, then states what the source code does not decide. The tests in this change record the current behavior. They do not choose the product rule.

### Some CLI failures never choose an exit code

The CLI calls `process.exit` for a bad config, a skipped run, a finished webhook send, and a finished bot send. Three failures happen before any of those calls.

- `parseFromJsonFile` throws when it cannot read or parse the JSON file.
- A custom layout function throws while it builds blocks.
- The `undici` import throws when `proxy` is set and the import fails.

The CLI action is `async`, and the package depends on Commander 15. `cli.ts` does not catch those three errors, and it does not set `process.exitCode` for them. Commander or Node then decides whether the process exits, and which code it uses.

A test can observe the code this package produces today. A test cannot treat that code as a rule this package states.

### Only some bad JSON files use the parse error

`parseFromJsonFile` uses `Failed to parse results` for two cases: the file cannot be read, or `JSON.parse` fails. After a successful parse, the method reads `config.projects`, `suites`, and `stats` directly.

A file that is valid JSON but missing one of those fields throws a `TypeError` from that property access. The `try/catch` does not surround those reads, so the caller does not receive `Failed to parse results`.

### Reporter channel values are not checked as arrays

The CLI schema requires `sendUsingBot.channels` to be a non-empty array of strings. The reporter checks that a channel list is missing or empty. It does not check that the value is an array.

A string has a length, so a string can pass the empty-list check. The bot send then loops over that value. A string loop yields one character at a time, so each character is used as a channel id.

The source does not say whether a string channel is a user error that should be rejected.

### A second `onBegin` keeps old test results

`onBegin` saves the suite, clears `logs`, and applies the config again. It does not create a new `ResultsParser`, and it does not clear stored attempts or run errors.

Playwright normally calls `onBegin` once. This package has no guard for a second call. If a second `onBegin` happened, new test results would be merged with the results from the first run.

### A second `onEnd` sends another Slack message

Skip paths avoid Slack for that call. They do not remember that a message was already skipped or sent. `chat.postMessage` and `webhook.send` have no deduplication id.

A second `onEnd` with the same summary runs the same checks and can post again. The source does not say that Playwright emits `onEnd` once.

### Slack retries are outside this package

The channel loop catches a failed `chat.postMessage`, stores an outcome, and continues with the next channel. The webhook client catches a failed `webhook.send` and returns an error outcome. Neither client schedules another attempt.

`WebClient` is created with a token, a log level, and an optional fetch function. No retry count or retry delay is set. `@slack/web-api` may still retry inside the library. That behavior is not part of this state machine.

### A failed parent post can still start a thread

When `showInThread` is on and the summary has failures, run errors, or flaky tests, the reporter and the CLI loop over every parent result. The loop does not require `outcome` to contain `✅ Message sent to`.

A failed parent still supplies `channel` and `ts`. If Slack did not return `ts`, the thread call receives `thread_ts: undefined`. This package does not define what Slack does with that value.

The CLI success check looks only at parent outcomes. A thread error does not change exit code `0` when every parent was accepted. A thread error also does not change the reporter, because the reporter never reads those outcomes to fail the Playwright run.

### The thread split index has no numeric range

`sendCustomBlocksInThreadAfterIndex` is an optional number in the CLI schema. The reporter, the CLI, and `SlackClient` all use it as a truthy value. `0` is falsy, so index `0` leaves every custom block in the parent message.

A negative number is truthy. `Array.slice` accepts a negative start or end, and this package adds no check before the slice. The docs show a positive example, `3`, and do not describe `0` or a negative value.

### `fakeRequest` is a test hook

`SlackClient.sendMessage` and `attachDetailsToThread` accept `fakeRequest`. When it is present, the client calls it instead of `chat.postMessage`. Tests use it to return a fake Slack response.

The reporter and the CLI never pass `fakeRequest`. A user config cannot set it.

## 6. Recommendations

These recommendations are not implemented. The tests lock the behavior in the sections above.

Decide three product rules before treating the open questions as acceptance tests.

1. A failed CLI send should exit `1` for both transports. The bot path already does this when a parent post is not accepted. The webhook path logs the error and still exits `0`. Catch JSON parse errors, layout throws, and proxy-import throws in the CLI action, print the message, and exit `1`. A thread post that was requested and did not succeed should also exit `1`.

2. Reject bad input before any send. Require reporter channel lists to be non-empty arrays, as the CLI schema already does. Accept `sendCustomBlocksInThreadAfterIndex` only when it is a positive integer. Treat `0` and negative numbers as config errors. In `parseFromJsonFile`, treat a missing `config`, `suites`, or `stats` like an unreadable file: throw `Failed to parse results` and let the CLI exit `1`.

3. Start a thread only after the parent post is accepted. Call the thread methods only when that channel's outcome is a successful send and `ts` is present.

Keep the reporter as it is: log the Slack result and return. Playwright still owns that process.

Leave these alone until an external contract exists:

- Do not add a reset or a deduplication key for a second `onBegin` or `onEnd`. Playwright calls each once per reporter.
- Do not set a Slack retry count in this package. Assert that this package does not call the send again after a failure. Leave HTTP retries inside `@slack/web-api`.
- Do not add `fakeRequest` to the product model.

`cli.ts` is outside the `src/**/*.ts` coverage set. The five `src` branches that were unexecuted before this note are the suite title fallback, the empty final-attempt lookup, `browserName`, the unset bot log level, and a config error with no `message`.
