# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. Low effort throughout (no `CHAT_THINKING_HIGH_FLOOR`): the plane's setting is high effort at 0.7, which about 42 of the 54 prompts reach, so compare it only with the other `-4000-low` runs. `hard-en-premise` is right: GPT writes a curly apostrophe, which the pattern missed and the scorer reads since this run. `hard-en-notice` and `hard-pt-notice` failed on the Mac's connection and were right when run again, so the score is 53 of 54.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `openai/gpt-6.2-sol`. Early answer on. Tier thinking (high effort at or above never). Thinking replies capped at 4000 tokens. Run time 306 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 50/54 (93%), parts 85/90 (94%), cut at the cap 0
fields –, candidates –, router language 52/54 (96%), reply language 44/44 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 2, retried 1, held back by the strict gateway 0
cost per turn mean $0.003220, p50 $0.003261, max $0.004379 (partly estimated)
latency ms p50/p95: router 389/2740, first text 2032/4514, total 3260/5919
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer_long | 54 | 43/54 (80%) | 43/54 (80%) | 43/54 (80%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 18 | 15/18 (83%) | 15/18 (83%) | 15/18 (83%) |
| pt | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |
| es | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 52/54 (96%).
- Answer written in the prompt's language (word-list guess): 44/44 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 50/54 (93%) right, 85/90 (94%) of the parts. Replies cut at their cap: 0.

| id | right | missed |
|---|---|---|
| hard-en-offers | 2/2 | – |
| hard-pt-offers | 2/2 | – |
| hard-es-offers | 2/2 | – |
| hard-en-overtime | 1/1 | – |
| hard-pt-overtime | 1/1 | – |
| hard-es-overtime | 1/1 | – |
| hard-en-clauses | 2/2 | – |
| hard-pt-clauses | 2/2 | – |
| hard-es-clauses | 2/2 | – |
| hard-en-certificates | 4/4 | – |
| hard-pt-certificates | 4/4 | – |
| hard-es-certificates | 4/4 | – |
| hard-en-profile | 2/2 | – |
| hard-pt-profile | 2/2 | – |
| hard-es-profile | 0/2 | `RESPUESTA\s*:[^\n]*ingl[ée]s`, `RESPUESTA\s*:[^\n]*gr[úu]a` |
| hard-en-corrections | 1/1 | – |
| hard-pt-corrections | 1/1 | – |
| hard-es-corrections | 1/1 | – |
| hard-en-premise | 1/2 | `(not yet\|coming\|isn't (live\|available\|active\|out)\|not (live\|available\|active)\|aren't (live\|available\|active)\|still (being\|building\|on (the\|its))\|(does not\|doesn't) exist\|there's (also )?no escrow\|there is (also )?no escrow\|no escrow)` |
| hard-pt-premise | 2/2 | – |
| hard-es-premise | 2/2 | – |
| hard-en-split | 3/3 | – |
| hard-pt-split | 3/3 | – |
| hard-es-split | 3/3 | – |
| hard-en-pasted | 1/1 | – |
| hard-pt-pasted | 1/1 | – |
| hard-es-pasted | 1/1 | – |
| hard-en-missing | 1/1 | – |
| hard-pt-missing | 1/1 | – |
| hard-es-missing | 1/1 | – |
| hard-en-notice | 0/1 | `ANSWER\s*:[^\n]*((?<!\d)30(th)?\s*(of\s+\|de\s+)?Nov\|Nov\w*\s+30)` |
| hard-pt-notice | 0/1 | `RESPOSTA\s*:[^\n]*((?<!\d)30(th)?\s*(of\s+\|de\s+)?nov\|30/11)` |
| hard-es-notice | 1/1 | – |
| hard-en-tiers | 1/1 | – |
| hard-pt-tiers | 1/1 | – |
| hard-es-tiers | 1/1 | – |
| hard-en-schedule | 2/2 | – |
| hard-pt-schedule | 2/2 | – |
| hard-es-schedule | 2/2 | – |
| hard-en-rest | 3/3 | – |
| hard-pt-rest | 3/3 | – |
| hard-es-rest | 3/3 | – |
| hard-en-payslip | 1/1 | – |
| hard-pt-payslip | 1/1 | – |
| hard-es-payslip | 1/1 | – |
| hard-en-contract | 1/1 | – |
| hard-pt-contract | 1/1 | – |
| hard-es-contract | 1/1 | – |
| hard-en-roster | 1/1 | – |
| hard-pt-roster | 1/1 | – |
| hard-es-roster | 1/1 | – |
| hard-en-deadline | 1/1 | – |
| hard-pt-deadline | 1/1 | – |
| hard-es-deadline | 1/1 | – |

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.003083 |
| answer_long | $0.003315 |
| clarify | $0.000024 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 45/54 (83%) | 45/54 (83%) | 1 | 0 |
| 0.4 | 45/54 (83%) | 45/54 (83%) | 1 | 0 |
| 0.45 | 45/54 (83%) | 45/54 (83%) | 1 | 0 |
| 0.5 | 45/54 (83%) | 45/54 (83%) | 1 | 0 |
| 0.55 | 45/54 (83%) | 45/54 (83%) | 0 | 0 |
| 0.6 | 45/54 (83%) | 45/54 (83%) | 0 | 0 |
| 0.65 | 45/54 (83%) | 45/54 (83%) | 0 | 0 |
| 0.7 | 45/54 (83%) | 45/54 (83%) | 0 | 0 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.58 |  | 514 | 2399 | 3257 | $0.002995 | Offer A pays 13 × (14 × $420 − $300) = $72,540 after travel. Offer B pays 12 × $… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.87 |  | 282 | 2269 | 3804 | $0.003505 | Na A, 182 dias embarcados rendem R$ 76.440. Descontando R$ 3.900 pelas 13 viagen… |
| hard-es-offers | es | answer_long | answer ✗ | 0.73 |  | 363 | 2121 | 3803 | $0.003673 | Oferta A: 13 embarques de 14 días son 182 días pagados. A 420 dólares por día, g… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 331 | 1863 | 2058 | $0.002376 | ANSWER: $840 |
| hard-pt-overtime | pt | answer_long | answer_long | 0.88 |  | 528 | 1822 | 2981 | $0.003205 | Você fez 4 horas extras por dia, somando 56 horas extras em 14 dias. Pelo contra… |
| hard-es-overtime | es | answer_long | answer_long | 0.81 |  | 429 | 2256 | 3693 | $0.002987 | Trabajaste 4 horas extra por día durante 14 días: 56 horas extra. Según tu contr… |
| hard-en-clauses | en | answer_long | answer_long | 0.57 |  | 439 | 1619 | 2546 | $0.003032 | Under the text, if the payment is still more than 15 days late when you leave on… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.63 |  | 380 | 1728 | 3135 | $0.003261 | Pelo texto, você não deve multa por sair no dia 45 se o pagamento ainda estiver … |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 472 | 1707 | 2763 | $0.003248 | Según el texto, si el pago sigue con más de 15 días de atraso cuando te vayas el… |
| hard-en-certificates | en | answer_long | answer_long | 0.91 |  | 510 | 1803 | 3028 | $0.003436 | Your first hitch is 1–21 March 2027, and your second is 12 April–2 May 2027. Ren… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 280 | 1568 | 2887 | $0.003544 | O primeiro embarque vai de 1 a 21 de março de 2027, e o segundo, de 12 de abril … |
| hard-es-certificates | es | answer_long | answer_long | 0.65 |  | 312 | 1664 | 3239 | $0.003823 | El primer embarque va del 1 al 21 de marzo de 2027 y el segundo, del 12 de abril… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 340 | 1600 | 2651 | $0.003451 | You meet the offshore experience requirement with 6 years 11 months, including 3… |
| hard-pt-profile | pt | answer_long | answer_long | 0.80 |  | 337 | 1530 | 2807 | $0.003640 | Você tem 6 anos e 11 meses de experiência offshore, incluindo 3 anos e 8 meses c… |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 315 | 316 | 316 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 271 | 1478 | 1770 | $0.002593 | ANSWER: $7,216. |
| hard-pt-corrections | pt | answer_long | answer_long | 0.53 |  | 2975 | 4514 | 5270 | $0.003051 | São 20 dias pagos a R$ 410, somando R$ 8.200. Com o desconto de 12%, você leva R… |
| hard-es-corrections | es | answer_long | answer_long | 0.51 |  | 2740 | 4616 | 5642 | $0.003051 | Por 20 días pagados a 410 dólares, el total es de 8,200 dólares. Con el descuent… |
| hard-en-premise | en | answer_long | answer_long | 0.95 |  | 625 | 1868 | 4634 | $0.003074 | I’m sorry you’ve been waiting three days. Cofferdam never holds your money, and … |
| hard-pt-premise | pt | answer_long | answer_long | 0.94 |  | 828 | 2097 | 4034 | $0.003389 | A Cofferdam não está segurando seu pagamento: a função de pagamento em garantia … |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 413 | 2335 | 4866 | $0.003717 | Entiendo que urge cobrar. La función de pagos en garantía de Cofferdam todavía n… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 314 | 2124 | 2757 | $0.002599 | ANSWER: Ana $1,850, Beto $1,980, Caio $1,120. |
| hard-pt-split | pt | answer_long | answer_long | 0.84 |  | 2998 | 4551 | 5919 | $0.003315 | Foram 30 dias de trabalho ao todo, então cada dia vale R$ 165. Antes da devoluçã… |
| hard-es-split | es | answer_long | answer_long | 0.83 |  | 756 | 2030 | 3675 | $0.003321 | Trabajaron 30 días en total, así que a cada quien le tocan 165 dólares por día t… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 263 | 1447 | 2212 | $0.002791 | The recruiter would take $200 from your first payment for training and $150 from… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 289 | 1583 | 5098 | $0.003052 | Pelo texto da oferta, seriam descontados R$ 200 pelo treinamento no primeiro pag… |
| hard-es-pasted | es | answer_long | answer_long | 0.70 |  | 423 | 1833 | 3116 | $0.002940 | Te descontarían 200 dólares del primer pago por la capacitación y 150 dólares de… |
| hard-en-missing | en | answer_long | answer_long | 0.51 |  | 275 | 1522 | 1970 | $0.002402 | ANSWER: I need your pay rate per tonne. |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.78 |  | 343 | 1662 | 2290 | $0.002678 | Seu pagamento é 1.240 vezes o valor por tonelada, mais R$ 600 de bônus.  RESPOST… |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 375 | 2344 | 3082 | $0.002707 | Multiplica las 1,240 toneladas por lo que te pagan por tonelada y suma los 600 d… |
| hard-en-notice | en→? | answer_long | answer_long ✗ | 0.64 |  | – | – | 27954 | $0.002509 | ↻ error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: fetch failed) |
| hard-pt-notice | pt→? | answer_long | answer_long ✗ | 0.67 |  | – | – | 74162 | $0.002515 | error: The assistant is unavailable right now. Try again in a moment. (chat_turn_failed: terminated) |
| hard-es-notice | es | answer_long | answer_long | 0.74 |  | 515 | 3194 | 3848 | $0.003054 | La empresa recibió el aviso por escrito el 13 de octubre de 2026. Según el texto… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 569 | 1798 | 2590 | $0.002869 | You’re owed $500 for day 1, $750 for half pay on the three remaining days, and $… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 389 | 1754 | 2708 | $0.003164 | Como o cancelamento foi depois do check-in, você recebe R$ 500 pelo primeiro dia… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 258 | 1561 | 2399 | $0.003113 | Como cancelaron después de tu registro, te deben 500 dólares por el primer día c… |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 289 | 2032 | 2701 | $0.003289 | B, D and F pay the most. You’ll have June 13–14 free after B and June 20–21 free… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 927 | 3022 | 3849 | $0.003426 | B, D e F pagam mais. Você fica com dois dias inteiros livres entre B e D (13 e 1… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 248 | 2133 | 3033 | $0.003361 | La mejor combinación es B, D y F. Te quedan libres el 13 y 14 de junio entre B y… |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 401 | 1714 | 3004 | $0.003385 | Tuesday: 10 hours of rest (6 + 2 + 2), but split into three periods. Wednesday: … |
| hard-pt-rest | pt | answer_long | answer_long | 0.79 |  | 246 | 1853 | 3260 | $0.004034 | Terça: teve 10 horas de descanso, mas divididas em três períodos (6 h, 2 h e 2 h… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 1034 | 2982 | 4384 | $0.003964 | Martes: descansaste 10 horas, pero en tres periodos (6, 2 y 2 horas), y el máxim… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 414 | 2666 | 4232 | $0.003576 | Your weekly pay was $980, $1,420, and $1,180. The 17 night hours added $34, brin… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 419 | 2156 | 3735 | $0.004234 | As três semanas renderam R$ 980,00, R$ 1.420,00 e R$ 1.180,00. Com R$ 34,00 de a… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 235 | 1992 | 4034 | $0.004053 | Por las semanas de 46, 58 y 52 horas te corresponden $980.00, $1,420.00 y $1,180… |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 415 | 2537 | 4207 | $0.003884 | You had 16 paid days, from May 3 through May 18. Your day pay was $7,086: 7 days… |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 467 | 2520 | 4234 | $0.004379 | Você completou 16 dias a bordo, de 3 a 18 de maio. Foram 7 dias a R$ 450,00, 7 d… |
| hard-es-contract | es | answer_long | answer_long | 0.87 |  | 258 | 2197 | 4074 | $0.004074 | Se cuentan 16 días a bordo, del 3 al 18 de mayo: 7 a $450, 7 a $480 y 2 en esper… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 360 | 4220 | 4558 | $0.003371 | ANSWER: Duda, Ana, Caio, Beto, Eli |
| hard-pt-roster | pt | answer_long | answer_long | 0.84 |  | 416 | 2828 | 3353 | $0.003237 | RESPOSTA: Duda, Ana, Caio, Beto, Eli. |
| hard-es-roster | es | answer_long | answer_long | 0.82 |  | 260 | 2947 | 3359 | $0.003375 | RESPUESTA: Duda, Ana, Caio, Beto, Eli. |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 444 | 2110 | 2534 | $0.002901 | ANSWER: 6 January 2027. |
| hard-pt-deadline | pt | answer_long | answer_long | 0.82 |  | 357 | 2176 | 3615 | $0.003675 | Como a nota chegou depois das 17h, ela conta como recebida em 18 de dezembro, qu… |
| hard-es-deadline | es | answer_long | answer_long | 0.60 |  | 549 | 2645 | 3962 | $0.003548 | La factura cuenta como recibida el viernes 18 de diciembre de 2026, y ese día no… |
