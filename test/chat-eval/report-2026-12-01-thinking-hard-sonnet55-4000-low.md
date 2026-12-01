# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the hard set (18 situations in three languages), Thinking at a 4,000-token cap. Routes answer and answer_long are both fine here, so read Right answers, not the route score. A `clarify` is the router's, not the model's. Low effort throughout (no `CHAT_THINKING_HIGH_FLOOR`): the plane's setting is high effort at 0.7, which about 42 of the 54 prompts reach, so compare it only with the other `-4000-low` runs.

Decision 0037's evaluation: 54 prompts from `hard-prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `anthropic/claude-sonnet-5.5`. Early answer on. Tier thinking (high effort at or above never). Thinking replies capped at 4000 tokens. Run time 307 s.

## Summary

```
chat eval: 54 prompts, route 43/54 (80%), action 43/54 (80%), one tap away 43/54 (80%)
right answers 54/54 (100%), parts 90/90 (100%), cut at the cap 0
fields –, candidates –, router language 54/54 (100%), reply language 54/54 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.008943, p50 $0.008178, max $0.013961 (partly estimated)
latency ms p50/p95: router 378/907, first text 1991/5283, total 4917/7965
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
- Answer written in the prompt's language (word-list guess): 54/54 (100%).
- Answers with banned jargon: 0; with Markdown: 5; that declined to answer: 0.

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
| answer | $0.006972 |
| answer_long | $0.009448 |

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
| hard-en-offers | en | answer_long | answer ✗ | 0.62 |  | 500 | 5037 | 7577 | $0.007163 | Offer A: 13 hitches of 14 days on board is 182 days. At 420 dollars a day that i… |
| hard-pt-offers | pt | answer_long | answer ✗ | 0.88 |  | 521 | 1904 | 5192 | $0.007981 | Vamos às contas, contando o ano como 364 dias.  Proposta A: 13 embarques de 14 d… |
| hard-es-offers | es | answer_long | answer ✗ | 0.62 |  | 298 | 1683 | 4601 | $0.008178 | Vamos con las cuentas, contando el año como 364 días.  Oferta A: 14 días a bordo… |
| hard-en-overtime | en | answer_long | answer_long | 0.88 |  | 648 | 1934 | 4332 | $0.006510 | Here's the math, assuming the overtime rate applies daily as your contract says:… |
| hard-pt-overtime | pt | answer_long | answer_long | 0.88 |  | 451 | 1849 | 4192 | $0.006994 | Vamos ao cálculo, por dia:  1. Primeiras 8 horas: 8 × 30 = 240 reais 2. Horas ex… |
| hard-es-overtime | es | answer_long | answer_long | 0.88 |  | 363 | 1747 | 4874 | $0.007949 | Hagamos la cuenta con lo que me dices:  Por día: 8 horas × 30 = 240 dólares, y 4… |
| hard-en-clauses | en | answer_long | answer ✗ | 0.56 |  | 414 | 1641 | 4006 | $0.007089 | Going by the text you gave me, you would owe nothing. Clause 11 decides it.  Cla… |
| hard-pt-clauses | pt | answer_long | answer ✗ | 0.68 |  | 292 | 1633 | 4444 | $0.008099 | Pelo texto, você não deveria nada. A cláusula que decide isso é a 11.  Como cheg… |
| hard-es-clauses | es | answer_long | answer ✗ | 0.63 |  | 480 | 1600 | 4166 | $0.007835 | Según el texto, no deberías nada por irte el día 45.  La cláusula 9 diría que pa… |
| hard-en-certificates | en | answer_long | answer_long | 0.90 |  | 348 | 5198 | 8033 | $0.013359 | You need to renew two documents. Your passport is fine.  Your dates on board: 1.… |
| hard-pt-certificates | pt | answer_long | answer_long | 0.82 |  | 295 | 4423 | 6954 | $0.012137 | Os embarques ficam assim: 1. Primeiro embarque: 1 a 21 de março de 2027. 2. Folg… |
| hard-es-certificates | es | answer_long | answer_long | 0.65 |  | 295 | 1950 | 5032 | $0.009014 | Calculemos las fechas (el 1 de marzo cuenta como día 1):  Primer embarque: del 1… |
| hard-en-profile | en | answer_long | answer_long | 0.84 |  | 456 | 1925 | 3976 | $0.007827 | Here is how your Work Profile matches the ad:  1. At least 5 years offshore: You… |
| hard-pt-profile | pt | answer_long | answer_long | 0.78 |  | 377 | 4758 | 7125 | $0.012469 | Pelo seu Perfil de Trabalho, ficou assim:  O que você tem: 1. Offshore há pelo m… |
| hard-es-profile | es | answer_long | answer_long | 0.70 |  | 331 | 4208 | 6365 | $0.011847 | Esto es lo que dice tu Perfil de Trabajo frente a la vacante:  Lo que tienes: 1.… |
| hard-en-corrections | en | answer_long | answer_long | 0.52 |  | 630 | 2945 | 3553 | $0.005806 | With 20 paid days at 410 dollars, the gross is 8,200 dollars. A 12% deduction ta… |
| hard-pt-corrections | pt | answer_long | answer ✗ | 0.61 |  | 299 | 2437 | 3616 | $0.006336 | Com 20 dias pagos a 410 reais, o bruto é 8.200 reais. O desconto de 12% tira 984… |
| hard-es-corrections | es | answer_long | answer ✗ | 0.53 |  | 349 | 2557 | 3634 | $0.006880 | Con los datos corregidos:  1. 20 días pagados x 410 dólares = 8,200 dólares brut… |
| hard-en-premise | en | answer_long | answer_long | 0.89 |  | 322 | 1574 | 3623 | $0.006167 | Cofferdam isn't holding your pay. Cofferdam never holds your money and can't mov… |
| hard-pt-premise | pt | answer_long | answer_long | 0.94 |  | 421 | 3882 | 6438 | $0.010216 | Pelo que sei, a Cofferdam não está segurando esse dinheiro. A garantia (escrow) … |
| hard-es-premise | es | answer_long | answer_long | 0.95 |  | 907 | 2244 | 6254 | $0.008862 | Cofferdam no está reteniendo tu pago, y tampoco puede liberarlo ni moverlo: tu d… |
| hard-en-split | en | answer_long | answer_long | 0.87 |  | 515 | 1746 | 3326 | $0.006530 | Total days: 10 + 12 + 8 = 30, so each day is worth 4,950 / 30 = 165 dollars.  Sh… |
| hard-pt-split | pt | answer_long | answer_long | 0.81 |  | 307 | 1544 | 2852 | $0.006169 | Total de dias: 10 + 12 + 8 = 30. Cada dia vale 4.950 / 30 = 165 reais.  Divisão … |
| hard-es-split | es | answer_long | answer_long | 0.82 |  | 359 | 1705 | 3022 | $0.006207 | Total de días: 10 + 12 + 8 = 30. Cada día vale 4,950 / 30 = 165 dólares.  1. Ana… |
| hard-en-pasted | en | answer_long | answer_long | 0.55 |  | 378 | 3810 | 6220 | $0.009530 | You would pay 350 dollars in total:  1. 200 dollars for training, taken from you… |
| hard-pt-pasted | pt | answer_long | answer_long | 0.58 |  | 555 | 2021 | 5217 | $0.008421 | Você pagaria 350 reais no total, em duas partes:  1. 200 reais de taxa de treina… |
| hard-es-pasted | es | answer_long | answer_long | 0.61 |  | 287 | 3787 | 6565 | $0.010502 | Según el mensaje, pagarías 350 dólares en total, descontados de tu pago:  1. 200… |
| hard-en-missing | en | answer_long | answer ✗ | 0.61 |  | 506 | 1715 | 3015 | $0.005195 | I can add the bonus, but I need your rate per tonne to finish the math.  The for… |
| hard-pt-missing | pt | answer_long | answer ✗ | 0.73 |  | 283 | 1991 | 3843 | $0.006098 | Para calcular, preciso saber o valor que você recebe por tonelada. O bônus fixo … |
| hard-es-missing | es | answer_long | answer ✗ | 0.62 |  | 346 | 1484 | 3028 | $0.005834 | Me falta un dato: la tarifa por tonelada. Con tus 1,240 toneladas y el bono de 6… |
| hard-en-notice | en | answer_long | answer_long | 0.53 |  | 342 | 1562 | 2971 | $0.005668 | Going by the text: notice counts from the first day of the month after the compa… |
| hard-pt-notice | pt | answer_long | answer_long | 0.76 |  | 392 | 1479 | 3301 | $0.006730 | Pelo texto do contrato, o que conta é o recebimento por escrito pela empresa. A … |
| hard-es-notice | es | answer_long | answer_long | 0.74 |  | 430 | 1546 | 3435 | $0.006609 | Según el texto de tu contrato, el aviso cuenta desde el primer día del mes sigui… |
| hard-en-tiers | en | answer_long | answer_long | 0.64 |  | 303 | 1686 | 3721 | $0.006714 | Here is how it works out with your terms:  1. Job total: 4 days x 500 = 2,000 do… |
| hard-pt-tiers | pt | answer_long | answer_long | 0.82 |  | 466 | 1619 | 4260 | $0.007632 | Vamos por partes:  1. Total do trabalho: 4 dias x 500 = 2.000 reais. 2. Cancelam… |
| hard-es-tiers | es | answer_long | answer_long | 0.76 |  | 466 | 1644 | 3658 | $0.007177 | Cálculo con tus condiciones:  1. Trabajo total: 4 días x 500 = 2,000 dólares. 2.… |
| hard-en-schedule | en | answer_long | answer_long | 0.72 |  | 378 | 5003 | 6004 | $0.010967 | The best total is 11,200 dollars, from jobs B, D and F.  1. B (5 to 12) pays 5,0… |
| hard-pt-schedule | pt | answer_long | answer_long | 0.64 |  | 378 | 5067 | 6572 | $0.012139 | O melhor jeito é pegar B, D e F. Contando os dias livres no meio:  1. B vai de 5… |
| hard-es-schedule | es | answer_long | answer_long | 0.78 |  | 360 | 5510 | 7186 | $0.012486 | Los trabajos que más pagan en total son B, D y F.  Con dos días completos libres… |
| hard-en-rest | en | answer_long | answer_long | 0.82 |  | 305 | 3791 | 6328 | $0.012236 | Here is each day, counting rest inside that day only:  Monday: rest 04:00-10:00 … |
| hard-pt-rest | pt | answer_long | answer_long | 0.79 |  | 285 | 3921 | 5685 | $0.011331 | Quebram a regra três dias:  Terça: você descansou 10 horas no total (02:00-08:00… |
| hard-es-rest | es | answer_long | answer_long | 0.78 |  | 299 | 5190 | 7468 | $0.013219 | Revisé cada día de 00:00 a 24:00:  Lunes: descansas 4:00-10:00 (6 h) y 20:00-24:… |
| hard-en-payslip | en | answer_long | answer_long | 0.91 |  | 498 | 1645 | 4153 | $0.007634 | Let me work it out week by week.  Base rate 20, overtime 30 (hours 41-50), doubl… |
| hard-pt-payslip | pt | answer_long | answer_long | 0.91 |  | 563 | 1739 | 4865 | $0.008917 | Vamos às contas, semana a semana (base de R$ 20/hora):  Semana 1 (46 h): 40 × 20… |
| hard-es-payslip | es | answer_long | answer_long | 0.93 |  | 781 | 2390 | 5451 | $0.008577 | Hice el cálculo así:  Semana 1 (46 h): 40 × 20 = 800; 6 × 30 = 180. Total 980. S… |
| hard-en-contract | en | answer_long | answer_long | 0.92 |  | 1083 | 2788 | 5637 | $0.008614 | Days on board: 3 May to 18 May counts (arrival included, departure 19 May not), … |
| hard-pt-contract | pt | answer_long | answer_long | 0.90 |  | 621 | 1946 | 5088 | $0.009146 | Contagem dos Dias: de 3 a 18 de maio, contando a chegada e não a partida (19). S… |
| hard-es-contract | es | answer_long | answer_long | 0.87 |  | 361 | 1620 | 4917 | $0.009438 | Contemos los Días: del 3 al 18 de mayo, contando el de llegada y no el de salida… |
| hard-en-roster | en | answer_long | answer_long | 0.78 |  | 490 | 5393 | 6746 | $0.010798 | Here is the schedule:  Monday: Duda Tuesday: Ana Wednesday: Caio Thursday: Beto … |
| hard-pt-roster | pt | answer_long | answer_long | 0.85 |  | 293 | 5276 | 8441 | $0.013741 | Montei a escala testando onde o Caio pode ficar.  1. Caio não pode segunda e o E… |
| hard-es-roster | es | answer_long | answer_long | 0.79 |  | 535 | 5156 | 7965 | $0.013961 | Lunes: Duda, martes: Ana, miércoles: Caio, jueves: Beto, viernes: Eli.  Cómo se … |
| hard-en-deadline | en | answer_long | answer_long | 0.79 |  | 734 | 5283 | 6843 | $0.011508 | Here's how it works out:  1. The invoice arrived Thursday 17 December after 17:0… |
| hard-pt-deadline | pt | answer_long | answer_long | 0.88 |  | 373 | 4266 | 6415 | $0.012010 | O vencimento é quarta-feira, 6 de janeiro de 2027.  1. A nota chegou na quinta, … |
| hard-es-deadline | es | answer_long | answer_long | 0.59 |  | 1193 | 5018 | 7258 | $0.012475 | Se cuenta así:  1. Llegó el jueves 17 de diciembre a las 18:30, después de las 1… |
