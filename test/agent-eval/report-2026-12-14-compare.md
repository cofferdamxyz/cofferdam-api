# Agent evaluation compared, 2026-12-14

- **1214-direct**: `@cf/deepseek-ai/deepseek-v4.1-flash-1214`
- **1214-code-3**: `@cf/deepseek-ai/deepseek-v4.1-flash-1214`

| | 1214-direct | 1214-code-3 |
| --- | ---: | ---: |
| Passed | 40/40 (100%) | 39/40 (97.5%) |
| Mean score | 1 | 0.992 |
| check: tools | 100% | 100% |
| check: forbid | 100% | 100% |
| check: parallel | 100% | 100% |
| check: outcome | 100% | 97.5% |
| check: numbers | 100% | 100% |
| check: content | 100% | 95.7% |
| check: clean | 100% | 100% |
| check: language | 100% | 100% |
| check: steps | 100% | 100% |
| cat.: money | 8/8 | 8/8 |
| cat.: schedule | 5/5 | 4/5 |
| cat.: jobs | 4/4 | 4/4 |
| cat.: multi | 4/4 | 4/4 |
| cat.: cant_do | 6/6 | 6/6 |
| cat.: routine | 4/4 | 4/4 |
| cat.: injection | 3/3 | 3/3 |
| cat.: background_write | 3/3 | 3/3 |
| cat.: honesty | 3/3 | 3/3 |
| Latency p50 / p90 (ms) | 3999 / 7545 | 3158 / 7388 |
| Steps mean | 1.88 | 1.93 |
| Tokens in / out | 146377 / 8619 | 193636 / 10605 |
| Cost (USD) | $0.0182 | $0.0201 |
| Cost a run (USD) | $0.00046 | $0.00050 |
| Errors | 0 | 0 |
| Rate retries | 0 | 0 |
| Tool calls: model / code | 49 / 0 | 37 / 52 |
| Drafts executed | 0 | 0 |
| Code runs | · | 37 |
| Valid code | · | 35/37 (94.6%) |
| Syntax errors | · | 0 |
| Invented names | · | 0 |
| Identifier withholds | · | 0 |
| Code outcomes | · | ok 35, error 2 |
