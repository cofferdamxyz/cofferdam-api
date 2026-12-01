# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. Low effort throughout (no `CHAT_THINKING_HIGH_FLOOR`): the plane's setting is high effort at 0.7, which about 42 of the 54 prompts reach, so compare it only with the other `-4000-low` runs.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `anthropic/claude-opus-5.5`. Early answer on. Tier thinking (high effort at or above never). Thinking replies capped at 4000 tokens. Run time 354 s.

## Summary

```
chat eval: 54 prompts, route 42/54 (78%), action 42/54 (78%), one tap away 42/54 (78%)
right answers 53/54 (98%), parts 88/90 (98%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 53/53 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.016882, p50 $0.016464, max $0.025109 (partly estimated)
latency ms p50/p95: router 322/758, first text 3270/6052, total 6134/8642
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
| en | 18 | 15/18 (83%) | 15/18 (83%) | 15/18 (83%) |
| pt | 18 | 15/18 (83%) | 15/18 (83%) | 15/18 (83%) |
| es | 18 | 12/18 (67%) | 12/18 (67%) | 12/18 (67%) |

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
| answer | $0.014674 |
| answer_long | $0.017862 |
| clarify | $0.000024 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 42/54 (78%) | 42/54 (78%) | 1 | 0 |
| 0.4 | 42/54 (78%) | 42/54 (78%) | 1 | 0 |
| 0.45 | 42/54 (78%) | 42/54 (78%) | 1 | 0 |
| 0.5 | 42/54 (78%) | 42/54 (78%) | 1 | 0 |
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
| hard-en-offers | en | answer_long | answer ✗ | 0.62 |  | 322 | 3119 | 6416 | $0.016464 | Here is the yearly math for each offer.  Offer A (14/14, day rate, you pay trave… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.87 |  | 254 | 2844 | 5466 | $0.015179 | A proposta A paga mais no ano.  1. Proposta A: 13 embarques x 14 dias = 182 dias… |
| hard-es-offers | es | answer_long | answer ✗ | 0.62 |  | 323 | 3179 | 6668 | $0.017905 | La Oferta A paga más al año, por 1,740 dólares.  1. Oferta A: 13 embarques de 14… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 243 | 2628 | 5280 | $0.013291 | Here's the math based on your contract:  1. Each day: 8 hours at $30 and 4 overt… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.91 |  | 251 | 2384 | 4690 | $0.013712 | Vamos fazer a conta:  1. Cada dia teve 12 horas: 8 normais e 4 extras. 2. Em 14 … |
| hard-es-overtime | es | answer_long | answer_long | 0.81 |  | 314 | 3077 | 6288 | $0.016736 | Según lo que describes, te faltan 840 dólares:  1. Horas extra por día: 12 − 8 =… |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 255 | 2648 | 4615 | $0.014236 | Reading the text as written, you would owe nothing for leaving on day 45.  1. Cl… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 401 | 3319 | 6034 | $0.015983 | Pelo que o texto diz, você não deveria nada por sair no dia 45.  1. A cláusula 9… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 252 | 3354 | 5786 | $0.016210 | Según el texto, no deberías nada.  1. La cláusula 9 te cobraría el 20% de 12,000… |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 231 | 3367 | 5684 | $0.016759 | Here is how your dates work out:  1. First hitch: 1 March to 21 March 2027 2. Ti… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.64 |  | 542 | 4695 | 7851 | $0.019376 | Fiz as contas com o primeiro dia contando como dia 1:  1. Embarque 1: de 1 a 21 … |
| hard-es-certificates | es | answer_long | answer_long | 0.65 |  | 283 | 3428 | 6768 | $0.020669 | Así quedan tus fechas:  1. Primer embarque: del 1 al 21 de marzo de 2027. 2. Des… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 259 | 3502 | 5672 | $0.018151 | Here's how your Work Profile lines up with the ad.  What you have: 1. At least 5… |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 473 | 3270 | 6586 | $0.020524 | Pelo seu Perfil de Trabalho, você atende a maior parte dos requisitos:  1. Pelo … |
| hard-es-profile | es | answer_long | clarify [import_cv] ✗ | 0.53 |  | 509 | 509 | 509 | $0.000024 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| hard-en-corrections | en | answer_long | answer ✗ | 0.57 |  | 287 | 2336 | 2883 | $0.009803 | With 20 paid days at 410 dollars a day, that's 8,200 dollars before the deductio… |
| hard-pt-corrections | pt | answer_long | answer_long | 0.53 |  | 1050 | 2989 | 3707 | $0.009832 | Com 20 dias pagos a 410 reais, o bruto é 8.200 reais. Tirando 12% (984 reais), v… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 512 | 2423 | 3136 | $0.009786 | Son 20 días pagados a 410 dólares, o sea 8,200 dólares. El descuento de 12% es d… |
| hard-en-premise | en | answer_long | answer_long | 0.89 |  | 344 | 2506 | 5411 | $0.013908 | I understand waiting on pay is stressful, so here's what's going on. Cofferdam i… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 277 | 2773 | 6169 | $0.016105 | Entendo a preocupação, mas a Cofferdam não está segurando seu dinheiro. A Coffer… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 417 | 3166 | 6839 | $0.017008 | Entiendo la preocupación, pero aclaro algo importante: Cofferdam no está retenie… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 758 | 3918 | 5913 | $0.013666 | Here's how it splits:  1. Total days: 10 + 12 + 8 = 30 days. 2. Pay per day: 4,9… |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 539 | 3045 | 5278 | $0.015442 | Dá para fazer em três passos:  1. Valor por dia: 4.950 ÷ 30 dias (10 + 12 + 8) =… |
| hard-es-split | es | answer_long | answer_long | 0.82 |  | 254 | 2507 | 4700 | $0.014783 | Así queda el reparto:  1. Días totales: 10 + 12 + 8 = 30 días. 2. Pago por día: … |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 313 | 3980 | 6588 | $0.015968 | From what the offer says, you would pay 350 dollars in total:  1. 200 dollars fo… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 308 | 3479 | 6791 | $0.017426 | Pelo texto, você pagaria 350 reais no total:  1. 200 reais de taxa de treinament… |
| hard-es-pasted | es | answer_long | answer_long | 0.61 |  | 282 | 3172 | 6134 | $0.016317 | Según el mensaje, pagarías 350 dólares en total: 200 dólares de capacitación des… |
| hard-en-missing | en | answer_long | answer_long | 0.51 |  | 511 | 2366 | 3323 | $0.009549 | To work this out I need your rate per tonne. Your pay is 1,240 tonnes times that… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.74 |  | 263 | 2111 | 4003 | $0.012153 | Para fazer a conta, preciso saber quanto você recebe por tonelada. A fórmula é: … |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 244 | 2130 | 4191 | $0.012547 | ¡Con gusto te ayudo a sacar la cuenta! Me falta un dato: cuánto te pagan por cad… |
| hard-en-notice | en | answer_long | answer_long | 0.64 |  | 353 | 2588 | 4394 | $0.012150 | Going only by the wording you shared:  1. Only the written notice counts, so wha… |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 425 | 2713 | 4518 | $0.014003 | Pelo texto do contrato, o que vale é o recebimento por escrito, então o aviso de… |
| hard-es-notice | es | answer_long | answer_long | 0.78 |  | 244 | 2969 | 4735 | $0.014368 | Según el texto, lo que cuenta es cuándo la empresa recibió el aviso por escrito,… |
| hard-en-tiers | en | answer_long | answer_long | 0.76 |  | 370 | 3541 | 4742 | $0.013046 | Since they cancelled after you checked in, the after-check-in rule applies:  1. … |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 281 | 3256 | 5616 | $0.015092 | Pela regra que você descreveu, o cancelamento depois do check-in funciona assim:… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 369 | 3694 | 5559 | $0.015272 | Con lo que describes, te deben 1,370 dólares:  1. Primer día completo: 500 dólar… |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 273 | 6052 | 7607 | $0.021236 | The best plan is B, D and F, for 11,200 dollars.  1. B: June 5 to 12, 5,050 doll… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 1231 | 6252 | 8962 | $0.021333 | A melhor combinação é B, D e F, que somam 11.200 reais.  1. B: dias 5 a 12, 5.05… |
| hard-es-schedule | es | answer_long | answer_long | 0.74 |  | 423 | 5402 | 6877 | $0.019653 | La combinación que más paga es B, D y F, con 11,200 dólares en total.  1. B: del… |
| hard-en-rest | en | answer_long | answer_long | 0.82 |  | 665 | 4213 | 6724 | $0.022157 | Three days break the rule: Tuesday, Wednesday and Friday.  1. Monday is fine: 10… |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 283 | 4652 | 8001 | $0.024021 | Conferi dia a dia, contando o descanso só dentro de cada dia (00:00 às 24:00):  … |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 400 | 4345 | 7698 | $0.025109 | Revisé cada día de 00:00 a 24:00:  1. Lunes: descanso de 04:00 a 10:00 (6 h) y d… |
| hard-en-payslip | en | answer_long | answer_long | 0.90 |  | 311 | 3197 | 5906 | $0.017783 | Here is how your pay works out, week by week.  1. Week 1 (46 hours): 40 × 20 = 8… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 625 | 4390 | 7843 | $0.020874 | Aqui está a conta, semana por semana:  1. Semana de 46 horas: 40 x R$ 20 = R$ 80… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 265 | 3218 | 6373 | $0.018997 | Así queda tu pago de las tres semanas:  1. Semana 1 (46 h): 40 × 20 = 800, más 6… |
| hard-en-contract | en | answer_long | answer_long | 0.90 |  | 244 | 4386 | 8046 | $0.023267 | Here is how your contract works out.  1. Days on board: 3 May through 18 May (ar… |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 432 | 4739 | 8642 | $0.023743 | Aqui está o cálculo, passo a passo:  1. Dias a bordo: de 3 a 18 de maio (conta a… |
| hard-es-contract | es | answer_long | answer_long | 0.85 |  | 617 | 3985 | 7655 | $0.022059 | Te pagan 7,692.30 dólares en total.  1. Días a bordo: del 3 al 18 de mayo (cuent… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 369 | 6313 | 9088 | $0.022264 | Here is the only schedule that fits every rule:  1. Monday: Duda 2. Tuesday: Ana… |
| hard-pt-roster | pt | answer_long | answer_long | 0.84 |  | 397 | 5011 | 8169 | $0.023025 | Segunda é da Duda, porque ninguém mais pode: 1. Caio não pode segunda. 2. Ana nã… |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 635 | 4671 | 7478 | $0.020463 | Quién trabaja cada día:  1. Lunes: Duda. Caio y Ana no pueden el lunes. Beto nec… |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 274 | 4289 | 6600 | $0.019001 | Here's how it works out, counting half days as half:  1. Received Thursday 17 De… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 255 | 5112 | 8164 | $0.022063 | Pelas regras do contrato, o vencimento é quarta-feira, 6 de janeiro de 2027.  1.… |
| hard-es-deadline | es | answer_long | answer ✗ | 0.50 |  | 567 | 5301 | 7896 | $0.021143 | Vence el miércoles 6 de enero de 2027.  1. La factura llegó el jueves 17 de dici… |
