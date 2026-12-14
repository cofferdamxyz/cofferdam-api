# The Code Mode layer when off, 2026-12-14

No model call. 2000 calls of `my_payments({ period: 'week', direction: 'in' })` on the synthetic fixtures, after 200 warm-up calls, three rounds, the median kept. Written by `test/agent.eval.test.ts` (`AGENT_EVAL_LAYER_COST=1`).

| | µs a call |
| --- | ---: |
| gateway `call` alone | 75.3 |
| `codeLayer(...).direct` (off) | 72.6 |
| difference | -2.7 |

- Same result through the layer as through the gateway: yes.
- What the model is offered: off, the direct read tools, 3747 characters of function definitions; on, `cofferdam_code` alone, 7656 characters (the agent's `finish` is added either way).
- In production today an agent with Code Mode off never builds the layer (`registryTools` returns the direct tools when it has no executor), so its cost off is nothing at all; the row above is the cost for a consumer that routes its direct calls through `direct`.
