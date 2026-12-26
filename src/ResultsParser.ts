// /* eslint-disable import/extensions */
/* eslint-disable no-control-regex */

import * as fs from 'fs';
import { TestCase } from '@playwright/test/reporter';
import {
  ArtifactLinksOptions,
  failure,
  FlakyTest,
  JSONResult,
  RunStatus,
  Spec,
  SummaryResults,
} from '.';
import { resolveArtifactLinks } from './ArtifactLinks';

export type testResult = {
  suiteName: string;
  name: string;
  file?: string;
  browser?: string;
  projectName: string;
  endedAt: string;
  reason: string;
  retry: number;
  retries: number;
  startedAt: string;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  expectedStatus?: 'passed' | 'failed' | 'skipped';
  tags?: string[];
  attachments?: {
    body: string | undefined | Buffer;
    contentType: string;
    name: string;
    path: string;
  }[];
};

export type testSuite = {
  testSuite: {
    title: string;
    tests: testResult[];
    testRunId?: number;
  };
};

export default class ResultsParser {
  private result: testSuite[];

  private testIdentities = new WeakMap<testResult, string>();

  private flakyTests = new Map<string, FlakyTest>();

  // Last completed attempt of each test, by suite title and test identity.
  private finalAttempts = new Map<string, Map<string, testResult>>();

  private runErrors: string[] = [];

  private runStatus?: RunStatus;

  addRunError(error: {
    message?: string;
    stack?: string;
    value?: string;
    snippet?: string;
  }): void {
    const reason = this.cleanseReason(
      [error.snippet, error.stack || error.message || error.value]
        .filter(Boolean)
        .join('\n'),
    );
    this.runErrors.push(reason || 'Unknown run-level error');
  }

  setRunStatus(status: RunStatus): void {
    this.runStatus = status;
  }

  private addRunInfo(summary: SummaryResults): SummaryResults {
    if (this.runStatus) summary.runStatus = this.runStatus;
    if (this.runErrors.length > 0) summary.runErrors = [...this.runErrors];
    return summary;
  }

  constructor(private artifactLinks?: ArtifactLinksOptions) {
    this.result = [];
  }

  setArtifactLinks(options?: ArtifactLinksOptions): void {
    this.artifactLinks = options;
  }

  async parseFromJsonFile(filePath: string) {
    this.flakyTests.clear();
    let data: string;
    let parsedData: JSONResult;
    try {
      data = fs.readFileSync(filePath, 'utf-8');
      parsedData = JSON.parse(data);
    } catch (error) {
      throw new Error('Failed to parse results', { cause: error });
    }

    const retries = parsedData.config.projects[0]?.retries || 0;
    let interrupted = false;
    for (const suite of parsedData.suites) {
      const suiteInterrupted = await this.parseTestSuite(suite, retries);
      interrupted = interrupted || suiteInterrupted;
    }
    for (const error of parsedData.errors || []) this.addRunError(error);

    const failures = await this.getFailures();
    const summary: SummaryResults = {
      passed: parsedData.stats.expected,
      failed: parsedData.stats.unexpected,
      flaky: parsedData.stats.flaky,
      skipped: parsedData.stats.skipped,
      failures,
      flakyTests: [...this.flakyTests.values()],
      tests: [],
    };

    for (const suite of this.result) {
      summary.tests = summary.tests.concat(suite.testSuite.tests);
    }

    // Playwright's JSON reporter does not serialize FullResult.status.
    // Global timeouts need the CLI override to distinguish them from failures.
    // Fail-fast can interrupt other workers, so recorded failures take priority.
    this.runStatus =
      summary.failed > 0 || this.runErrors.length > 0
        ? 'failed'
        : interrupted
          ? 'interrupted'
          : 'passed';
    return this.addRunInfo(summary);
  }

