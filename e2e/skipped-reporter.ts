import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

/** The list reporter shows skipped tests without saying why. */
export default class SkippedReporter implements Reporter {
  private skipped: string[] = [];

  onTestEnd(test: TestCase, result: TestResult) {
    if (result.status !== 'skipped') return;
    const reason = test.annotations.find((note) => note.type === 'skip')?.description ?? 'no reason given';
    this.skipped.push(`SKIPPED ${test.title}: ${reason}`);
  }

  onEnd() {
    if (this.skipped.length) console.log('\n' + this.skipped.join('\n'));
  }
}
