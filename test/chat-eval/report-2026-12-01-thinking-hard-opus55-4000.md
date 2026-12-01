# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. The plane's effort setting: high at a reasoning score of 0.7, about 42 of the 54 prompts.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `anthropic/claude-opus-5.5`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 4000 tokens. Run time 387 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 53/54 (98%), parts 88/90 (98%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 53/53 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.018470, p50 $0.017863, max $0.028364 (partly estimated)
latency ms p50/p95: router 412/821, first text 3861/6183, total 6868/9474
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

- Router language matches the prompt: 54/54 (100%).
- Answer written in the prompt's language (word-list guess): 53/53 (100%).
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
| answer | $0.013985 |
| answer_long | $0.019943 |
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
| hard-en-offers | en | answer_long | answer ✗ | 0.62 |  | 353 | 3648 | 6782 | $0.017388 | Here is the math for one year of 364 days.  Offer A (14 on, 14 off) 1. Days on b… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.87 |  | 534 | 3807 | 6063 | $0.016691 | A Proposta A paga mais no ano.  1. Proposta A: 13 embarques de 14 dias são 182 d… |
| hard-es-offers | es | answer_long | answer ✗ | 0.73 |  | 583 | 3602 | 6868 | $0.017863 | Oferta A 1. Días a bordo: 13 embarques x 14 días = 182 días 2. Pago: 182 x 420 =… |
| hard-en-overtime | en | answer_long | answer_long | 0.89 |  | 367 | 3488 | 5703 | $0.015433 | Here's how it works out:  1. Overtime hours: 14 days × 4 hours after the first 8… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.91 |  | 536 | 4531 | 6995 | $0.016904 | Pelo seu contrato, cada dia de 12 horas tem 8 horas normais e 4 horas extras.  1… |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 656 | 4103 | 7009 | $0.018122 | Te faltan 840 dólares. Así queda la cuenta:  1. Cada día trabajaste 8 horas norm… |
| hard-en-clauses | en | answer_long | answer_long | 0.57 |  | 486 | 2765 | 5727 | $0.015034 | Going only by the text you shared, you would owe nothing for leaving on day 45. … |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 322 | 3514 | 6600 | $0.017390 | Pelo texto, você não deveria nada por sair no dia 45.  1. A cláusula 9 prevê uma… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 299 | 3027 | 5506 | $0.016168 | Según el texto, no deberías nada.  1. La cláusula 9 te cobraría el 20% de 12,000… |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 332 | 5338 | 8694 | $0.021337 | Here's how your dates fall:  1. First hitch: 1 March to 21 March 2027 2. Time of… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.64 |  | 913 | 5047 | 8205 | $0.021476 | Pelas datas, ficaria assim:  1. Primeiro embarque: de 1 a 21 de março de 2027. 2… |
| hard-es-certificates | es | answer_long | answer_long | 0.73 |  | 473 | 5496 | 8660 | $0.023525 | Así quedan tus fechas:  1. Primer embarque: del 1 al 21 de marzo de 2027. 2. Des… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 339 | 3012 | 5324 | $0.017185 | Here's how your Work Profile lines up with the ad:  1. At least 5 years offshore… |
| hard-pt-profile | pt | answer_long | answer_long | 0.80 |  | 407 | 3591 | 7095 | $0.021910 | Pelo seu Perfil de Trabalho, você já cumpre três dos cinco requisitos.  O que vo… |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 436 | 436 | 436 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 284 | 2361 | 2864 | $0.010286 | With 20 paid days at 410 dollars a day, your gross is 8,200 dollars. The 12% ded… |
| hard-pt-corrections | pt | answer_long | answer ✗ | 0.61 |  | 332 | 2282 | 2962 | $0.010567 | Com 20 dias pagos a 410 reais, o bruto é 8.200 reais. Tirando 12% (984 reais), v… |
| hard-es-corrections | es | answer_long | answer_long | 0.51 |  | 639 | 3156 | 3783 | $0.011529 | Con 20 días pagados a 410 dólares tienes 8,200 dólares brutos. El descuento de 1… |
| hard-en-premise | en | answer_long | answer_long | 0.87 |  | 311 | 3786 | 6537 | $0.015504 | I understand waiting on pay is stressful, but Cofferdam isn't holding your money… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 263 | 3892 | 7039 | $0.018037 | Entendo a preocupação, mas a Cofferdam não está segurando o seu dinheiro. A Coff… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 455 | 5987 | 9230 | $0.020116 | Entiendo la preocupación, pero tu pago no puede estar retenido por Cofferdam. Co… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 256 | 3196 | 5494 | $0.014947 | Here is how it splits:  1. Total days worked: 10 + 12 + 8 = 30 days. 2. Pay per … |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 417 | 2859 | 5265 | $0.016030 | A divisão é proporcional aos dias trabalhados.  1. Total de dias: 10 + 12 + 8 = … |
| hard-es-split | es | answer_long | answer_long | 0.82 |  | 384 | 2919 | 5266 | $0.015392 | Son 30 días en total (10 + 12 + 8), así que cada día vale 4,950 ÷ 30 = 165 dólar… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 412 | 3552 | 6210 | $0.015506 | In total you would pay 350 dollars: 200 dollars taken from your first pay for tr… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 312 | 4922 | 8041 | $0.021710 | Pelo texto, você pagaria 350 reais no total:  1. 200 reais de taxa de treinament… |
| hard-es-pasted | es | answer_long | answer_long | 0.61 |  | 307 | 4520 | 8041 | $0.020580 | Pagarías 350 dólares en total, que se descuentan de tu pago:  1. 200 dólares de … |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 364 | 2134 | 3548 | $0.010137 | To work it out I need your rate per tonne. Your pay this month is 1,240 tonnes t… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.73 |  | 470 | 2086 | 3949 | $0.011691 | Para calcular, preciso saber quanto você recebe por tonelada movimentada. A cont… |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 458 | 2298 | 3955 | $0.011665 | Para calcularlo me falta un dato: cuánto te pagan por cada tonelada movida.  La … |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 323 | 3101 | 4361 | $0.012297 | Going only by the wording you quoted:  1. Only written notice counts, so what yo… |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 500 | 2933 | 5239 | $0.015389 | Pelo texto do contrato, o que vale é o recebimento por escrito, então o aviso de… |
| hard-es-notice | es | answer_long | answer_long | 0.78 |  | 325 | 2948 | 4519 | $0.014179 | Según el texto, solo cuenta el aviso por escrito, así que lo que dijiste de pala… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 349 | 3319 | 4740 | $0.014075 | Since they cancelled after you checked in, the after-check-in rule applies:  1. … |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 1094 | 4832 | 7196 | $0.017780 | Pelas regras que você descreveu, como o cancelamento foi depois do seu check-in:… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 328 | 4402 | 5955 | $0.016364 | Como cancelaron después de tu registro de entrada, aplica la regla del primer dí… |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 338 | 5834 | 7069 | $0.020900 | The best plan is B, D and F, for 11,200 dollars.  1. B: June 5 to 12, 5,050 doll… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 481 | 6237 | 8844 | $0.025176 | A melhor combinação é B, D e F, que soma 11.750 reais... na verdade, conferindo … |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 391 | 6965 | 8624 | $0.023937 | La combinación que más paga es B, D y F, con 11,200 dólares en total.  1. B: del… |
| hard-en-rest | en | answer_long | answer_long | 0.82 |  | 294 | 4959 | 7919 | $0.023963 | Here's how each day checks out, counting rest only inside that day:  1. Monday: … |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 652 | 5436 | 8356 | $0.025638 | Três dias quebram a regra: terça, quarta e sexta.  1. Segunda: descanso 04:00-10… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 821 | 5841 | 9759 | $0.028364 | Revisé cada día de 00:00 a 24:00:  1. Lunes: cumple. Descansaste 04:00-10:00 (6 … |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 276 | 3861 | 6480 | $0.017972 | Here's how your pay works out:  1. Week 1 (46 hours): 40 × 20 = 800, plus 6 × 30… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.89 |  | 321 | 3389 | 6695 | $0.020937 | Aqui está a conta, semana por semana:  1. Semana 1 (46 h): 40 × R$ 20 = R$ 800 +… |
| hard-es-payslip | es | answer_long | answer_long | 0.91 |  | 461 | 3935 | 6993 | $0.020404 | Aquí está la cuenta, semana por semana:  1. Semana de 46 horas: 40 x 20 = 800, m… |
| hard-en-contract | en | answer_long | answer_long | 0.90 |  | 574 | 5975 | 9474 | $0.024695 | Here's how your contract works out for 3 to 19 May.  1. Days on board: 3 May to … |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 509 | 4897 | 8801 | $0.025948 | Pelo que você descreveu, o total fica em R$ 7.692,30.  1. Dias a bordo: de 3 a 1… |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 591 | 5278 | 9426 | $0.025818 | Aquí está el cálculo según las cláusulas y la enmienda:  1. Días a bordo: del 3 … |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 475 | 5770 | 8732 | $0.025225 | Here's the schedule:  1. Monday: Duda 2. Tuesday: Ana 3. Wednesday: Caio 4. Thur… |
| hard-pt-roster | pt | answer_long | answer_long | 0.84 |  | 541 | 6146 | 10289 | $0.026679 | Raciocínio, passo a passo:  1. Eli trabalha depois do Caio, então Caio não pode … |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 425 | 6183 | 9006 | $0.025440 | Lunes Duda, martes Ana, miércoles Caio, jueves Beto y viernes Eli.  Cómo se lleg… |
| hard-en-deadline | en | answer_long | answer_long | 0.80 |  | 550 | 5468 | 7819 | $0.022781 | The due date is Wednesday 6 January 2027.  1. Your invoice arrived Thursday 17 D… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.82 |  | 616 | 6108 | 8375 | $0.021622 | Pelas regras do seu contrato, o vencimento cai na quarta-feira, 6 de janeiro de … |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 302 | 4979 | 7392 | $0.021668 | Vence el miércoles 6 de enero de 2027.  1. Llegó el jueves 17 a las 18:30, despu… |