  async parseTestSuite(suites: any, retries: number): Promise<boolean> {
    let interrupted = false;
    // if it has direct specs
    if (suites.specs?.length > 0) {
      const testResults = await this.parseTests(
        suites.title,
        suites.specs,
        retries,
      );
      // Detect interruptions before same-named suites/tests are merged.
      interrupted = testResults.some((test) => test.status === 'interrupted');
      this.updateResults({
        testSuite: {
          title: suites.title ?? suites.file,
          tests: testResults,
        },
      });
    }

    if (suites.suites?.length > 0) {
      for (const suite of suites.suites) {
        const suiteInterrupted = await this.parseTestSuite(suite, retries);
        interrupted = interrupted || suiteInterrupted;
      }
    }
    return interrupted;
  }

  async parseTests(suiteName: any, specs: any, retries: number) {
    const testResults: testResult[] = [];

    for (const spec of specs) {
      for (const [testIndex, test] of spec.tests.entries()) {
        const { expectedStatus } = test;
        const testFile = test.location?.file ?? spec.file;
        // Calculate actual retries based on the maximum retry attempt for this test
        const maxRetryAttempt =
          test.results.length > 0
            ? Math.max(...test.results.map((r: any) => r.retry))
            : 0;
        const effectiveRetries = Math.max(maxRetryAttempt, retries);
        // JSON's test status is the final Playwright outcome, not an attempt status.
        // Use a per-spec/project/repetition identity independently of stored attempts.
        const identity = JSON.stringify([
          spec.id ?? [testFile, suiteName, spec.title, spec.line, spec.column],
          test.projectName,
          testIndex,
        ]);
        const expected = expectedStatus ?? 'passed';
        const completed = test.results.filter(
          (result: any) =>
            result.status !== 'skipped' && result.status !== 'interrupted',
        );
        const inferredFlaky =
          completed.some((result: any) => result.status === expected) &&
          completed.some((result: any) => result.status !== expected);
        const isFlaky = test.status ? test.status === 'flaky' : inferredFlaky;
        if (isFlaky) {
          this.flakyTests.set(identity, {
            suite: suiteName,
            test: ResultsParser.getTestName({
              name: spec.title,
              browser: test.projectName,
              projectName: test.projectName,
            }),
            projectName: test.projectName,
            file: testFile,
            retries: maxRetryAttempt,
          });
        } else {
          this.flakyTests.delete(identity);
        }
        for (const result of test.results) {
          testResults.push({
            suiteName,
            name: spec.title,
            file: testFile,
            status: result.status === 'unexpected' ? 'failed' : result.status,
            browser: test.projectName,
            projectName: test.projectName,
            retry: result.retry,
            retries: effectiveRetries,
            startedAt: result.startTime,
            endedAt: new Date(
              new Date(result.startTime).getTime() + result.duration,
            ).toISOString(),
            reason: result.error ? this.getFailure(result.error) : '',
            attachments: result.attachments,
            expectedStatus,
            tags: spec.tags,
          });
          this.testIdentities.set(
            testResults[testResults.length - 1],
            identity,
          );
        }
      }
    }
    return testResults;
  }

  // Playwright omits the snippet when an error has no source location, such as a
  // timeout. When the thrown value is not an Error, it reports only that value.
  getFailure(error: {
    message?: string;
    stack?: string;
    value?: string;
    snippet?: string;
  }) {
    const details = error.stack || error.message || error.value || '';
    return this.cleanseReason(
      error.snippet ? `${error.snippet}\r\n${details}` : details,
    );
  }

  getExpectedFailure(test: any) {
    const failureReason = test.annotations?.find((f) => f.type === 'fail');
    if (failureReason) {
      return failureReason.description;
    }
    return '';
  }

