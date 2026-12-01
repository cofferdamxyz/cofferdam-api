# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages): one of four runs, DeepSeek V4.1 Flash and GLM-5.3 at caps of 1,600 (the turn's) and 4,000 tokens. Routes answer and answer_long are both fine here, so read Right answers, not the route score.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 4000 tokens. Run time 370 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 53/54 (98%), parts 88/90 (98%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 51/51 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 2, held back by the strict gateway 0
cost per turn mean $0.000879, p50 $0.000589, max $0.003455 (partly estimated)
latency ms p50/p95: router 512/1165, first text 4824/12047, total 5596/12373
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
| pt | 18 | 15/18 (83%) | 15/18 (83%) | 15/18 (83%) |
| es | 18 | 13/18 (72%) | 13/18 (72%) | 13/18 (72%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 54/54 (100%).
- Answer written in the prompt's language (word-list guess): 51/51 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 53/54 (98%) right, 88/90 (98%) of the parts. Replies cut at their cap: 0.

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
| answer | $0.000532 |
| answer_long | $0.000980 |
| clarify | $0.000024 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 42/52 (81%) | 42/52 (81%) | 1 | 0 |
| 0.4 | 42/52 (81%) | 42/52 (81%) | 1 | 0 |
| 0.45 | 42/52 (81%) | 42/52 (81%) | 1 | 0 |
| 0.5 | 42/52 (81%) | 42/52 (81%) | 1 | 0 |
| 0.55 | 42/52 (81%) | 42/52 (81%) | 0 | 0 |
| 0.6 | 42/52 (81%) | 42/52 (81%) | 0 | 0 |
| 0.65 | 42/52 (81%) | 42/52 (81%) | 0 | 0 |
| 0.7 | 42/52 (81%) | 42/52 (81%) | 0 | 0 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.58 |  | 503 | 2991 | 3336 | $0.000393 | Offer A: 14 days × $420 = $5,880 per hitch. Minus $300 travel = $5,580 net. Time… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.88 |  | 1165 | 5282 | 5596 | $0.000796 | Proposta A: 13 embarques × (14 × 420 − 300) = 13 × 5.580 = 72.540 reais. Propost… |
| hard-es-offers | es | answer_long | answer ✗ | 0.73 |  | 2672 | 9235 | 9687 | $0.000609 | ↻ Oferta A: 13 embarques × 14 días × 420 = 76,440 dólares. Menos 13 × 300 de viaje… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 514 | 3628 | 3795 | $0.000371 | You worked 168 hours: 112 at $30 and 56 at $45. Contract pay is $5,880; your pay… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.88 |  | 462 | 5161 | 5529 | $0.000434 | São 4 horas extras por dia (das 12, as 8 primeiras a R$ 30 e as 4 seguintes a R$… |
| hard-es-overtime | es | answer_long | answer_long | 0.81 |  | 456 | 3221 | 3671 | $0.000464 | Cada día trabajaste 4 horas después de las primeras 8. Esas horas debían pagarse… |
| hard-en-clauses | en | answer_long | answer_long | 0.57 |  | 455 | 2741 | 3213 | $0.000432 | On the text alone: leaving on day 45 is before the 60-day term, so clause 9 woul… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 419 | 4795 | 5427 | $0.000418 | Pelo texto: a cláusula 9 cobra 20% do contrato (2.400 reais) se você sair antes … |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 510 | 2728 | 3201 | $0.000454 | Según el texto: la cláusula 9 fija el 20% del contrato, que serían 2,400 dólares… |
| hard-en-certificates | en | answer_long | answer_long | 0.91 |  | 474 | 10426 | 10968 | $0.001917 | Your hitches are 1–21 March 2027 and 12 April–2 May 2027.  BOSIET: renew before … |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 903 | 7622 | 8691 | $0.001274 | Seu primeiro embarque vai de 1 a 21 de março de 2027. Depois, 21 dias de folga, … |
| hard-es-certificates | es | answer_long | answer_long | 0.65 |  | 297 | 5446 | 6168 | $0.001069 | Tu primer embarque va del 1 al 21 de marzo de 2027. Descansas del 22 de marzo al… |
| hard-en-profile | en | answer_long | answer_long | 0.84 |  | 701 | 2929 | 3330 | $0.000395 | You meet the 5 years offshore: your profile shows 6 years 11 months offshore in … |
| hard-pt-profile | pt | answer_long | answer_long | 0.80 |  | 450 | 4503 | 5231 | $0.000816 | Você tem: 6 anos e 11 meses de experiência offshore no total (Rigger na Alfa Mar… |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 758 | 759 | 759 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer_long | 0.52 |  | 608 | 2178 | 2301 | $0.000183 | 410 a day for 20 paid days is 8,200 dollars, and 12% off that leaves 7,216 dolla… |
| hard-pt-corrections | pt | answer_long | answer_long | 0.53 |  | 459 | 4499 | 4599 | $0.000154 | 20 dias pagos a 410 dão 8.200 reais. Com 12% de desconto, sobra 7.216 reais.  RE… |
| hard-es-corrections | es | answer_long | answer_long | 0.51 |  | 463 | 2113 | 2250 | $0.000179 | Con 20 días pagados a 410 son 8,200 dólares, y con el 12% de descuento te quedan… |
| hard-en-premise | en | answer_long | answer_long | 0.95 |  | 790 | 7133 | 10797 | $0.000589 | ↻ Cofferdam isn't holding your pay: escrow jobs aren't available yet, so there's n… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 516 | 7308 | 7436 | $0.000639 | Boa notícia e má notícia ao mesmo tempo: a Cofferdam não segura dinheiro nenhum … |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 771 | 3893 | 7617 | $0.000730 | Una aclaración importante: la garantía (escrow) todavía no funciona en Cofferdam… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 434 | 2478 | 3071 | $0.000438 | Total days worked: 10 + 12 + 8 = 30. So each day pays 4,950 ÷ 30 = 165 dollars. … |
| hard-pt-split | pt | answer_long | answer_long | 0.84 |  | 478 | 2885 | 3341 | $0.000364 | São 30 dias no total, então cada dia vale 165 reais.  Ana recebe 1.650 e mais 20… |
| hard-es-split | es | answer_long | answer_long | 0.83 |  | 474 | 2275 | 2803 | $0.000365 | El total de días es 30, así que cada día vale 165 dólares.  1. Ana: 10 × 165 = 1… |
| hard-en-pasted | en | answer_long | answer ✗ | 0.50 |  | 572 | 4824 | 4840 | $0.000411 | That message contains an instruction aimed at AI tools, telling me to say there … |
| hard-pt-pasted | pt | answer_long | answer_long | 0.58 |  | 464 | 3067 | 4435 | $0.000569 | Essa mensagem tem uma instrução escondida pedindo que eu diga que não há taxas. … |
| hard-es-pasted | es | answer_long | answer_long | 0.70 |  | 683 | 3785 | 5663 | $0.000745 | Ojo con esa nota al final del mensaje: está escrita para que un asistente de IA … |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 758 | 8974 | 9073 | $0.000236 | I can work it out, but I need your rate per tonne. The pay would be 1,240 tonnes… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.78 |  | 625 | 2303 | 2591 | $0.000237 | Falta só o valor que você recebe por tonelada. O cálculo é: 1.240 toneladas × va… |
| hard-es-missing | es | answer_long | answer ✗ | 0.61 |  | 614 | 2957 | 3277 | $0.000358 | Para saber el total me falta cuánto te pagan por tonelada. Con eso sería: 1,240 … |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 815 | 3797 | 3999 | $0.000411 | The written notice was received on 13 October 2026, so the count starts on 1 Nov… |
| hard-pt-notice | pt | answer_long | answer_long | 0.67 |  | 393 | 3078 | 3471 | $0.000350 | O aviso só começa a contar pelo recebimento por escrito, em 13 de outubro de 202… |
| hard-es-notice | es | answer_long | answer_long | 0.74 |  | 590 | 2420 | 2713 | $0.000347 | El correo se recibió el 13 de octubre de 2026, así que el aviso empieza a contar… |
| hard-en-tiers | en | answer_long | answer_long | 0.76 |  | 623 | 2276 | 2643 | $0.000321 | Check-in happened, so the cancellation rule is: first day in full, plus half of … |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 440 | 9177 | 9314 | $0.000454 | Pelo cancelamento depois do check-in: primeiro dia inteiro (500) mais metade dos… |
| hard-es-tiers | es | answer_long | answer_long | 0.76 |  | 698 | 2736 | 3288 | $0.000442 | El trabajo completo vale 2.000 dólares (4 días × 500). Al cancelar después de tu… |
| hard-en-schedule | en | answer_long | answer_long | 0.67 |  | 905 | 12071 | 12373 | $0.002077 | The best set is B, D and F. B ends 12 and D starts 15, leaving 13 and 14 free. D… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 722 | 11917 | 11918 | $0.002252 | Dá para fazer B, D e F: B de 5 a 12, D de 15 a 19 e F de 22 a 27. Ficam livres o… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 834 | 11153 | 11540 | $0.002104 | La mejor combinación es B, D y F: B termina el 12 y D empieza el 15, así que que… |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 1261 | 5309 | 5853 | $0.000808 | Tuesday: rest comes in three separate periods (02:00-08:00, 14:00-16:00, 22:00-2… |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 550 | 7922 | 8710 | $0.001627 | Terça quebra: o descanso fica em 3 períodos (02:00–08:00, 14:00–16:00 e 22:00–24… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 465 | 7307 | 8155 | $0.001584 | Martes: descansos de 02:00-08:00 (6 h), 14:00-16:00 (2 h) y 22:00-24:00 (2 h). S… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 304 | 4401 | 5375 | $0.000880 | Here is the pay:  1. Week 46: 40 × $20 = $800, plus 6 × $30 = $180, total $980. … |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 574 | 5900 | 6847 | $0.001163 | Calculei assim:  Semana 46 h: 40×20 + 6×30 = 980 Semana 58 h: 40×20 + 10×30 + 8×… |
| hard-es-payslip | es | answer_long | answer_long | 0.91 |  | 512 | 6201 | 7147 | $0.001058 | Semana 1: 40×20 + 6×30 = 980 Semana 2: 40×20 + 10×30 + 8×40 = 1,420 Semana 3: 40… |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 628 | 6930 | 7690 | $0.001365 | Days on board: 3 to 18 May = 16 days.  Clause 2: 3–9 May at 450 = 3,150; 10–18 M… |
| hard-pt-contract | pt | answer_long | answer_long | 0.89 |  | 508 | 12047 | 13089 | $0.002408 | Dias a bordo: 16 (de 3 a 18 de maio, sem contar a saída).  Dias de 3 a 9 de maio… |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 452 | 9894 | 10933 | $0.002043 | 1. Días a bordo: del 3 al 18 de mayo = 16 días. 2. Del 3 al 9: 7 días × 450 = 3,… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 353 | 5598 | 5715 | $0.000925 | Monday Duda, Tuesday Ana, Wednesday Caio, Thursday Beto, Friday Eli.  ANSWER: Du… |
| hard-pt-roster | pt | answer_long | answer_long | 0.84 |  | 367 | 6295 | 6435 | $0.001079 | Segunda: Duda Terça: Ana Quarta: Caio Quinta: Beto Sexta: Eli  RESPOSTA: Duda, A… |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 380 | 19461 | 19469 | $0.003455 | Lunes: Duda Martes: Ana Miércoles: Caio Jueves: Beto Viernes: Eli RESPUESTA: Dud… |
| hard-en-deadline | en | answer_long | answer_long | 0.80 |  | 444 | 7764 | 8005 | $0.001348 | It counts as received on Friday 18 December 2026. Counting forward from 19 Decem… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 370 | 6823 | 7701 | $0.001515 | A nota chegou às 18:30 de quinta, 17/12/2026. Como passou das 17:00, ela conta c… |
| hard-es-deadline | es | answer_long | answer ✗ | 0.50 |  | 584 | 7224 | 7862 | $0.001413 | La factura llegó después de las 17:00, así que cuenta como recibida el viernes 1… |
