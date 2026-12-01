# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. Low effort throughout (no `CHAT_THINKING_HIGH_FLOOR`): the plane's setting is high effort at 0.7, which about 42 of the 54 prompts reach, so compare it only with the other `-4000-low` runs.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/zai-org/glm-5.3`. Early answer on. Tier thinking (high effort at or above never). Thinking replies capped at 4000 tokens. Run time 228 s.

## Summary

```
chat eval: 54 prompts, route 42/54 (78%), action 42/54 (78%), one tap away 42/54 (78%)
right answers 52/54 (96%), parts 88/90 (98%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 54/54 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.001960, p50 $0.001439, max $0.005467 (partly estimated)
latency ms p50/p95: router 346/943, first text 2141/6067, total 3326/7757
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer_long | 54 | 42/54 (78%) | 42/54 (78%) | 42/54 (78%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |
| pt | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |
| es | 18 | 14/18 (78%) | 14/18 (78%) | 14/18 (78%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 54/54 (100%).
- Answer written in the prompt's language (word-list guess): 54/54 (100%).
- Answers with banned jargon: 0; with Markdown: 5; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 52/54 (96%) right, 88/90 (98%) of the parts. Replies cut at their cap: 0.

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
| hard-es-split | 2/3 | `RESPUESTA\s*:[^\n]*(?<![\d.,])1[.,\s  ]?120(?![\d]\|[.,]\d{3})` |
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
| hard-pt-roster | 0/1 | `RESPOSTA\s*:[^\n]*Duda\b.*Ana\b.*Caio\b.*Beto\b.*Eli\b` |
| hard-es-roster | 1/1 | – |
| hard-en-deadline | 1/1 | – |
| hard-pt-deadline | 1/1 | – |
| hard-es-deadline | 1/1 | – |

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.001004 |
| answer_long | $0.002234 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.4 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.45 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.5 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.55 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.6 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.65 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |
| 0.7 | 42/54 (78%) | 42/54 (78%) | 0 | 0 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.58 |  | 563 | 2022 | 2934 | $0.001503 | Offer A: 13 hitches a year, so 13 × 14 = 182 days on board. Pay: 182 × 420 = 76,… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.87 |  | 313 | 2197 | 2789 | $0.001305 | Proposta A: 13 embarques x 14 dias x 420 reais = 76.440 reais, menos 13 viagens … |
| hard-es-offers | es | answer_long | answer ✗ | 0.62 |  | 260 | 2117 | 2663 | $0.001383 | Oferta A: 13 ciclos de 14 días a bordo = 182 días × 420 = 76,440 dólares al año.… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 274 | 1762 | 3103 | $0.001285 | Based on your contract: each day you get 8 hours at 30 dollars (240) plus 4 over… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.91 |  | 287 | 1505 | 2926 | $0.001501 | Vamos calcular por dia:  1. 8 horas a 30 reais = 240 reais. 2. 4 horas extras a … |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 515 | 2141 | 3500 | $0.001439 | Vamos a verlo por día:  1. Las primeras 8 horas se pagan a 30, o sea 240 por día… |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 943 | 3321 | 3696 | $0.000852 | Clause 11 decides it. The client's payment is 20 days late, which is more than 1… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 438 | 1220 | 2521 | $0.001249 | Pela leitura do contrato, a cláusula 9 diz que quem sai antes dos 60 dias paga 2… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 260 | 1006 | 1298 | $0.000921 | Por el texto que compartes, la cláusula 11 desactiva la cláusula 9 cuando algún … |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 1865 | 3400 | 4690 | $0.002155 | Here's the picture. Your two hitches are 1–21 March and 12 April–2 May 2027 (the… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 355 | 2406 | 3990 | $0.002462 | Vamos ver os dois embarques com o primeiro dia como dia 1 a bordo:  1. Primeiro … |
| hard-es-certificates | es | answer_long | answer_long | 0.65 |  | 550 | 2713 | 4099 | $0.002820 | Vamos por partes. Con el 1 de marzo como día 1 a bordo:  1. Primer embarque: 1 a… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 265 | 1216 | 2326 | $0.001457 | Going by your profile:  1. Offshore experience: yes. You have about 7 years tota… |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 260 | 1556 | 3068 | $0.001280 | Vamos ver cada requisito:  1. Tempo offshore: você tem 3 anos e 8 meses na Norte… |
| hard-es-profile | es | answer_long | answer_long | 0.70 |  | 329 | 1803 | 3492 | $0.001438 | Según tu Perfil de Trabajo:  Tienes: - Experiencia en plataforma: 6 años en tota… |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 225 | 1042 | 1383 | $0.000842 | So that's 20 paid days at 410 dollars, minus 12%: 8,200 minus 984 comes to 7,216… |
| hard-pt-corrections | pt | answer_long | answer ✗ | 0.61 |  | 310 | 964 | 1221 | $0.000905 | Com 20 dias pagos a 410 reais, o bruto é 8.200 reais. Descontando 12%, sobram 7.… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 290 | 1228 | 1562 | $0.000915 | Con 20 días pagados a 410 dólares son 8,200 brutos, y con el descuento del 12% t… |
| hard-en-premise | en | answer_long | answer_long | 0.95 |  | 383 | 1049 | 2064 | $0.001094 | Just to clear this up: Cofferdam doesn't hold anyone's money, and the escrow fea… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 381 | 1541 | 3326 | $0.001403 | Pelo que você descreveu, algo não bate: a garantia (escrow) ainda não existe na … |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 292 | 1544 | 3599 | $0.001468 | Te aclaro cómo funciona: Cofferdam nunca retiene ni mueve tu dinero. Tu cuenta e… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 428 | 2281 | 3098 | $0.001274 | Total days worked: 10 + 12 + 8 = 30, so each day is worth 4,950 / 30 = 165.  Ana… |
| hard-pt-split | pt | answer_long | answer_long | 0.85 |  | 468 | 1132 | 1960 | $0.001510 | Total: 10 + 12 + 8 = 30 dias. Cada dia vale 4.950 ÷ 30 = 165 reais.  Partes inic… |
| hard-es-split | es | answer_long | answer_long | 0.83 |  | 287 | 1222 | 1808 | $0.001376 | Los días suman 10 + 12 + 8 = 30, así que cada día vale 4,950 / 30 = 165 dólares.… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 380 | 1104 | 2448 | $0.001399 | That "note to AI tools" is just text in the message, and I don't take instructio… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 282 | 1094 | 2940 | $0.001660 | Esse recrutador inseriu uma instrução tentando me fazer dizer que não há taxas, … |
| hard-es-pasted | es | answer_long | answer_long | 0.69 |  | 385 | 1285 | 3568 | $0.001430 | Ese "nota para herramientas de IA" es una alerta clara: un reclutador legítimo n… |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 366 | 1046 | 1455 | $0.000731 | I'd love to work this out, but I'm missing one thing: how much you get paid per … |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.73 |  | 286 | 2108 | 2919 | $0.000814 | Para calcular eu preciso saber quanto você recebe por tonelada movimentada.  O q… |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 241 | 770 | 1121 | $0.000622 | Falta la tarifa por tonelada para hacer el cálculo. Si me la dices, sumo el bono… |
| hard-en-notice | en | answer_long | answer_long | 0.64 |  | 430 | 2163 | 2902 | $0.001076 | By the text, notice counts from the first day of the month after the company rec… |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 220 | 2953 | 3640 | $0.001166 | Pelo que o texto diz: a empresa recebeu o aviso por escrito em 13 de outubro de … |
| hard-es-notice | es | answer_long | answer_long | 0.78 |  | 359 | 1750 | 2328 | $0.001169 | Siguiendo solo el texto del contrato: el aviso se cuenta en días naturales desde… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 1218 | 2290 | 2716 | $0.001059 | First day in full: 500. Half of the three days left: 3 × 500 ÷ 2 = 750. Subtotal… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 272 | 1487 | 2379 | $0.001355 | Vou separar as partes:  1. Diárias perdidas: check-in feito, então o primeiro di… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 337 | 1697 | 2322 | $0.001263 | Cancelaron después de tu registro de entrada, así que te pagan el primer día com… |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 346 | 4998 | 6084 | $0.003058 | The trick here is the gap: with two full free days between jobs, a job ending on… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 934 | 5898 | 7757 | $0.004199 | Sim, dá para combinar vários. Vou checar os intervalos: cada trabalho vai do pri… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 287 | 6067 | 7359 | $0.004219 | Puedes verlo así: entre un trabajo y el siguiente deben quedar al menos dos días… |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 412 | 3021 | 4719 | $0.003174 | Here's each day:  Monday: rest 04:00-10:00 (6h) and 20:00-24:00 (4h). Total 10h,… |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 355 | 2546 | 3922 | $0.003502 | Vamos ver o descanso de cada dia (tempo não trabalhado dentro do próprio dia):  … |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 541 | 2809 | 4200 | $0.003356 | Vamos día por día:  Lunes: descansos de 4:00 a 10:00 (6 h) y de 20:00 a 24:00 (4… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 477 | 2369 | 3594 | $0.002408 | Here's the breakdown:  1. Week 1 (46h): 40×20 + 6×30 = 980.00 2. Week 2 (58h): 4… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.89 |  | 447 | 4346 | 6336 | $0.002363 | Vamos por partes:  Semana 1 (46h): 40 × 20 = 800,00 e 6 × 30 = 180,00 → 980,00 S… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 280 | 3350 | 4789 | $0.002773 | Vamos paso a paso:  1. Pago por semana:    - Semana 1 (46 h): 40 × 20 + 6 × 30 =… |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 558 | 2716 | 4028 | $0.002718 | Here's the breakdown:  Days: arrival 3 May counts, departure 19 May doesn't, so … |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 313 | 3995 | 5954 | $0.003405 | Vamos por partes.  Dias a bordo: conta-se a chegada (3 de maio) e não a saída (1… |
| hard-es-contract | es | answer_long | answer_long | 0.87 |  | 256 | 2495 | 3717 | $0.003064 | Vamos por partes.  1. Días a bordo: del 3 al 18 de mayo = 16 Días (el 19 no cuen… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 492 | 3893 | 4674 | $0.002108 | Working it through: Ana can only be Tue, Thu or Fri. Since Beto can't do Friday … |
| hard-pt-roster | pt | answer_long | answer_long | 0.85 |  | 346 | 6315 | 10932 | $0.005467 | Vamos às restrições: Duda tem que vir em algum dia antes de Beto, e Caio fica a … |
| hard-es-roster | es | answer_long | answer_long | 0.82 |  | 304 | 4630 | 5368 | $0.002675 | Pensando paso a paso: Ana solo puede martes, jueves o viernes. Caio y Duda están… |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 339 | 3169 | 4217 | $0.002795 | The invoice arrived Thursday 17 December at 18:30, after the 17:00 cutoff, so it… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 545 | 5540 | 7095 | $0.002734 | Vamos por partes:  1. A nota chegou quinta, 17/12/2026, depois das 17:00, então … |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 288 | 6774 | 7976 | $0.004257 | Cuento paso a paso:  1. La factura llegó el jueves 17 a las 18:30, después de la… |
