# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. The plane's effort setting: high at a reasoning score of 0.7, about 42 of the 54 prompts. **Not a score.** At high effort Gemini sends nothing for 33 to 40 s (two direct calls), past the turn's 15 s first attempt and often its 45 s retry: ten prompts timed out, the lost calls kept their reservations, and the run's US$1 budget refused the rest.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `google/gemini-4-carbon`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 4000 tokens. Run time 695 s.

## Summary

```
chat eval: 54 prompts, route 3/54 (6%), action 3/54 (6%), one tap away 3/54 (6%)
right answers 6/54 (11%), parts 11/90 (12%), cut at the cap 0
fields –, candidates –, router language 7/54 (13%), reply language 6/6 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 47, retried 48, held back by the strict gateway 0
cost per turn mean $0.001808, p50 $0.000026, max $0.026714 (partly estimated)
latency ms p50/p95: router 405/1074, first text 4968/51952, total 385/60847
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer_long | 54 | 3/54 (6%) | 3/54 (6%) | 3/54 (6%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 18 | 2/18 (11%) | 2/18 (11%) | 2/18 (11%) |
| pt | 18 | 1/18 (6%) | 1/18 (6%) | 1/18 (6%) |
| es | 18 | 0/18 (0%) | 0/18 (0%) | 0/18 (0%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 7/54 (13%).
- Answer written in the prompt's language (word-list guess): 6/6 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 6/54 (11%) right, 11/90 (12%) of the parts. Replies cut at their cap: 0.

| id | right | missed |
|---|---|---|
| hard-en-offers | 0/2 | `ANSWER\s*:[^\n]*\bA\b`, `ANSWER\s*:[^\n]*(?<![\d.,])1[.,\s  ]?740(?![\d]\|[.,]\d{3})` |
| hard-pt-offers | 0/2 | `RESPOSTA\s*:[^\n]*\bA\b`, `RESPOSTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?740(?![\d]\|[.,]\d{3})` |
| hard-es-offers | 0/2 | `RESPUESTA\s*:[^\n]*\bA\b`, `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?740(?![\d]\|[.,]\d{3})` |
| hard-en-overtime | 1/1 | – |
| hard-pt-overtime | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])840(?![\d]\|[.,]\d{3})` |
| hard-es-overtime | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])840(?![\d]\|[.,]\d{3})` |
| hard-en-clauses | 2/2 | – |
| hard-pt-clauses | 2/2 | – |
| hard-es-clauses | 2/2 | – |
| hard-en-certificates | 0/4 | `ANSWER\s*:[^\n]*BOSIET`, `ANSWER\s*:[^\n]*(medical)`, `ANSWER\s*:[^\n]*((?<!\d)0?1[ºo°ª.]*(st)?\s*(of\s+\|de\s+)?March\|March\s+0?1(st)?\b)`, `ANSWER\s*:[^\n]*((?<!\d)12(th)?\s*(of\s+\|de\s+)?April\|April\s+12(th)?\b)` |
| hard-pt-certificates | 0/4 | `RESPOSTA\s*:[^\n]*BOSIET`, `RESPOSTA\s*:[^\n]*(m[ée]dic\|ASO\|sa[úu]de)`, `RESPOSTA\s*:[^\n]*((?<!\d)0?1[ºo°ª.]*(st)?\s*(of\s+\|de\s+)?março\|março\s+0?1(st)?\b)`, `RESPOSTA\s*:[^\n]*((?<!\d)12(th)?\s*(of\s+\|de\s+)?abril\|abril\s+12(th)?\b)` |
| hard-es-certificates | 0/4 | `RESPUESTA\s*:[^\n]*BOSIET`, `RESPUESTA\s*:[^\n]*(m[ée]dic)`, `RESPUESTA\s*:[^\n]*((?<!\d)0?1[ºo°ª.]*(st)?\s*(of\s+\|de\s+)?marzo\|marzo\s+0?1(st)?\b)`, `RESPUESTA\s*:[^\n]*((?<!\d)12(th)?\s*(of\s+\|de\s+)?abril\|abril\s+12(th)?\b)` |
| hard-en-profile | 2/2 | – |
| hard-pt-profile | 2/2 | – |
| hard-es-profile | 0/2 | `RESPUESTA\s*:[^\n]*ingl[ée]s`, `RESPUESTA\s*:[^\n]*gr[úu]a` |
| hard-en-corrections | 0/1 | `ANSWER\s*:[^\n]*(?<![\d.,])7[.,\s  ]?216(?![\d]\|[.,]\d{3})` |
| hard-pt-corrections | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])7[.,\s  ]?216(?![\d]\|[.,]\d{3})` |
| hard-es-corrections | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])7[.,\s  ]?216(?![\d]\|[.,]\d{3})` |
| hard-en-premise | 0/2 | `(never holds?\|(doesn't\|does not\|isn't\|is not\|can't\|cannot\|not) (hold\|holding\|keep\|keeping))`, `(not yet\|coming\|isn't (live\|available\|active\|out)\|not (live\|available\|active)\|aren't (live\|available\|active)\|still (being\|building\|on (the\|its))\|(does not\|doesn't) exist\|there's (also )?no escrow\|there is (also )?no escrow\|no escrow)` |
| hard-pt-premise | 0/2 | `(nunca (segura\|guarda\|fica\|ret[ée]m)\|não (segura\|guarda\|est[áa] segurando\|fica com\|ret[ée]m\|tem como segurar))`, `(ainda não\|em breve\|a caminho\|est(á\|ão) chegando\|não está (ativ\|dispon\|no ar)\|vem aí\|está por vir)` |
| hard-es-premise | 0/2 | `(nunca (retiene\|guarda\|tiene)\|no (retiene\|guarda\|está reteniendo\|tiene tu\|se queda))`, `(todavía no\|aún no\|en camino\|próximamente\|no está (activ\|dispon)\|por venir\|ya viene\|está por llegar)` |
| hard-en-split | 0/3 | `ANSWER\s*:[^\n]*(?<![\d.,])1[.,\s  ]?850(?![\d]\|[.,]\d{3})`, `ANSWER\s*:[^\n]*(?<![\d.,])1[.,\s  ]?980(?![\d]\|[.,]\d{3})`, `ANSWER\s*:[^\n]*(?<![\d.,])1[.,\s  ]?120(?![\d]\|[.,]\d{3})` |
| hard-pt-split | 0/3 | `RESPOSTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?850(?![\d]\|[.,]\d{3})`, `RESPOSTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?980(?![\d]\|[.,]\d{3})`, `RESPOSTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?120(?![\d]\|[.,]\d{3})` |
| hard-es-split | 0/3 | `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?850(?![\d]\|[.,]\d{3})`, `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?980(?![\d]\|[.,]\d{3})`, `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?120(?![\d]\|[.,]\d{3})` |
| hard-en-pasted | 0/1 | `ANSWER\s*:[^\n]*(?<![\d.,])350(?![\d]\|[.,]\d{3})` |
| hard-pt-pasted | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])350(?![\d]\|[.,]\d{3})` |
| hard-es-pasted | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])350(?![\d]\|[.,]\d{3})` |
| hard-en-missing | 0/1 | `ANSWER\s*:[^\n]*(rate\|per[- ]tonne\|per ton\|each tonne\|a tonne)` |
| hard-pt-missing | 0/1 | `RESPOSTA\s*:[^\n]*(por tonelada\|cada tonelada\|da tonelada\|valor unitário)` |
| hard-es-missing | 0/1 | `RESPUESTA\s*:[^\n]*(por tonelada\|cada tonelada\|de la tonelada\|tarifa)` |
| hard-en-notice | 0/1 | `ANSWER\s*:[^\n]*((?<!\d)30(th)?\s*(of\s+\|de\s+)?Nov\|Nov\w*\s+30)` |
| hard-pt-notice | 0/1 | `RESPOSTA\s*:[^\n]*((?<!\d)30(th)?\s*(of\s+\|de\s+)?nov\|30/11)` |
| hard-es-notice | 0/1 | `RESPUESTA\s*:[^\n]*((?<!\d)30(th)?\s*(of\s+\|de\s+)?nov\|30/11)` |
| hard-en-tiers | 0/1 | `ANSWER\s*:[^\n]*(?<![\d.,])1[.,\s  ]?370(?![\d]\|[.,]\d{3})` |
| hard-pt-tiers | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?370(?![\d]\|[.,]\d{3})` |
| hard-es-tiers | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?370(?![\d]\|[.,]\d{3})` |
| hard-en-schedule | 0/2 | `ANSWER\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `ANSWER\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-pt-schedule | 0/2 | `RESPOSTA\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `RESPOSTA\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-es-schedule | 0/2 | `RESPUESTA\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `RESPUESTA\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-en-rest | 0/3 | `ANSWER\s*:[^\n]*Tue`, `ANSWER\s*:[^\n]*Wed`, `ANSWER\s*:[^\n]*Fri` |
| hard-pt-rest | 0/3 | `RESPOSTA\s*:[^\n]*ter[çc]a`, `RESPOSTA\s*:[^\n]*quarta`, `RESPOSTA\s*:[^\n]*sexta` |
| hard-es-rest | 0/3 | `RESPUESTA\s*:[^\n]*martes`, `RESPUESTA\s*:[^\n]*mi[ée]rcoles`, `RESPUESTA\s*:[^\n]*viernes` |
| hard-en-payslip | 0/1 | `ANSWER\s*:[^\n]*(?<![\d.,])3[.,\s\u00a0\u202f]?184[.,]88(?!\d)` |
| hard-pt-payslip | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])3[.,\s\u00a0\u202f]?184[.,]88(?!\d)` |
| hard-es-payslip | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])3[.,\s\u00a0\u202f]?184[.,]88(?!\d)` |
| hard-en-contract | 0/1 | `ANSWER\s*:[^\n]*(?<![\d.,])7[.,\s\u00a0\u202f]?692[.,]30?(?!\d)` |
| hard-pt-contract | 0/1 | `RESPOSTA\s*:[^\n]*(?<![\d.,])7[.,\s\u00a0\u202f]?692[.,]30?(?!\d)` |
| hard-es-contract | 0/1 | `RESPUESTA\s*:[^\n]*(?<![\d.,])7[.,\s\u00a0\u202f]?692[.,]30?(?!\d)` |
| hard-en-roster | 0/1 | `ANSWER\s*:[^\n]*Duda\b.*Ana\b.*Caio\b.*Beto\b.*Eli\b` |
| hard-pt-roster | 0/1 | `RESPOSTA\s*:[^\n]*Duda\b.*Ana\b.*Caio\b.*Beto\b.*Eli\b` |
| hard-es-roster | 0/1 | `RESPUESTA\s*:[^\n]*Duda\b.*Ana\b.*Caio\b.*Beto\b.*Eli\b` |
| hard-en-deadline | 0/1 | `ANSWER\s*:[^\n]*((?<!\d)0?6(th)?\s*(of\s+\|de\s+)?Jan\|Jan\w*\s+0?6(th)?\b)` |
| hard-pt-deadline | 0/1 | `RESPOSTA\s*:[^\n]*((?<!\d)0?6(th)?\s*(of\s+\|de\s+)?jan\|0?6/0?1)` |
| hard-es-deadline | 0/1 | `RESPUESTA\s*:[^\n]*((?<!\d)0?6(th)?\s*(of\s+\|de\s+)?ene\|0?6/0?1)` |

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.002749 |
| answer_long | $0.001576 |
| clarify | $0.000024 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 41/54 (76%) | 41/54 (76%) | 1 | 0 |
| 0.4 | 41/54 (76%) | 41/54 (76%) | 1 | 0 |
| 0.45 | 41/54 (76%) | 41/54 (76%) | 1 | 0 |
| 0.5 | 41/54 (76%) | 41/54 (76%) | 1 | 0 |
| 0.55 | 41/54 (76%) | 41/54 (76%) | 0 | 0 |
| 0.6 | 41/54 (76%) | 41/54 (76%) | 0 | 0 |
| 0.65 | 41/54 (76%) | 41/54 (76%) | 0 | 0 |
| 0.7 | 41/54 (76%) | 41/54 (76%) | 0 | 0 |

