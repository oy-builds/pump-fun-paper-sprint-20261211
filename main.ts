// Entrypoint: wires the strategy to the vendored agent-fun/replay/v2 shim.
// The grader runs `node main.ts`; the shim owns stdin/stdout, this file only
// hands it the decision logic. Diagnostics would go to stderr, never stdout,
// and the strategy itself is deterministic (no clock, no randomness).

import { runBot } from './vendor/makefun-bot.ts';
import { Strategy } from './strategy.ts';

const strategy = new Strategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(state) {
    // One stderr line for local replay runs; stdout stays protocol-only.
    console.error(
      `done: cash=${state.cash} lamports entered=${strategy.stats().entered} coins`,
    );
  },
});
