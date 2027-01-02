// The one place that runs a pattern taken from a corpus file
// (`triggers.command_pattern`, `topics.yml` `patterns:`) against a text.
//
// V8 backtracks, so a short pattern can run practically for ever on a given
// text, and the gates run synchronously inside the hooks. `node:vm` with a
// timeout interrupts the match. The RegExp is compiled and run inside the
// timed script; source, flags and text enter the context as values, never as
// script source.
const vm = require('node:vm');
const { singleLine } = require('./debug');
const { errorSummary } = require('./error-summary');

const PATTERN_LIMIT_MS = 100;
const EVALUATION_LIMIT_MS = 1000;

// One context and one script for the whole process, created on first use: a
// long-running process (the MCP server) keeps nothing per call.
let sandbox: { script: any; context: any } | undefined;

// A pattern that ran out of time or failed is reported once per process.
const reported = new Set<string>();

type PatternMatcher = (pattern: RegExp, text: string, label: string) => boolean;

// One matcher per gate evaluation: all its calls share one time budget. Once
// that is spent, every further call returns false without running anything,
// and one line on stderr says so. A pattern that runs out of time or throws is
// no match for that pattern only. `label` names the pattern's topic or file in
// the stderr line and must not carry the text.
function createPatternMatcher(): PatternMatcher {
  let remainingMs = EVALUATION_LIMIT_MS;

  const charge = (ms: number): void => {
    remainingMs -= ms;
    // Less than a whole millisecond left: no further pattern is run.
    if (remainingMs < 1) {
      process.stderr.write(
        `memory-router: the ${EVALUATION_LIMIT_MS} ms pattern budget of this evaluation is spent, later patterns of it are not run\n`,
      );
    }
  };

  return (pattern, text, label) => {
    // The vm timeout takes whole, positive milliseconds.
    const timeout = Math.min(PATTERN_LIMIT_MS, Math.floor(remainingMs));
    if (timeout < 1) return false;

    sandbox ??= {
      script: new vm.Script('new RegExp(source, flags).test(text)'),
      context: vm.createContext(Object.create(null)),
    };
    const { script, context } = sandbox;
    context.source = pattern.source;
    context.flags = pattern.flags;
    context.text = text;

    const start = performance.now();
    let matched = false;
    let granted = 0;
    try {
      matched = script.runInContext(context, { timeout });
    } catch (err: any) {
      const timedOut = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
      // A timer can fire a moment early: charge at least what was granted.
      if (timedOut) granted = timeout;
      if (!reported.has(label)) {
        reported.add(label);
        // Only the class of an error: its message can quote the pattern run.
        const cause = timedOut
          ? 'ran past its time limit'
          : `failed with ${errorSummary(err)}`;
        process.stderr.write(
          `memory-router: ${singleLine(label)} ${cause}, treated as no match\n`,
        );
      }
    } finally {
      context.text = '';
    }
    charge(Math.max(granted, performance.now() - start));
    return matched;
  };
}

module.exports = { createPatternMatcher };