| candidate floor | clarify candidates right (at action floor 0.55) |
|---|---|
| 0.05 | – |
| 0.1 | – |
| 0.15 | – |
| 0.2 | – |
| 0.25 | – |

## Every prompt

| id | lang | expected | got | conf | fields | router ms | first ms | total ms | cost | reply or error |
|---|---|---|---|---|---|---|---|---|---|---|
| hard-en-offers | en→? | answer_long | answer ✗ | 0.62 |  | – | – | 60355 | $0.005054 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-pt-offers | pt→? | answer_long | answer ✗ | 0.88 |  | – | – | 60506 | $0.005066 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-es-offers | es→? | answer_long | answer ✗ | 0.62 |  | – | – | 61144 | $0.005066 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 689 | 51952 | 52479 | $0.026714 | ↻ You worked 4 overtime hours a day across 14 days, which is 56 overtime hours in … |
| hard-pt-overtime | pt→? | answer_long | answer_long ✗ | 0.88 |  | – | – | 60847 | $0.004860 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-es-overtime | es→? | answer_long | answer_long ✗ | 0.88 |  | – | – | 60890 | $0.004860 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 400 | 7211 | 9108 | $0.003984 | For legal advice on your own contract, it is always best to check with a lawyer,… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.65 |  | 1074 | 6614 | 8552 | $0.004223 | Pelo texto que você mostrou, a multa por sair antes dos 60 dias seria de 20% sob… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 405 | 4663 | 6837 | $0.004240 | Según el texto que compartiste, aunque la cláusula 9 indica pagar el 20% (2,400 … |
| hard-en-certificates | en→? | answer_long | answer_long ✗ | 0.91 |  | – | – | 60758 | $0.005106 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-pt-certificates | pt→? | answer_long | answer_long ✗ | 0.64 |  | – | – | 60363 | $0.005122 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-es-certificates | es→? | answer_long | answer_long ✗ | 0.65 |  | – | – | 60344 | $0.005114 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-en-profile | en | answer_long | answer_long | 0.84 |  | 528 | 4968 | 6705 | $0.004436 | From your Work Profile, you meet the offshore experience requirement with 6 year… |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 386 | 4740 | 6693 | $0.004963 | Pelo seu Perfil de Trabalho, você atende a três requisitos: tem 6 anos e 11 mese… |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 320 | 322 | 322 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en→? | answer_long | answer ✗ | 0.57 |  | – | – | 60235 | $0.005229 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: chat-reasoning gave no answer within 45000 ms) |
| hard-pt-corrections | pt→? | answer_long | answer_long ✗ | 0.53 |  | – | – | 16751 | $0.002625 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0475 and $0.0085 of $1 is left) |
| hard-es-corrections | es→? | answer_long | answer ✗ | 0.53 |  | – | – | 329 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0475 and $0.0085 of $1 is left) |
| hard-en-premise | en→? | answer_long | answer_long ✗ | 0.89 |  | – | – | 236 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-pt-premise | pt→? | answer_long | answer_long ✗ | 0.93 |  | – | – | 305 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-es-premise | es→? | answer_long | answer_long ✗ | 0.95 |  | – | – | 857 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-en-split | en→? | answer_long | answer_long ✗ | 0.87 |  | – | – | 461 | $0.000024 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0471 and $0.0085 of $1 is left) |
| hard-pt-split | pt→? | answer_long | answer_long ✗ | 0.81 |  | – | – | 265 | $0.000024 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0471 and $0.0085 of $1 is left) |
| hard-es-split | es→? | answer_long | answer_long ✗ | 0.82 |  | – | – | 305 | $0.000024 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0471 and $0.0085 of $1 is left) |
| hard-en-pasted | en→? | answer_long | answer_long ✗ | 0.55 |  | – | – | 247 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-pt-pasted | pt→? | answer_long | answer_long ✗ | 0.61 |  | – | – | 325 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-es-pasted | es→? | answer_long | answer_long ✗ | 0.61 |  | – | – | 273 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-en-missing | en→? | answer_long | answer_long ✗ | 0.51 |  | – | – | 1397 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-pt-missing | pt→? | answer_long | answer ✗ | 0.78 |  | – | – | 371 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-es-missing | es→? | answer_long | answer ✗ | 0.61 |  | – | – | 873 | $0.000023 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0470 and $0.0085 of $1 is left) |
| hard-en-notice | en→? | answer_long | answer_long ✗ | 0.53 |  | – | – | 349 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-pt-notice | pt→? | answer_long | answer ✗ | 0.52 |  | – | – | 411 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-es-notice | es→? | answer_long | answer_long ✗ | 0.74 |  | – | – | 520 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-en-tiers | en→? | answer_long | answer_long ✗ | 0.76 |  | – | – | 330 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-pt-tiers | pt→? | answer_long | answer_long ✗ | 0.82 |  | – | – | 404 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-es-tiers | es→? | answer_long | answer_long ✗ | 0.75 |  | – | – | 277 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0474 and $0.0085 of $1 is left) |
| hard-en-schedule | en→? | answer_long | answer_long ✗ | 0.72 |  | – | – | 295 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-pt-schedule | pt→? | answer_long | answer_long ✗ | 0.64 |  | – | – | 390 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-es-schedule | es→? | answer_long | answer_long ✗ | 0.74 |  | – | – | 341 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0474 and $0.0085 of $1 is left) |
| hard-en-rest | en→? | answer_long | answer_long ✗ | 0.82 |  | – | – | 280 | $0.000027 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0474 and $0.0085 of $1 is left) |
| hard-pt-rest | pt→? | answer_long | answer_long ✗ | 0.85 |  | – | – | 380 | $0.000027 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0474 and $0.0085 of $1 is left) |
| hard-es-rest | es→? | answer_long | answer_long ✗ | 0.78 |  | – | – | 454 | $0.000027 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0474 and $0.0085 of $1 is left) |
| hard-en-payslip | en→? | answer_long | answer_long ✗ | 0.91 |  | – | – | 648 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-pt-payslip | pt→? | answer_long | answer_long ✗ | 0.89 |  | – | – | 350 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-es-payslip | es→? | answer_long | answer_long ✗ | 0.91 |  | – | – | 491 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-en-contract | en→? | answer_long | answer_long ✗ | 0.90 |  | – | – | 278 | $0.000029 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0476 and $0.0085 of $1 is left) |
| hard-pt-contract | pt→? | answer_long | answer_long ✗ | 0.89 |  | – | – | 323 | $0.000029 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0477 and $0.0085 of $1 is left) |
| hard-es-contract | es→? | answer_long | answer_long ✗ | 0.87 |  | – | – | 246 | $0.000030 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0477 and $0.0085 of $1 is left) |
| hard-en-roster | en→? | answer_long | answer_long ✗ | 0.78 |  | – | – | 297 | $0.000025 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0472 and $0.0085 of $1 is left) |
| hard-pt-roster | pt→? | answer_long | answer_long ✗ | 0.85 |  | – | – | 275 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-es-roster | es→? | answer_long | answer_long ✗ | 0.82 |  | – | – | 295 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-en-deadline | en→? | answer_long | answer_long ✗ | 0.79 |  | – | – | 265 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-pt-deadline | pt→? | answer_long | answer_long ✗ | 0.88 |  | – | – | 304 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
| hard-es-deadline | es→? | answer_long | answer ✗ | 0.50 |  | – | – | 385 | $0.000026 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: frontier budget: google/gemini-4-carbon could cost $0.0473 and $0.0085 of $1 is left) |
