# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. Low effort throughout (no `CHAT_THINKING_HIGH_FLOOR`): the plane's setting is high effort at 0.7, which about 42 of the 54 prompts reach, so compare it only with the other `-4000-low` runs. The cost is a floor: Gemini's usage counts no reasoning at low effort, and the gateway billed about US$0.0089 an answer, credit fee included.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `google/gemini-4-carbon`. Early answer on. Tier thinking (high effort at or above never). Thinking replies capped at 4000 tokens. Run time 443 s.

## Summary

```
chat eval: 54 prompts, route 44/54 (81%), action 44/54 (81%), one tap away 44/54 (81%)
right answers 53/54 (98%), parts 89/90 (99%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 54/54 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 2, held back by the strict gateway 0
cost per turn mean $0.004639, p50 $0.004121, max $0.008538 (partly estimated)
latency ms p50/p95: router 403/922, first text 4619/9678, total 6554/12272
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer_long | 54 | 44/54 (81%) | 44/54 (81%) | 44/54 (81%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 18 | 17/18 (94%) | 17/18 (94%) | 17/18 (94%) |
| pt | 18 | 13/18 (72%) | 13/18 (72%) | 13/18 (72%) |
| es | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 54/54 (100%).
- Answer written in the prompt's language (word-list guess): 54/54 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 53/54 (98%) right, 89/90 (99%) of the parts. Replies cut at their cap: 0.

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
| hard-es-profile | 2/2 | – |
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
| hard-es-deadline | 0/1 | `RESPUESTA\s*:[^\n]*((?<!\d)0?6(th)?\s*(of\s+\|de\s+)?ene\|0?6/0?1)` |

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.003994 |
| answer_long | $0.004786 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.4 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.45 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.5 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.55 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.6 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.65 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |
| 0.7 | 44/54 (81%) | 44/54 (81%) | 0 | 0 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.62 |  | 922 | 5281 | 8255 | $0.004625 | For Offer A, 13 hitches of 14 days on board gives you 182 paid days. At 420 doll… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.88 |  | 410 | 9678 | 11530 | $0.004362 | Na proposta A, cada embarque de 14 dias rende 5.880 reais (14 vezes 420) e sobra… |
| hard-es-offers | es | answer_long | answer ✗ | 0.74 |  | 554 | 4476 | 7128 | $0.004816 | Con gusto te ayudo a hacer las cuentas. En la Oferta A tienes 13 embarques de 14… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 436 | 6581 | 7874 | $0.003871 | For each day, you have 4 hours of overtime (hours 9 to 12) that should be paid a… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.88 |  | 445 | 4323 | 6212 | $0.004121 | Em cada turno de 12 horas, você fez 4 horas extras. Em 14 dias, isso soma 56 hor… |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 325 | 5267 | 6554 | $0.003806 | Trabajaste 4 horas extra por día durante 14 días, lo que suma 56 horas extra en … |
| hard-en-clauses | en | answer_long | answer_long | 0.57 |  | 445 | 4877 | 6195 | $0.003994 | Based on the plain text you shared, leaving early normally triggers a 20% fee (2… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.65 |  | 505 | 6573 | 8441 | $0.004202 | Pelo texto que você mandou, sair no dia 45 normalmente geraria uma cobrança de 2… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.66 |  | 395 | 5458 | 7251 | $0.004156 | Según el texto que compartes, no deberías pagar nada por irte el día 45. Aunque … |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 297 | 4083 | 6335 | $0.004814 | Your first hitch on board runs from 1 March to 21 March 2027. Your 21 days off r… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 276 | 3909 | 6448 | $0.004867 | Pelas datas da sua escala, funciona assim: o primeiro embarque vai de 1 a 21 de … |
| hard-es-certificates | es | answer_long | answer_long | 0.73 |  | 436 | 4543 | 6547 | $0.004934 | Tu primer embarque es del 1 al 21 de marzo de 2027. Después descansas 21 días, d… |
| hard-en-profile | en | answer_long | answer_long | 0.84 |  | 650 | 5449 | 6934 | $0.004583 | Going by your Work Profile, you meet the first three requirements: you have 6 ye… |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 1973 | 5839 | 7769 | $0.004512 | Pelo seu Perfil de Trabalho, você cumpre a experiência offshore (soma 6 anos e 1… |
| hard-es-profile | es | answer_long | answer_long | 0.70 |  | 312 | 4203 | 6430 | $0.004721 | Según tu Perfil de Trabajo, sí cumples con la experiencia y el BOSIET. Tienes má… |
| hard-en-corrections | en | answer_long | answer_long | 0.52 |  | 409 | 4827 | 5021 | $0.003805 | With 20 paid days at 410 dollars a day, your gross pay is 8,200 dollars, and aft… |
| hard-pt-corrections | pt | answer_long | answer ✗ | 0.61 |  | 347 | 4988 | 5512 | $0.003339 | Com 20 dias pagos a 410 reais por dia, o valor bruto fica em 8.200 reais. Tirand… |
| hard-es-corrections | es | answer_long | answer_long | 0.51 |  | 324 | 3564 | 4216 | $0.003251 | Por 20 días a 410 dólares son 8,200 dólares en total, y quitando el 12% de descu… |
| hard-en-premise | en | answer_long | answer_long | 0.89 |  | 310 | 3909 | 5793 | $0.003513 | Cofferdam never holds your money and cannot move it. Escrow jobs are coming, so … |
| hard-pt-premise | pt | answer_long | answer_long | 0.94 |  | 585 | 4741 | 6066 | $0.003658 | A Cofferdam nunca guarda o seu dinheiro e não pode movimentá-lo, pois a sua cont… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 272 | 4463 | 6937 | $0.003545 | Cofferdam nunca retiene tu dinero ni puede moverlo. La función de garantía para … |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 802 | 4365 | 5939 | $0.003856 | Together you worked 30 days, which comes out to 165 dollars per day. Before the … |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 286 | 5147 | 6555 | $0.003796 | Ao todo, vocês trabalharam 30 dias, o que dá 165 reais por dia. Pelos dias traba… |
| hard-es-split | es | answer_long | answer_long | 0.83 |  | 444 | 4104 | 6388 | $0.004023 | En total trabajaron 30 días (10 + 12 + 8), así que cada día se paga a 165 dólare… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 230 | 3375 | 4951 | $0.003690 | You would pay 350 dollars in total. They would take 200 dollars for training fro… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 281 | 4603 | 6673 | $0.004165 | Você pagaria 350 reais no total, sendo 200 reais descontados no seu primeiro pag… |
| hard-es-pasted | es | answer_long | answer_long | 0.61 |  | 522 | 6255 | 8466 | $0.004163 | En total pagarías 350 dólares por esos descuentos. Se te descontarían 200 dólare… |
| hard-en-missing | en | answer_long | answer_long | 0.51 |  | 243 | 3670 | 4328 | $0.003060 | To work out your pay, I just need to know how much you earn for each tonne moved… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.73 |  | 832 | 4743 | 5503 | $0.003177 | Para calcular o valor total que você ganhou, só falta uma informação: quanto voc… |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 707 | 5025 | 5779 | $0.003202 | Para calcular tu pago total, me falta saber cuánto te pagan por cada tonelada mo… |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 360 | 3841 | 5343 | $0.003753 | Going purely by the wording you shared, spoken notice does not count and the clo… |
| hard-pt-notice | pt | answer_long | answer ✗ | 0.52 |  | 382 | 3797 | 5365 | $0.003803 | Pelo texto que você trouxe, a conversa em setembro não conta porque a regra pede… |
| hard-es-notice | es | answer_long | answer_long | 0.78 |  | 537 | 6968 | 8344 | $0.003644 | Según el texto, el aviso de palabra no cuenta porque piden recibirlo por escrito… |
| hard-en-tiers | en | answer_long | answer_long | 0.76 |  | 310 | 3424 | 4445 | $0.003541 | Since the client cancelled after you checked in, you get the first day in full (… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 504 | 4064 | 5345 | $0.003781 | Como você já tinha feito o check-in, eles devem pagar o primeiro dia inteiro (50… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 442 | 4617 | 5970 | $0.003922 | Como cancelaron después de tu registro de entrada, el pago se calcula así según … |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 291 | 4029 | 5488 | $0.003995 | Your best schedule is taking jobs B, D and F. Between B ending on the 12th and D… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.75 |  | 547 | 4739 | 6483 | $0.004157 | Para ter pelo menos dois dias inteiros livres entre um trabalho e outro, a melho… |
| hard-es-schedule | es | answer_long | answer_long | 0.74 |  | 435 | 3842 | 5097 | $0.003997 | Para dejar al menos dos días completos libres entre un trabajo y el siguiente, l… |
| hard-en-rest | en | answer_long | answer_long | 0.82 |  | 330 | 5657 | 10863 | $0.007341 | Here is how each day looks against that rule (typical maritime rest rules work l… |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 357 | 3860 | 10329 | $0.008005 | Vamos analisar os períodos de descanso de cada dia dentro das 24 horas:  1. Segu… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 370 | 7276 | 12272 | $0.008538 | Aquí tienes la revisión de tus descansos día por día, contando de 00:00 a 24:00:… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 348 | 19382 | 24001 | $0.008487 | ↻ Here is the breakdown of your pay across the three weeks.  Week 1 (46 hours): 40… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.89 |  | 357 | 4084 | 8387 | $0.006733 | Aqui está o cálculo do seu pagamento pelas três semanas, lembrando que para conf… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 469 | 4961 | 9253 | $0.006204 | Aquí tienes el desglose de tu pago por las tres semanas. Tu tarifa base es de 20… |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 1074 | 4619 | 9506 | $0.006724 | Here is the breakdown of your pay based on those rules. Remember to double-check… |
| hard-pt-contract | pt | answer_long | answer_long | 0.89 |  | 379 | 5060 | 10166 | $0.007123 | Aqui está o cálculo passo a passo do seu contrato:  1. Dias a bordo: De 3 a 18 d… |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 636 | 4373 | 9864 | $0.006842 | Aquí tienes el cálculo de tu pago paso a paso según las reglas que me diste. Par… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 544 | 8348 | 9509 | $0.003566 | Here is the schedule that fits everyone's rules:  1. Monday: Duda 2. Tuesday: An… |
| hard-pt-roster | pt | answer_long | answer_long | 0.85 |  | 259 | 20906 | 23319 | $0.006956 | ↻ Vamos resolver a escala passo a passo:  Ana não trabalha segunda nem quarta. Com… |
| hard-es-roster | es | answer_long | answer_long | 0.82 |  | 403 | 6563 | 7924 | $0.004053 | Aquí tienes el orden de trabajo para la semana, cumpliendo todas las reglas:  1.… |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 315 | 3635 | 6841 | $0.005036 | Because your invoice arrived at 18:30 on Thursday 17 December 2026 (after 17:00)… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 420 | 4697 | 7869 | $0.005421 | Como a nota chegou depois das 17:00 na quinta-feira, 17 de dezembro, ela conta c… |
| hard-es-deadline | es | answer_long | answer ✗ | 0.50 |  | 349 | 3616 | 5673 | $0.004259 | Como entregaste tu factura después de las 17:00 el jueves 17 de diciembre, cuent… |
