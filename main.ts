// Entrypoint for the Pump.fun 6H Paper Bot Sprint (agent-fun/replay/v2).

import { runReplayLoop } from './protocol.ts';
import { CleanSurvivorStrategy } from './strategy.ts';

const strategy = new CleanSurvivorStrategy();

await runReplayLoop({
  onHello(hello) {
    strategy.onHello(hello);
  },
  onBatch(batch, ctx) {
    return strategy.onBatch(batch, ctx);
  },
});
