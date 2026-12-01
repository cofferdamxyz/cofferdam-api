# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. The plane's effort setting: high at a reasoning score of 0.7, about 42 of the 54 prompts.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `anthropic/claude-sonnet-5.5`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 4000 tokens. Run time 344 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 53/54 (98%), parts 88/90 (98%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 53/53 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.009874, p50 $0.009535, max $0.015011 (partly estimated)
latency ms p50/p95: router 367/952, first text 3604/6350, total 6302/8544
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
- Answer written in the prompt's language (word-list guess): 53/53 (100%).
- Answers with banned jargon: 0; with Markdown: 1; that declined to answer: 0.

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
| answer | $0.007331 |
| answer_long | $0.010694 |
| clarify | $0.000024 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 43/54 (80%) | 43/54 (80%) | 1 | 0 |
| 0.4 | 43/54 (80%) | 43/54 (80%) | 1 | 0 |
| 0.45 | 43/54 (80%) | 43/54 (80%) | 1 | 0 |
| 0.5 | 43/54 (80%) | 43/54 (80%) | 1 | 0 |
| 0.55 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.6 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.65 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.7 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.62 |  | 1805 | 6350 | 8099 | $0.009421 | Offer A pays more. Both offers have you on board 182 days a year, so the time of… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.88 |  | 638 | 3555 | 5665 | $0.009314 | Fazendo a conta:  Proposta A: 14 dias × 420 = 5.880 reais por embarque. Vezes 13… |
| hard-es-offers | es | answer_long | answer ✗ | 0.73 |  | 421 | 3604 | 5440 | $0.009595 | Oferta A: 1. 13 embarques x 14 días = 182 días a bordo 2. 182 x 420 = 76,440 dól… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 294 | 3286 | 5223 | $0.008831 | Going by your contract, you're owed 840 dollars. Here is the math:  1. Each day:… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.91 |  | 244 | 3505 | 6302 | $0.009535 | Pelo que você descreveu, faltam R$ 840,00 (valor bruto, antes de descontos).  1.… |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 651 | 3998 | 6316 | $0.010553 | Te deben 840 dólares, si el tiempo y medio se calcula por día como dice tu contr… |
| hard-en-clauses | en | answer_long | answer_long | 0.57 |  | 367 | 1502 | 4216 | $0.007142 | Going by the text alone: you would owe nothing, and clause 11 decides it.  Claus… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.63 |  | 546 | 1681 | 4216 | $0.007606 | Pelo texto, você não deveria nada por sair no dia 45.  A cláusula 9 diria que, a… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 311 | 1499 | 4085 | $0.007772 | Según el texto, no deberías nada por irte el día 45. Lo decide la cláusula 11.  … |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 358 | 6206 | 8544 | $0.013978 | Here are the hitch dates, counting 1 March as day 1:  1. Hitch 1: 1 March to 21 … |
| hard-pt-certificates | pt | answer_long | answer_long | 0.64 |  | 386 | 5266 | 7888 | $0.013271 | Pelas suas datas, o primeiro embarque vai de 1 a 21 de março de 2027 e o segundo… |
| hard-es-certificates | es | answer_long | answer_long | 0.73 |  | 545 | 5672 | 8136 | $0.012763 | Estas son las fechas de tus embarques:  1. Primer embarque: del 1 al 21 de marzo… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 297 | 1674 | 3738 | $0.007166 | Here is how your Work Profile lines up with the ad:  What you have: 1. Offshore … |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 294 | 5125 | 6939 | $0.011524 | Pelo seu Perfil de Trabalho:  O que você tem: 1. Pelo menos 5 anos offshore: sim… |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 304 | 304 | 304 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 399 | 2656 | 3360 | $0.005890 | With 20 paid days at 410 dollars, the gross is 8,200 dollars. A 12% deduction ta… |
| hard-pt-corrections | pt | answer_long | answer_long | 0.53 |  | 324 | 2403 | 3474 | $0.006199 | Com 20 dias pagos a 410 reais, o bruto é 8.200 reais. O desconto de 12% é 984 re… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 245 | 2525 | 3578 | $0.007016 | Con 20 días pagados a 410 dólares, el bruto es de 8,200 dólares. El descuento de… |
| hard-en-premise | en | answer_long | answer_long | 0.95 |  | 353 | 2854 | 4739 | $0.007627 | Cofferdam isn't holding your pay, and it can't. Your account is yours, and Coffe… |
| hard-pt-premise | pt | answer_long | answer_long | 0.94 |  | 545 | 3516 | 6622 | $0.010447 | Pelo que sei, a Cofferdam não está segurando esse dinheiro. Seu dinheiro fica na… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 238 | 2954 | 6190 | $0.009523 | Cofferdam no retiene tu dinero ni puede moverlo, así que no hay nada que nosotro… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 244 | 2514 | 3591 | $0.007107 | Here's how it works out.  1. Total days: 10 + 12 + 8 = 30, so each day is worth … |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 463 | 2585 | 4030 | $0.007324 | Total de dias: 10 + 12 + 8 = 30. Cada dia vale 4.950 ÷ 30 = 165 reais.  1. Ana: … |
| hard-es-split | es | answer_long | answer_long | 0.82 |  | 416 | 2466 | 3796 | $0.007582 | Son 30 días en total (10 + 12 + 8), así que cada día vale 4,950 ÷ 30 = 165 dólar… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 811 | 2117 | 4555 | $0.006747 | Your total would be 350 dollars: 200 for training, taken from your first pay, an… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 238 | 4510 | 7327 | $0.011550 | Pelo que está escrito, você pagaria R$ 350 no total, descontados do seu pagament… |
| hard-es-pasted | es | answer_long | answer_long | 0.69 |  | 354 | 4552 | 6953 | $0.011185 | Según el mensaje, pagarías 350 dólares en total, descontados de tus pagos:  1. C… |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 325 | 1554 | 3034 | $0.005279 | I can add the bonus, but I need your rate per tonne to finish the math.  The for… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.78 |  | 789 | 2759 | 4538 | $0.005731 | Para calcular, falta um dado: o valor que você recebe por tonelada.  A conta é a… |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 271 | 1384 | 2735 | $0.005687 | Me falta un dato: la tarifa por tonelada. Con las 1,240 toneladas que moviste y … |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 424 | 2675 | 4301 | $0.007169 | Going by the text you gave me, only the written notice counts, so the spoken not… |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 293 | 3438 | 5393 | $0.008400 | Pelo texto do contrato, o que vale é o recebimento por escrito pela empresa, ent… |
| hard-es-notice | es | answer_long | answer_long | 0.78 |  | 398 | 4884 | 6457 | $0.009517 | Según el texto de tu contrato, lo que cuenta es la fecha en que la empresa recib… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 552 | 2936 | 4320 | $0.007701 | You're owed 1,370 dollars. Here's how it works out:  1. The job is 4 days at 500… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 294 | 2954 | 4758 | $0.008252 | Pelas regras que você descreveu, o cliente lhe deve R$ 1.370. A conta é assim:  … |
| hard-es-tiers | es | answer_long | answer_long | 0.76 |  | 432 | 3051 | 5228 | $0.009497 | Con las condiciones que me das, el cálculo sale así:  1. Trabajo completo: 4 día… |
| hard-en-schedule | en | answer_long | answer_long | 0.70 |  | 698 | 6489 | 7696 | $0.012511 | The best combination is B, D and F, which pays 11,200 dollars in total.  1. B (J… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.75 |  | 261 | 5971 | 7576 | $0.013263 | Sim. Considerando que o próximo trabalho precisa começar pelo menos 3 dias depoi… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 445 | 5241 | 6373 | $0.011509 | La mejor combinación es B, D y F, que suma 11,200 dólares.  1. B (5 a 12): 5,050… |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 952 | 5122 | 6900 | $0.012341 | Three days break the rule:  Tuesday: you rested 10 hours in total (2:00-8:00, 14… |
| hard-pt-rest | pt | answer_long | answer_long | 0.79 |  | 351 | 4300 | 6215 | $0.012486 | Três dias quebram a regra: terça, quarta e sexta.  Terça: o descanso é 02:00-08:… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 455 | 5164 | 7243 | $0.013293 | Revisé cada día de 00:00 a 24:00:  Lunes: descansas 04-10 (6 h) y 20-24 (4 h). S… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 546 | 4230 | 6344 | $0.011141 | Here is the pay, step by step:  1. Week 1 (46 h): 40 x 20 = 800, plus 6 x 30 = 1… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 263 | 4223 | 6809 | $0.010985 | Fiz a conta assim:  1. Semana 1 (46 h): 40 × 20 = 800, mais 6 × 30 = 180. Total … |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 275 | 4473 | 7068 | $0.011527 | Esto sale de tu cálculo, paso por paso:  1. Semana 1 (46 h): 40 × 20 = 800, más … |
| hard-en-contract | en | answer_long | answer_long | 0.90 |  | 318 | 5413 | 7385 | $0.011480 | Here is how it works out:  1. Days on board: 3 to 18 May, which is 16 Days (19 M… |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 469 | 4354 | 6958 | $0.012464 | O total é 7.692,30 reais. Veja o cálculo:  1. Dias a bordo: de 3 a 18 de maio (o… |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 603 | 5275 | 7781 | $0.012147 | Su contrato paga 7,692.30 dólares en total. Así sale:  1. Días a bordo: del 3 al… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 1333 | 7411 | 9881 | $0.014610 | Here is the schedule:  Monday: Duda Tuesday: Ana Wednesday: Caio Thursday: Beto … |
| hard-pt-roster | pt | answer_long | answer_long | 0.84 |  | 495 | 5627 | 8675 | $0.015011 | Vamos por partes:  1. Ana só pode ficar na terça, quinta ou sexta (não pode segu… |
| hard-es-roster | es | answer_long | answer_long | 0.82 |  | 300 | 4905 | 7803 | $0.014549 | Aquí va el razonamiento, con lunes = 1 y viernes = 5:  1. Caio solo puede estar … |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 303 | 5552 | 7279 | $0.012642 | Here is how it works out:  1. 18:30 is after 17:00, so the invoice counts as rec… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.82 |  | 421 | 5008 | 7183 | $0.013323 | Vencimento em 6 de janeiro de 2027 (quarta-feira).  1. Sua nota chegou na quinta… |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 282 | 5380 | 7544 | $0.013976 | Vence el miércoles 6 de enero de 2027.  1. Llegó después de las 17:00 (a las 18:… |