  async getParsedResults(allTests: Array<TestCase>): Promise<SummaryResults> {
    const failures = await this.getFailures();
    // use Playwright recommended way of extracting test stats:
    // https://github.com/microsoft/playwright/issues/27498#issuecomment-1766766335
    const stats = {
      expected: 0,
      skipped: 0,
      unexpected: 0,
      flaky: 0,
    };

    const flakyTests: FlakyTest[] = [];
    for (const test of allTests) {
      const outcome = test.outcome();
      ++stats[outcome];
      if (outcome === 'flaky') {
        const projectName = test.parent?.project?.()?.name;
        flakyTests.push({
          suite: test.parent.title,
          test: ResultsParser.getTestName({
            name: test.title,
            browser: projectName,
            projectName,
          }),
          projectName,
          file: test.location?.file,
          retries: Math.max(0, ...test.results.map((result) => result.retry)),
        });
      }
    }
    const summary: SummaryResults = {
      passed: stats.expected,
      failed: stats.unexpected,
      flaky: stats.flaky,
      skipped: stats.skipped,
      failures,
      flakyTests,
      tests: [],
    };
    for (const suite of this.result) {
      summary.tests = summary.tests.concat(suite.testSuite.tests);
    }
    return this.addRunInfo(summary);
  }

  async getFailures(): Promise<Array<failure>> {
    const failures: Array<failure> = [];
    for (const suite of this.result) {
      for (const test of this.finalAttempts
        .get(suite.testSuite.title)
        ?.values() ?? []) {
        if (test.status !== (test.expectedStatus ?? 'passed')) {
          const artifacts = resolveArtifactLinks(
            test.attachments,
            this.artifactLinks,
          );
          failures.push({
            suite: test.suiteName,
            test: ResultsParser.getTestName(test),
            failureReason: test.reason,
            ...(artifacts.length > 0 ? { artifacts } : {}),
          });
        }
      }
    }
    return failures;
  }

  static getTestName(failedTest: any) {
    const testName = failedTest.name;
    if (failedTest.browser && failedTest.projectName) {
      if (failedTest.browser === failedTest.projectName) {
        return `${testName} [${failedTest.browser}]`;
      }
      return `${testName} [Project Name: ${failedTest.projectName}] using ${failedTest.browser}`;
    }

    return testName;
  }

  // The configured retries do not identify the final attempt: they can differ
  // per project, and maxFailures can stop a run before they are used up.
  // Like Playwright, ignore attempts that were skipped or interrupted.
  private recordFinalAttempts(suiteTitle: string, tests: testResult[]) {
    const attempts = this.finalAttempts.get(suiteTitle) ?? new Map();
    this.finalAttempts.set(suiteTitle, attempts);
    for (const test of tests) {
      if (test.status === 'skipped' || test.status === 'interrupted') continue;
      const identity = this.testIdentity(test);
      if (test.retry >= (attempts.get(identity)?.retry ?? 0)) {
        attempts.set(identity, test);
      }
    }
  }

  updateResults(data: { testSuite: any }) {
    if (data.testSuite.tests.length > 0) {
      this.recordFinalAttempts(data.testSuite.title, data.testSuite.tests);
      const resIndex = this.result.findIndex(
        (res) => res.testSuite.title === data.testSuite.title,
      );
      if (resIndex > -1) {
        for (const test of data.testSuite.tests) {
          const testIndex = this.result[resIndex].testSuite.tests.findIndex(
            (tes) => this.testIdentity(tes) === this.testIdentity(test),
          );
          if (testIndex > -1) {
            this.result[resIndex].testSuite.tests[testIndex] = test;
          } else {
            this.result[resIndex].testSuite.tests.push(test);
          }
        }
      } else {
        this.result.push(data);
      }
    }
  }

  private testIdentity(test: testResult): string {
    return (
      this.testIdentities.get(test) ??
      JSON.stringify([test.file, test.projectName, test.name])
    );
  }

