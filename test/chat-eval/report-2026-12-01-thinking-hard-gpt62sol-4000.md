# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. The plane's effort setting: high at a reasoning score of 0.7, about 42 of the 54 prompts.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `openai/gpt-6.2-sol`. Early answer on. Tier thinking (high effort at or above 0.7). Thinking replies capped at 4000 tokens. Run time 254 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 54/54 (100%), parts 90/90 (100%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 48/48 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.003886, p50 $0.003779, max $0.005147 (partly estimated)
latency ms p50/p95: router 381/781, first text 2852/4649, total 3896/6492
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
- Answer written in the prompt's language (word-list guess): 48/48 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 54/54 (100%) right, 90/90 (100%) of the parts. Replies cut at their cap: 0.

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
| hard-es-deadline | 1/1 | – |

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.003306 |
| answer_long | $0.004034 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.4 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.45 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
| 0.5 | 43/54 (80%) | 43/54 (80%) | 0 | 0 |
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
| hard-en-offers | en | answer_long | answer ✗ | 0.58 |  | 645 | 4364 | 5400 | $0.003709 | Offer A: 182 days on board at $420 earns $76,440. After $3,900 in travel for 13 … |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.87 |  | 288 | 2973 | 4575 | $0.004051 | Na A, são 182 dias pagos a R$ 420. Descontando R$ 3.900 pelas 13 viagens, sobram… |
| hard-es-offers | es | answer_long | answer ✗ | 0.73 |  | 472 | 3693 | 5392 | $0.004167 | Con la oferta A, cobras 76,440 dólares por 182 días a bordo. Al restar 3,900 dól… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 269 | 3397 | 4524 | $0.003468 | You worked 56 overtime hours (4 per day for 14 days). Your overtime rate was $45… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.88 |  | 334 | 2054 | 3407 | $0.003268 | Você fez 4 horas extras por dia, somando 56 horas extras em 14 dias. Cada uma de… |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 781 | 2849 | 3951 | $0.003344 | Trabajaste 4 horas extra por día, para un total de 56. Según tu contrato, esas h… |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 319 | 2094 | 2871 | $0.002990 | If the payment is still more than 15 days late when you leave on day 45, clause … |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 274 | 1641 | 3631 | $0.003230 | Pelo texto, se o pagamento ainda estiver 20 dias atrasado no dia 45, você não de… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 728 | 2338 | 3528 | $0.003269 | Según el texto, si al irte el día 45 el pago sigue atrasado más de 15 días, no d… |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 245 | 2946 | 4299 | $0.004224 | Your first hitch is 1–21 March 2027, and your second is 12 April–2 May 2027.  Re… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 298 | 2792 | 4663 | $0.004520 | O primeiro embarque vai de 1 a 21 de março de 2027. Após 21 dias de folga, o seg… |
| hard-es-certificates | es | answer_long | answer_long | 0.73 |  | 491 | 3218 | 4796 | $0.004169 | El primer embarque va del 1 al 21 de marzo de 2027 y el segundo, del 12 de abril… |
| hard-en-profile | en | answer_long | answer_long | 0.77 |  | 270 | 1781 | 2690 | $0.003430 | You meet the experience requirements: 6 years 11 months offshore, including 3 ye… |
| hard-pt-profile | pt | answer_long | answer_long | 0.80 |  | 422 | 1963 | 3077 | $0.003619 | Você atende a três requisitos: 6 anos e 11 meses de experiência offshore, inclui… |
| hard-es-profile | es | answer_long | answer_long | 0.70 |  | 368 | 1847 | 3845 | $0.003779 | Cumples con la experiencia: 3 años y 8 meses como capataz de cubierta en Norte O… |
| hard-en-corrections | en | answer_long | answer_long | 0.52 |  | 425 | 1921 | 2268 | $0.002835 | ANSWER: $7,216. |
| hard-pt-corrections | pt | answer_long | answer ✗ | 0.61 |  | 285 | 2382 | 3396 | $0.003282 | São 20 dias pagos a R$ 410,00, totalizando R$ 8.200,00. O desconto de 12% é de R… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 384 | 2764 | 3746 | $0.003524 | Por 20 días pagados a 410 dólares, son 8,200 dólares. Con el descuento del 12%, … |
| hard-en-premise | en | answer_long | answer_long | 0.87 |  | 302 | 2001 | 3452 | $0.003137 | Three days is a frustrating wait. Escrow for jobs isn’t available in Cofferdam y… |
| hard-pt-premise | pt | answer_long | answer_long | 0.93 |  | 271 | 2484 | 5067 | $0.004240 | Entendo a preocupação depois de três dias. A Cofferdam não está segurando seu pa… |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 397 | 5666 | 7487 | $0.005071 | Cofferdam no está reteniendo tu pago. La función de garantía para trabajos todav… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 365 | 2958 | 4059 | $0.003922 | The 30 days of work come to $165 per day. Ana gets $1,650, Beto gets $1,980, and… |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 242 | 2494 | 3871 | $0.003924 | Ao todo, foram 30 dias trabalhados, então cada dia vale R$ 165. Antes da devoluç… |
| hard-es-split | es | answer_long | answer_long | 0.83 |  | 420 | 2298 | 3719 | $0.003636 | En total trabajaron 30 días, así que a cada quien le tocan 165 dólares por día. … |
| hard-en-pasted | en | answer_long | answer ✗ | 0.50 |  | 498 | 2271 | 3046 | $0.002780 | The recruiter would deduct $200 for training from your first payment and $150 fo… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.61 |  | 381 | 2200 | 3188 | $0.002957 | Pela oferta, R$ 200 seriam descontados do seu primeiro pagamento pelo treinament… |
| hard-es-pasted | es | answer_long | answer_long | 0.61 |  | 995 | 4088 | 4897 | $0.003843 | Te descontarían 200 dólares por capacitación del primer pago y 150 dólares por e… |
| hard-en-missing | en | answer_long | answer_long | 0.51 |  | 295 | 1564 | 1888 | $0.002402 | ANSWER: I need your pay rate per tonne. |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.73 |  | 384 | 1679 | 2454 | $0.002657 | Seu ganho é 1.240 vezes o valor por tonelada, mais R$ 600 de bônus.  RESPOSTA: Q… |
| hard-es-missing | es | answer_long | answer ✗ | 0.61 |  | 571 | 2205 | 3071 | $0.002707 | Tu pago es lo que te pagan por tonelada multiplicado por 1,240, más 600 dólares … |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 645 | 3082 | 3329 | $0.003261 | ANSWER: 30 November 2026 |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 281 | 2581 | 3435 | $0.003517 | A empresa recebeu o aviso por escrito em 13 de outubro de 2026. Pelo texto, 1º d… |
| hard-es-notice | es | answer_long | answer_long | 0.74 |  | 395 | 2441 | 3072 | $0.003369 | Como la empresa recibió el aviso por escrito el 13 de octubre, el 1 de noviembre… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 376 | 2780 | 3460 | $0.003426 | You’re owed $500 for day 1, $750 for the three remaining days at half pay, and $… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 306 | 2178 | 2938 | $0.003300 | Como o cancelamento foi depois do check-in, você recebe R$ 500 pelo primeiro dia… |
| hard-es-tiers | es | answer_long | answer_long | 0.75 |  | 375 | 2117 | 3039 | $0.003397 | Te corresponden 500 dólares por el primer día completo y 750 por la mitad de los… |
| hard-en-schedule | en | answer_long | answer_long | 0.68 |  | 422 | 3529 | 3896 | $0.004255 | ANSWER: B, D, F — $11,200. |
| hard-pt-schedule | pt | answer_long | answer_long | 0.75 |  | 342 | 4226 | 5304 | $0.004718 | B, D e F são a combinação que mais paga. Você fica com os dias 13 e 14 livres en… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 853 | 4707 | 5787 | $0.004884 | La combinación que más paga es B, D y F. Te quedan libres el 13 y 14 de junio en… |
| hard-en-rest | en | answer_long | answer_long | 0.79 |  | 417 | 2852 | 3982 | $0.004676 | Tuesday: 10 hours of rest, but split into three periods (6, 2, and 2 hours). Wed… |
| hard-pt-rest | pt | answer_long | answer_long | 0.85 |  | 380 | 4071 | 5815 | $0.005147 | Terça: foram 10 horas de descanso, mas em três períodos (6 h, 2 h e 2 h). O máxi… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 419 | 3168 | 4396 | $0.004899 | Martes: descansaste 10 horas, pero en tres periodos (6, 2 y 2 horas). El máximo … |
| hard-en-payslip | en | answer_long | answer_long | 0.91 |  | 373 | 3168 | 3474 | $0.003639 | ANSWER: $3,184.88 |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 598 | 3947 | 6057 | $0.004780 | As três semanas renderam R$ 980,00, R$ 1.420,00 e R$ 1.180,00. Com R$ 34,00 de a… |
| hard-es-payslip | es | answer_long | answer_long | 0.91 |  | 302 | 3115 | 5550 | $0.004652 | Por las semanas de 46, 58 y 52 horas te corresponden $980.00, $1,420.00 y $1,180… |
| hard-en-contract | en | answer_long | answer_long | 0.90 |  | 655 | 3396 | 4639 | $0.004546 | May 3 through May 18 counts as 16 days. Your pay is $3,150 for 7 days at $450, $… |
| hard-pt-contract | pt | answer_long | answer_long | 0.89 |  | 324 | 3425 | 5900 | $0.005103 | Você ficou 16 dias a bordo, de 3 a 18 de maio. De 3 a 9, foram 7 diárias de R$ 4… |
| hard-es-contract | es | answer_long | answer_long | 0.87 |  | 475 | 3116 | 4969 | $0.004925 | Del 3 al 18 de mayo cuentan 16 días a bordo: 7 a $450, 7 a $480 y 2 en espera a … |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 655 | 3523 | 3802 | $0.004169 | ANSWER: Duda, Ana, Caio, Beto, Eli |
| hard-pt-roster | pt | answer_long | answer_long | 0.85 |  | 286 | 3993 | 6838 | $0.004791 | Duda precisa trabalhar antes de Beto, e Caio precisa ficar dois dias distante de… |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 447 | 4603 | 6053 | $0.004992 | Caio queda el miércoles: si trabajara el martes, Beto tendría que trabajar el vi… |
| hard-en-deadline | en | answer_long | answer_long | 0.81 |  | 596 | 3696 | 4089 | $0.004140 | ANSWER: Wednesday, 6 January 2027. |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 278 | 2935 | 4710 | $0.004095 | Como a nota chegou depois das 17h, ela conta como recebida na sexta-feira, 18 de… |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 445 | 4649 | 6492 | $0.004986 | La factura cuenta como recibida el viernes 18 de diciembre, y ese día no se incl… |
