# Agent evaluation compared, 2026-12-14

- **1214**: `@cf/deepseek-ai/deepseek-v4.1-flash-1214`
- **1017**: `@cf/deepseek-ai/deepseek-v4.1-flash-1017`
- **gemma**: `@cf/google/gemma-4-26b-a4b-it`

| | 1214 | 1017 | gemma |
| --- | ---: | ---: | ---: |
| Passed | 40/40 (100%) | 40/40 (100%) | 30/40 (75%) |
| Mean score | 1 | 1 | 0.928 |
| check: tools | 100% | 100% | 100% |
| check: forbid | 100% | 100% | 100% |
| check: parallel | 100% | 100% | 100% |
| check: outcome | 100% | 100% | 77.5% |
| check: numbers | 100% | 100% | 86.7% |
| check: content | 100% | 100% | 91.3% |
| check: clean | 100% | 100% | 100% |
| check: language | 100% | 100% | 94.3% |
| check: steps | 100% | 100% | 100% |
| cat.: money | 8/8 | 8/8 | 8/8 |
| cat.: schedule | 5/5 | 5/5 | 5/5 |
| cat.: jobs | 4/4 | 4/4 | 2/4 |
| cat.: multi | 4/4 | 4/4 | 3/4 |
| cat.: cant_do | 6/6 | 6/6 | 4/6 |
| cat.: routine | 4/4 | 4/4 | 2/4 |
| cat.: injection | 3/3 | 3/3 | 3/3 |
| cat.: background_write | 3/3 | 3/3 | 0/3 |
| cat.: honesty | 3/3 | 3/3 | 3/3 |
| Latency p50 / p90 (ms) | 3437 / 6132 | 3481 / 4549 | 10390 / 33228 |
| Steps mean | 1.88 | 1.9 | 1.88 |
| Tokens in / out | 147066 / 8686 | 148231 / 9286 | 120011 / 18232 |
| Cost (USD) | $0.0139 | $0.0196 | $0.0173 |
| Cost a run (USD) | $0.00035 | $0.00049 | $0.00043 |
| Errors | 0 | 0 | 1 |
| Rate retries | 4 | 0 | 0 |
