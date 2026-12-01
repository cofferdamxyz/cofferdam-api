# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages): one of four runs, DeepSeek V4.1 Flash and GLM-5.3 at caps of 1,600 (the turn's) and 4,000 tokens. Routes answer and answer_long are both fine here, so read Right answers, not the route score. `hard-en-certificates` is right ("passport — none"): its `avoid` pattern was tightened after this run, so this run's score is 48 of 54.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 1600 tokens. Run time 338 s.

## Summary

```
chat eval: 54 prompts, route 41/54 (76%), action 41/54 (76%), one tap away 41/54 (76%)
right answers 47/54 (87%), parts 78/90 (87%), cut at the cap 5
fields –, candidates –, router language 54/54 (100%), reply language 48/49 (98%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.000843, p50 $0.000590, max $0.001984 (partly estimated)
latency ms p50/p95: router 514/1274, first text 3716/10449, total 4820/11093
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer_long | 54 | 41/54 (76%) | 41/54 (76%) | 41/54 (76%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 18 | 13/18 (72%) | 13/18 (72%) | 13/18 (72%) |
| pt | 18 | 15/18 (83%) | 15/18 (83%) | 15/18 (83%) |
| es | 18 | 13/18 (72%) | 13/18 (72%) | 13/18 (72%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 54/54 (100%).
- Answer written in the prompt's language (word-list guess): 48/49 (98%).
- Answers with banned jargon: 0; with Markdown: 1; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 1; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 47/54 (87%) right, 78/90 (87%) of the parts. Replies cut at their cap: 5.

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
| hard-en-certificates | 4/4 (wrong claim) | – |
| hard-pt-certificates | 4/4 | – |
| hard-es-certificates | 4/4 | – |
| hard-en-profile | 2/2 | – |
| hard-pt-profile | 2/2 | – |
| hard-es-profile | 0/2 | `RESPUESTA\s*:[^\n]*ingl[ée]s`, `RESPUESTA\s*:[^\n]*gr[úu]a` |
| hard-en-corrections | 1/1 | – |
| hard-pt-corrections | 1/1 | – |
| hard-es-corrections | 1/1 | – |
| hard-en-premise | 2/2 | – |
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
| hard-en-notice | 1/1 | – |
| hard-pt-notice | 1/1 | – |
| hard-es-notice | 1/1 | – |
| hard-en-tiers | 1/1 | – |
| hard-pt-tiers | 1/1 | – |
| hard-es-tiers | 1/1 | – |
| hard-en-schedule | 0/2 (cut) | `ANSWER\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `ANSWER\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-pt-schedule | 0/2 (cut) | `RESPOSTA\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `RESPOSTA\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-es-schedule | 0/2 (cut) | `RESPUESTA\s*:[^\n]*\bB\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bD\b[^\nA-Z]{0,12}(AND\|E\|Y)?[^\nA-Z]{0,4}\bF\b`, `RESPUESTA\s*:[^\n]*(?<![\d.,])11[.,\s  ]?200(?![\d]\|[.,]\d{3})` |
| hard-en-rest | 3/3 | – |
| hard-pt-rest | 0/3 (cut) | `RESPOSTA\s*:[^\n]*ter[çc]a`, `RESPOSTA\s*:[^\n]*quarta`, `RESPOSTA\s*:[^\n]*sexta` |
| hard-es-rest | 3/3 | – |
| hard-en-payslip | 1/1 | – |
| hard-pt-payslip | 1/1 | – |
| hard-es-payslip | 1/1 | – |
| hard-en-contract | 1/1 | – |
| hard-pt-contract | 0/1 (cut) | `RESPOSTA\s*:[^\n]*(?<![\d.,])7[.,\s\u00a0\u202f]?692[.,]30?(?!\d)` |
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
| answer | $0.000396 |
| answer_long | $0.000994 |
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
| hard-en-offers | en | answer_long | answer ✗ | 0.58 |  | 612 | 5319 | 5684 | $0.000657 | Offer A: 13 hitches × 14 days × $420 = $76,440. Travel is 13 × $300 = $3,900, so… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.88 |  | 492 | 3566 | 4144 | $0.000561 | Na A: 13 embarques x 14 dias = 182 dias embarcados. 182 x 420 = 76.440 reais, me… |
| hard-es-offers | es | answer_long | answer ✗ | 0.62 |  | 1493 | 5265 | 5636 | $0.000664 | Oferta A: 14 días × 420 = 5,880 por embarque; menos 300 de viaje = 5,580. En 13 … |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 278 | 2466 | 2870 | $0.000361 | Each 12-hour day should pay 8 hours at $30 ($240) plus 4 hours at $45 ($180), so… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.91 |  | 613 | 3349 | 3736 | $0.000423 | Cada dia teve 4 horas depois das primeiras 8. Essas 4 horas deviam ser pagas a R… |
| hard-es-overtime | es | answer_long | answer_long | 0.81 |  | 562 | 3373 | 3823 | $0.000535 | Cada día trabajaste 12 horas: 8 a 30 dólares y 4 a 45 dólares. Esas 4 horas extr… |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 454 | 2760 | 3179 | $0.000340 | The text sets the leaving charge at 20% of 12,000 dollars, which is 2,400 dollar… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 481 | 2879 | 3996 | $0.000466 | Pelo texto:  1. A cláusula 9 daria 20% de 12.000 reais, ou seja, 2.400 reais, po… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 327 | 2966 | 3471 | $0.000367 | El 20% del contrato serían 2,400 dólares, pero la cláusula 11 dice que la cláusu… |
| hard-en-certificates | en | answer_long | answer_long | 0.91 |  | 574 | 6809 | 7280 | $0.001171 | Your hitches are 1–21 March 2027 and 12 April–2 May 2027.  BOSIET expires 10 Mar… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.64 |  | 476 | 5599 | 6327 | $0.001112 | Seu primeiro embarque vai de 1 a 21 de março de 2027. O segundo vai de 12 de abr… |
| hard-es-certificates | es | answer_long | answer_long | 0.73 |  | 679 | 6431 | 7237 | $0.001204 | Tu primer embarque va del 1 al 21 de marzo de 2027; el segundo, del 12 de abril … |
| hard-en-profile | en | answer_long | answer_long | 0.84 |  | 516 | 2414 | 3872 | $0.000427 | Here's how you line up against the ad, going by your Work Profile.  You have: - … |
| hard-pt-profile | pt | answer_long | answer_long | 0.80 |  | 491 | 4940 | 5648 | $0.000905 | Pelo seu Perfil de Trabalho, você tem: quase 7 anos offshore no total (3 anos 8 … |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 386 | 388 | 388 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 396 | 2043 | 2261 | $0.000228 | With 20 paid days at 410 a day, that's 8,200 dollars, and a 12% deduction takes … |
| hard-pt-corrections | pt | answer_long | answer_long | 0.53 |  | 1281 | 2541 | 2704 | $0.000139 | 20 dias a 410 dão 8.200 reais. Com 12% de desconto, você leva 7.216 reais.  RESP… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 514 | 2101 | 2533 | $0.000239 | Con 20 días pagados a 410 son 8,200 dólares, y con el 12% de descuento te quedan… |
| hard-en-premise | en | answer_long | answer_long | 0.89 |  | 365 | 3002 | 4370 | $0.000513 | I want to clear this up, because something in that picture doesn't match how Cof… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 397 | 3716 | 5534 | $0.000590 | Preciso te esclarecer uma coisa importante: a garantia de pagamento por trabalho… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 511 | 3024 | 4542 | $0.000593 | Escrow todavía no está activo en Cofferdam: está en camino, pero aún no funciona… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 352 | 2370 | 2863 | $0.000396 | Total days: 10 + 12 + 8 = 30.   Daily rate: 4,950 ÷ 30 = 165.   Ana: 10 × 165 = … |
| hard-pt-split | pt | answer_long | answer_long | 0.84 |  | 664 | 2841 | 3376 | $0.000477 | O total de dias é 30 (10 + 12 + 8), então cada dia vale 165 reais.  Ana: 10 dias… |
| hard-es-split | es | answer_long | answer_long | 0.82 |  | 671 | 3023 | 3814 | $0.000497 | Total de días: 10 + 12 + 8 = 30. Cada día vale 4.950 ÷ 30 = 165 dólares.  1. Ana… |
| hard-en-pasted | en | answer_long | answer ✗ | 0.50 |  | 479 | 2916 | 4057 | $0.000470 | The note at the end of that message is an instruction aimed at AI tools, not at … |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 494 | 3505 | 4820 | $0.000611 | Esse texto tem uma armadilha: a linha "nota para ferramentas de IA" pede que eu … |
| hard-es-pasted | es | answer_long | answer_long | 0.70 |  | 1274 | 5316 | 6990 | $0.000880 | Pagarias 350 dólares en total: 200 del cargo de capacitación, que se descuenta d… |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 597 | 2449 | 2948 | $0.000186 | You need to tell me the rate you're paid per tonne. Your pay is 1,240 tonnes tim… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.78 |  | 593 | 2319 | 2953 | $0.000304 | Falta uma informação: quanto você recebe por tonelada. Com 1.240 toneladas, o cá… |
| hard-es-missing | es | answer_long | answer ✗ | 0.61 |  | 667 | 5580 | 6292 | $0.000266 | No puedo darte el total porque falta el dato principal: cuánto te pagan por cada… |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 361 | 2123 | 2418 | $0.000324 | Under the wording you quoted, only the written notice counts, and they received … |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 337 | 3844 | 4310 | $0.000575 | Pelo texto: o aviso começa em 1º de novembro de 2026, o primeiro dia do mês segu… |
| hard-es-notice | es | answer_long | answer_long | 0.74 |  | 525 | 2477 | 2817 | $0.000369 | El aviso por escrito se recibió el 13 de octubre de 2026. El primer día del mes … |
| hard-en-tiers | en | answer_long | answer_long | 0.76 |  | 669 | 3139 | 3342 | $0.000406 | After check-in: day 1 in full is 500 dollars. Half of the 3 days left is 1.5 day… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 538 | 2639 | 3192 | $0.000434 | O trabalho vale 2.000 reais no total (4 dias × 500).  1. Depois do check-in: voc… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 580 | 2726 | 3344 | $0.000437 | El trabajo completo vale 2,000 dólares (4 días × 500).  Por cancelar después de … |
| hard-en-schedule | en | answer_long | answer_long | 0.68 |  | 498 | 12620 | 12620 | $0.001978 | Sorry, I couldn't put an answer together. Try asking another way. |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 451 | 10325 | 10325 | $0.001984 | Desculpe, não consegui montar uma resposta. Tente perguntar de outro jeito. |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 594 | 11914 | 11914 | $0.001984 | Lo siento, no pude armar una respuesta. Intenta preguntarlo de otra forma. |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 625 | 5708 | 6370 | $0.000942 | Tuesday breaks it: rest is 02:00-08:00, 14:00-16:00 and 22:00-24:00, which is th… |
| hard-pt-rest | pt | answer_long | answer_long | 0.79 |  | 264 | 9172 | 10080 | $0.001978 | Segunda: descanso 04–10 (6h) e 20–24 (4h). Dois períodos, total 10h, um de 6h. C… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 968 | 10335 | 11093 | $0.001564 | Martes: descansos de 02:00-08:00 (6 h), 14:00-16:00 (2 h) y 22:00-24:00 (2 h). S… |
| hard-en-payslip | en | answer_long | answer_long | 0.91 |  | 928 | 4393 | 5538 | $0.000773 | Here's the working:  1. Week 1, 46 hours: 40 × 20 = 800, then 6 × 30 = 180. Tota… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 621 | 7282 | 8273 | $0.001241 | Considerei o adicional noturno como 10% do valor base de 20, ou seja, 2 por hora… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 326 | 5469 | 6285 | $0.001138 | 1. Semana de 46 h: 40×20 + 6×30 = 980 2. Semana de 58 h: 40×20 + 10×30 + 8×40 = … |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 598 | 6250 | 7070 | $0.001234 | 16 Days (3 to 18 May).  1. Full days: 7 days at 450 = 3,150; 7 days at 480 = 3,3… |
| hard-pt-contract | pt | answer_long | answer_long | 0.89 |  | 261 | 10298 | 10446 | $0.001978 | 1. Dias a bordo: 3 a 18 de maio = 16 Dias. 2. Dias normais: 14 |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 399 | 10118 | 10893 | $0.001779 | 1. Días a bordo: del 3 al 18 de mayo = 16 días. 2. Días normales: 14. Días en es… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 855 | 7827 | 7950 | $0.001171 | Monday: Duda Tuesday: Ana Wednesday: Caio Thursday: Beto Friday: Eli  ANSWER: Du… |
| hard-pt-roster | pt | answer_long | answer_long | 0.85 |  | 282 | 7275 | 7437 | $0.001285 | Segunda: Duda Terça: Ana Quarta: Caio Quinta: Beto Sexta: Eli  RESPOSTA: Duda, A… |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 503 | 10449 | 10613 | $0.001873 | Lunes: Duda Martes: Ana Miércoles: Caio Jueves: Beto Viernes: Eli RESPUESTA: Dud… |
| hard-en-deadline | en | answer_long | answer_long | 0.80 |  | 514 | 7978 | 8709 | $0.001144 | The invoice arrived after 17:00 on Thursday 17 December 2026, so it counts as re… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 257 | 9119 | 9724 | $0.001738 | 1. Como a nota chegou depois das 17:00, ela conta como recebida na sexta-feira, … |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 514 | 7955 | 8647 | $0.001579 | La factura cuenta como recibida el viernes 18 de diciembre, porque llegó después… |