  addTestResultFromJson({
    suiteName,
    spec,
    testCase,
    projectBrowserMapping,
    retries,
  }: {
    suiteName: any;
    spec: Spec;
    testCase: any;
    projectBrowserMapping: any;
    retries: number;
  }) {
    const testResults: testResult[] = [];
    const projectSettings = this.determineBrowser(
      projectBrowserMapping[0].projectName,
      projectBrowserMapping,
    );
    for (const result of testCase.results) {
      testResults.push({
        suiteName,
        name: spec.title,
        status: result.status,
        browser: projectSettings.browser,
        projectName: projectSettings.projectName,
        retry: result.retry,
        retries,
        startedAt: new Date(result.startTime).toISOString(),
        endedAt: new Date(
          new Date(result.startTime).getTime() + result.duration,
        ).toISOString(),
        reason: this.safelyDetermineFailure(result),
        attachments: result.attachments,
        tags: spec.tags,
      });
    }
    this.updateResults({
      testSuite: {
        title: suiteName,
        tests: testResults,
      },
    });
  }

  addTestResult(suiteName: any, testCase: any, projectBrowserMapping: any) {
    const testResults: testResult[] = [];
    const projectSettings = this.determineBrowser(
      testCase._projectId,
      projectBrowserMapping,
    );
    for (const result of testCase.results) {
      testResults.push({
        suiteName,
        name: testCase.title,
        status: result.status,
        browser: projectSettings.browser,
        projectName: projectSettings.projectName,
        retry: result.retry,
        retries: testCase.retries,
        startedAt: new Date(result.startTime).toISOString(),
        endedAt: new Date(
          new Date(result.startTime).getTime() + result.duration,
        ).toISOString(),
        reason:
          testCase.expectedStatus === 'failed'
            ? this.getExpectedFailure(testCase)
            : this.safelyDetermineFailure(result),
        attachments: result.attachments,
        expectedStatus: testCase.expectedStatus,
        tags: testCase.tags,
      });
      if (testCase.id || testCase.location?.file) {
        this.testIdentities.set(
          testResults[testResults.length - 1],
          JSON.stringify([
            testCase.id ?? [
              testCase.location.file,
              testCase.location.line,
              testCase.location.column,
              projectSettings.projectName,
              testCase.title,
            ],
            testCase.repeatEachIndex,
          ]),
        );
      }
    }
    this.updateResults({
      testSuite: {
        title: suiteName,
        tests: testResults,
      },
    });
  }

  safelyDetermineFailure(result: {
    errors: any[];
    error: { message: string; stack: string };
  }): string {
    if (result.errors.length > 0) {
      const fullError = result.errors
        .map((e) => `${e.message}\r\n${e.stack ? e.stack : ''}\r\n`)
        .join();
      return this.cleanseReason(fullError);
    }
    return `${this.cleanseReason(
      result.error?.message,
    )} \n ${this.cleanseReason(result.error?.stack)}`;
  }

  cleanseReason(rawReaseon: string): string {
    const ansiRegex = new RegExp(
      '([\\u001B\\u009B][[\\]()#;?]*(?:(?:(?:[a-zA-Z\\d]*(?:;[-a-zA-Z\\d\\/#&.:=?%@~_]*)*)?\\u0007)|(?:(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-ntqry=><~])))',
      'g',
    );

    const ansiCleansed = rawReaseon ? rawReaseon.replace(ansiRegex, '') : '';
    const logsStripped = ansiCleansed
      .replace(
        /============================================================\n/g,
        '',
      )
      .replace(
        /============================================================\r\n/g,
        '',
      )
      .replace(
        /=========================== logs ===========================\n/g,
        '',
      );
    return logsStripped;
  }

  determineBrowser(
    projectName: string,
    browserMappings: { projectName: string; browser: string }[],
  ): {
    projectName: string;
    browser: string;
  } {
    const browserMapping = browserMappings.find(
      (mapping) => mapping.projectName === projectName,
    );
    if (browserMapping) {
      return {
        projectName: browserMapping.projectName,
        browser: browserMapping.browser,
      };
    }
    return {
      projectName: '',
      browser: '',
    };
  }
}
