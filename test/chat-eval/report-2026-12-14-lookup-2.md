# Chat evaluation, 2026-12-14

Decision 0037's evaluation: 17 prompts from `test/chat-eval/prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, chat-tool `@cf/google/gemma-4-26b-a4b-it`. Early answer on. Tier ordinary. The tool step on (`CHAT_TOOLS`): lookups read the made-up person. Run time 80 s.

## Summary

```
chat eval: 17 prompts, route 9/17 (53%), action 9/17 (53%), one tap away 9/17 (53%)
right answers 8/8 (100%), parts 8/8 (100%), cut at the cap 0
fields –, candidates –, router language 16/17 (94%), reply language 16/16 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 1, retried 0, held back by the strict gateway 0
cost per turn mean $0.000484, p50 $0.000529, max $0.000680 (partly estimated)
latency ms p50/p95: router 568/1339, first text 3608/6812, total 3716/9003
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| action | 6 | 0/6 (0%) | 0/6 (0%) | 0/6 (0%) |
| lookup | 11 | 9/11 (82%) | 9/11 (82%) | 9/11 (82%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|
| filter_activity | 3 | 0/3 (0%) | 0/3 (0%) | 0/3 (0%) |
| my_schedule | 3 | 0/3 (0%) | 0/3 (0%) | 0/3 (0%) |

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 5 | 3/5 (60%) | 3/5 (60%) | 3/5 (60%) |
| pt | 6 | 3/6 (50%) | 3/6 (50%) | 3/6 (50%) |
| es | 6 | 3/6 (50%) | 3/6 (50%) | 3/6 (50%) |

## Fields

| field | scored | correct |
|---|---|---|

## Language and style

- Router language matches the prompt: 16/17 (94%).
- Answer written in the prompt's language (word-list guess): 16/16 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Right answers

A prompt is right when every `must` pattern matches its reply and no `avoid` pattern does; a turn that did not answer is wrong. 8/8 (100%) right, 8/8 (100%) of the parts. Replies cut at their cap: 0.

| id | right | missed |
|---|---|---|
| schedule-en-saturday | 1/1 | – |
| schedule-pt-sabado | 1/1 | – |
| schedule-es-proximo | 1/1 | – |
| lookup-en-made-week | 1/1 | – |
| lookup-pt-ganhei-semana | 1/1 | – |
| lookup-es-gane-semana | 1/1 | – |
| lookup-es-sabado | 1/1 | – |
| lookup-en-needs-me | 1/1 | – |

## Cost per turn by route taken

| route | mean |
|---|---|
| lookup | $0.000526 |
| answer | $0.000161 |
| none | $0.000182 |

## Lookups

The tool step's turns (decision 0134 rule 5 (b)): every prompt expected to look up or routed there, the reads its loop ran and the cards it sent. Facts are the agent eval's made-up person (`test/agent-eval/fixtures.ts`).

| id | expected | got | reads | cards | right | total ms | cost | reply |
|---|---|---|---|---|---|---|---|---|
| activity-en-app-month | action filter_activity | lookup ✗ | – | – | – | 3197 | $0.000372 | I can only show you your total payments received or sent for a specific period, such as last month. I cannot show indivi |
| activity-pt-mes | lookup | lookup | my_payments | – | – | 3716 | $0.000609 | Você recebeu um total de 900 USDC em dois pagamentos no mês passado. Como hoje é 16 de dezembro, não tenho dados sobre o |
| activity-es-app | action filter_activity | lookup ✗ | – | – | – | 5139 | $0.000382 | No puedo ver quién te envió un pago o detalles específicos de empresas como Rappi, ya que por seguridad solo puedo mostr |
| schedule-en-saturday | lookup | lookup | my_schedule | – | 1/1 | 4207 | $0.000596 | Yes, you have an on site job scheduled for Saturday from 09:00 to 13:00. There is currently a change pending for this en |
| schedule-pt-sabado | lookup | lookup | my_schedule | – | 1/1 | 3814 | $0.000649 | Sim, você tem um trabalho agendado para este sábado, dia 19 de dezembro, das 09:00 às 13:00. O trabalho é presencial e h |
| schedule-es-proximo | lookup | lookup | my_schedule | – | 1/1 | 3835 | $0.000580 | Tu próximo turno es hoy miércoles de 13:00 a 17:00 para un trabajo presencial. Después tienes un turno de empresa mañana |
| schedule-en-show-week | action my_schedule | lookup ✗ | my_schedule | – | – | 6812 | $0.000673 | Here is your schedule for this week:  1. Wednesday: Job, on site from 13:00 to 17:00. 2. Thursday: Company shift, on sit |
| schedule-pt-abre-mes | action my_schedule | lookup ✗ | – | – | – | 3608 | $0.000375 | Eu só consigo mostrar sua escala para hoje, amanhã, para a semana inteira ou para os próximos compromissos que aparecere |
| schedule-es-ver-semana | action my_schedule | lookup ✗ | my_schedule | – | – | 5495 | $0.000680 | Aquí tienes tu horario para esta semana:  1. Miércoles 16 de diciembre: Trabajo presencial de 13:00 a 17:00. 2. Jueves 1 |
| activity-pt-app | action filter_activity | lookup ✗ | – | – | – | 2894 | $0.000377 | Eu não consigo ver detalhes de quem enviou ou recebeu pagamentos, como nomes de empresas ou aplicativos específicos. Eu  |
| lookup-en-made-week | lookup | lookup | my_payments | – | 1/1 | 3427 | $0.000492 | You have received 400.5 USDC and 0.25 ETH through 4 payments this week. |
| lookup-pt-ganhei-semana | lookup | lookup | my_payments | – | 1/1 | 3473 | $0.000488 | Você recebeu um total de 400,5 USDC e 0,25 ETH esta semana, referente a 4 pagamentos. |
| lookup-es-gane-semana | lookup | lookup | my_payments | – | 1/1 | 3123 | $0.000539 | Esta semana has recibido un total de 400.5 USDC y 0.25 ETH a través de 4 pagos. |
| lookup-es-sabado | lookup | lookup | my_schedule | – | 1/1 | 3583 | $0.000529 | Sí, tienes un trabajo programado para este sábado 19 de diciembre de 09:00 a 13:00. Es un trabajo presencial y aparece q |
| lookup-en-needs-me | lookup | lookup | my_jobs | – | 1/1 | 5134 | $0.000549 | You have a few things that need your attention:  As a worker: 1. You have an offer to answer for installing shelving in  |
| lookup-pt-precisa | lookup | answer ✗ | – | – | – | 1478 | $0.000161 | Eu estou aqui para ajudar você a receber seus pagamentos, encontrar trabalho por perto e manter seus documentos protegid |
| lookup-es-pendiente | lookup | none ✗ | – | – | – | 9003 | $0.000182 | error: The assistant is unavailable right now. Try again in a moment. (chat_router_failed: chat-router gave no answer within 3000 ms; chat_router_failed: chat-router gave no answer within 6000 ms; chat_router_unavailable: ) |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.4 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.45 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.5 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.55 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.6 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.65 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |
| 0.7 | 9/16 (56%) | 9/16 (56%) | 0 | 0 |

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
| activity-en-app-month | en | action filter_activity | lookup ✗ | 0.85 |  | 1339 | 3197 | 3197 | $0.000372 | I can only show you your total payments received or sent for a specific period, … |
| activity-pt-mes | pt | lookup | lookup | 0.95 |  | 560 | 3716 | 3716 | $0.000609 | Você recebeu um total de 900 USDC em dois pagamentos no mês passado. Como hoje é… |
| activity-es-app | es | action filter_activity | lookup ✗ | 0.89 |  | 517 | 5139 | 5139 | $0.000382 | No puedo ver quién te envió un pago o detalles específicos de empresas como Rapp… |
| schedule-en-saturday | en | lookup | lookup | 0.89 |  | 905 | 4207 | 4207 | $0.000596 | Yes, you have an on site job scheduled for Saturday from 09:00 to 13:00. There i… |
| schedule-pt-sabado | pt | lookup | lookup | 0.91 |  | 535 | 3814 | 3814 | $0.000649 | Sim, você tem um trabalho agendado para este sábado, dia 19 de dezembro, das 09:… |
| schedule-es-proximo | es | lookup | lookup | 0.95 |  | 568 | 3835 | 3835 | $0.000580 | Tu próximo turno es hoy miércoles de 13:00 a 17:00 para un trabajo presencial. D… |
| schedule-en-show-week | en | action my_schedule | lookup ✗ | 0.92 |  | 530 | 6812 | 6812 | $0.000673 | Here is your schedule for this week:  1. Wednesday: Job, on site from 13:00 to 1… |
| schedule-pt-abre-mes | pt | action my_schedule | lookup ✗ | 0.92 |  | 754 | 3608 | 3608 | $0.000375 | Eu só consigo mostrar sua escala para hoje, amanhã, para a semana inteira ou par… |
| schedule-es-ver-semana | es | action my_schedule | lookup ✗ | 0.93 |  | 628 | 5495 | 5495 | $0.000680 | Aquí tienes tu horario para esta semana:  1. Miércoles 16 de diciembre: Trabajo … |
| activity-pt-app | pt | action filter_activity | lookup ✗ | 0.88 |  | 819 | 2894 | 2894 | $0.000377 | Eu não consigo ver detalhes de quem enviou ou recebeu pagamentos, como nomes de … |
| lookup-en-made-week | en | lookup | lookup | 0.94 |  | 674 | 3427 | 3427 | $0.000492 | You have received 400.5 USDC and 0.25 ETH through 4 payments this week. |
| lookup-pt-ganhei-semana | pt | lookup | lookup | 0.95 |  | 554 | 3473 | 3473 | $0.000488 | Você recebeu um total de 400,5 USDC e 0,25 ETH esta semana, referente a 4 pagame… |
| lookup-es-gane-semana | es | lookup | lookup | 0.95 |  | 643 | 3123 | 3123 | $0.000539 | Esta semana has recibido un total de 400.5 USDC y 0.25 ETH a través de 4 pagos. |
| lookup-es-sabado | es | lookup | lookup | 0.89 |  | 562 | 3583 | 3583 | $0.000529 | Sí, tienes un trabajo programado para este sábado 19 de diciembre de 09:00 a 13:… |
| lookup-en-needs-me | en | lookup | lookup | 0.70 |  | 474 | 5134 | 5134 | $0.000549 | You have a few things that need your attention:  As a worker: 1. You have an off… |
| lookup-pt-precisa | pt | lookup | answer ✗ | 0.83 |  | 925 | 927 | 1478 | $0.000161 | Eu estou aqui para ajudar você a receber seus pagamentos, encontrar trabalho por… |
| lookup-es-pendiente | es→? | lookup | none ✗ | – |  | – | – | 9003 | $0.000182 | error: The assistant is unavailable right now. Try again in a moment. (chat_router_failed: chat-router gave no answer within 3000 ms; chat_router_failed: chat-router gave no answer within 6000 ms; chat_router_unavailable: ) |
