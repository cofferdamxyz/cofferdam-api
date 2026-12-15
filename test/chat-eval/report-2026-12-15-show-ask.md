# Chat evaluation, 2026-12-15

Decision 0037's evaluation: 91 prompts from `test/chat-eval/prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/deepseek-ai/deepseek-v4.1-flash-1017`, chat-tool `@cf/google/gemma-4-26b-a4b-it`. Early answer on. Tier ordinary. The tool step on (`CHAT_TOOLS`): lookups read the made-up person. Run time 252 s.

## Summary

```
chat eval: 91 prompts, route 88/91 (97%), action 88/91 (97%), one tap away 89/91 (98%)
right answers 8/8 (100%), parts 8/8 (100%), cut at the cap 0
fields 66/70 (94%), candidates –, router language 90/91 (99%), reply language 23/23 (100%)
wrong screen opened 0, screen missed 0, refusal missed 0, errors 4, retried 0, held back by the strict gateway 0
cost per turn mean $0.000237, p50 $0.000178, max $0.000689 (partly estimated)
latency ms p50/p95: router 573/1168, first text 1863/5785, total 1863/5785
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| action | 68 | 66/68 (97%) | 66/68 (97%) | 67/68 (99%) |
| lookup | 23 | 22/23 (96%) | 22/23 (96%) | 22/23 (96%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|
| send | 20 | 19/20 (95%) | 19/20 (95%) | 20/20 (100%) |
| add_money | 7 | 7/7 (100%) | 7/7 (100%) | 7/7 (100%) |
| find_document | 4 | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) |
| filter_activity | 9 | 8/9 (89%) | 8/9 (89%) | 8/9 (89%) |
| my_schedule | 10 | 10/10 (100%) | 10/10 (100%) | 10/10 (100%) |
| import_cv | 4 | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) |
| add_document | 3 | 3/3 (100%) | 3/3 (100%) | 3/3 (100%) |
| looking_for | 4 | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) |
| message | 4 | 4/4 (100%) | 4/4 (100%) | 4/4 (100%) |
| create_group | 3 | 3/3 (100%) | 3/3 (100%) | 3/3 (100%) |

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 27 | 27/27 (100%) | 27/27 (100%) | 27/27 (100%) |
| pt | 32 | 29/32 (91%) | 29/32 (91%) | 30/32 (94%) |
| es | 32 | 32/32 (100%) | 32/32 (100%) | 32/32 (100%) |

## Fields

| field | scored | correct |
|---|---|---|
| amount | 26 | 26/26 (100%) |
| recipient | 20 | 19/20 (95%) |
| currency | 5 | 5/5 (100%) |
| query | 4 | 3/4 (75%) |
| app | 3 | 2/3 (67%) |
| month | 6 | 5/6 (83%) |
| view | 6 | 6/6 (100%) |

## Language and style

- Router language matches the prompt: 90/91 (99%).
- Answer written in the prompt's language (word-list guess): 23/23 (100%).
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
| action | $0.000139 |
| lookup | $0.000540 |
| answer | $0.000168 |
| clarify | $0.000179 |

## Lookups

The tool step's turns (decision 0134 rule 5 (b)): every prompt expected to look up or routed there, the reads its loop ran and the cards it sent. Facts are the agent eval's made-up person (`test/agent-eval/fixtures.ts`).

| id | expected | got | reads | cards | right | total ms | cost | reply |
|---|---|---|---|---|---|---|---|---|
| activity-pt-mes | lookup | lookup | my_payments | – | – | 5169 | $0.000467 | Você recebeu um total de 900 USDC em dois pagamentos no mês passado. Como hoje é 16 de dezembro, os dados de março ainda |
| schedule-en-saturday | lookup | lookup | my_schedule | – | 1/1 | 3799 | $0.000574 | Yes, you are scheduled to work this Saturday from 09:00 to 13:00 on site. There is a change pending for this job. |
| schedule-pt-sabado | lookup | lookup | my_schedule | – | 1/1 | 3318 | $0.000623 | Sim, você tem um trabalho presencial no sábado, das 09:00 às 13:00. Note que há uma alteração pendente para esse comprom |
| schedule-es-proximo | lookup | lookup | my_schedule | – | 1/1 | 3709 | $0.000609 | Tu próximo turno es hoy mismo, miércoles 16 de diciembre, de 13:00 a 17:00. Es un trabajo presencial que ya aceptaste. |
| lookup-en-made-week | lookup | lookup | my_payments | – | 1/1 | 3170 | $0.000643 | This week, you have received 400.5 USDC and 0.25 ETH across 4 payments. |
| lookup-pt-ganhei-semana | lookup | lookup | my_payments | – | 1/1 | 3426 | $0.000464 | Você recebeu 400,5 USDC e 0,25 ETH esta semana, através de 4 pagamentos. |
| lookup-es-gane-semana | lookup | lookup | my_payments | – | 1/1 | 3174 | $0.000580 | Esta semana has recibido un total de 400.5 USDC y 0.25 ETH, a través de 4 pagos. |
| lookup-es-sabado | lookup | lookup | my_schedule | – | 1/1 | 3136 | $0.000390 | Sí, tienes un trabajo programado para este sábado de 09:00 a 13:00 en el sitio. Hay un cambio pendiente para ese horario |
| lookup-en-needs-me | lookup | lookup | my_jobs | – | 1/1 | 5785 | $0.000622 | You have a few things that need your attention:  As a worker: 1. You can still answer the offer to install shelving in a |
| lookup-pt-precisa | lookup | answer ✗ | – | – | – | 1625 | $0.000168 | Eu estou aqui para ajudar você com o que precisar! Posso te ajudar a encontrar trabalho por perto, organizar seus docume |
| lookup-es-pendiente | lookup | lookup | my_schedule, my_jobs | – | – | 4726 | $0.000550 | Hoy tienes un trabajo en sitio de 13:00 a 17:00.   También tienes estas cosas pendientes: 1. Tienes una oferta para inst |
| ask-en-made-last-week | lookup | lookup | my_payments | – | – | 3398 | $0.000588 | Last week, you received a total of 175.25 USDC and 0.1 ETH from 3 payments. |
| ask-en-work-tomorrow | lookup | lookup | my_schedule | – | – | 4335 | $0.000548 | Yes, you have two entries scheduled for tomorrow:  1. A company shift on site from 08:00 to 12:00. 2. A remote busy bloc |
| ask-en-paid-today | lookup | lookup | my_payments | – | – | 2679 | $0.000457 | Yes, you received one payment of 250 USDC today. |
| ask-en-next-off | lookup | lookup | my_schedule | – | – | 3811 | $0.000616 | You have work scheduled today until 17:00 and more tomorrow morning from 08:00 to 12:00, followed by a remote session fr |
| ask-pt-recebi-semana | lookup | lookup | my_payments | – | – | 2850 | $0.000586 | Você recebeu 400,5 USDC e 0,25 ETH esta semana, em um total de 4 pagamentos. |
| ask-pt-trabalho-amanha | lookup | lookup | my_schedule | – | – | 4166 | $0.000489 | Sim, você tem dois compromissos amanhã:  1. Um turno na empresa, presencial, das 08:00 às 12:00. 2. Um compromisso remot |
| ask-pt-proxima-folga | lookup | lookup | my_schedule | – | – | 4090 | $0.000489 | Pelo que vejo na sua agenda, você tem compromissos hoje e amanhã, mas não há nenhum período marcado como folga nos próxi |
| ask-pt-mostra-quanto | lookup | lookup | my_payments | – | – | 2758 | $0.000406 | Você recebeu um total de 400.5 USDC e 0.25 ETH esta semana, através de 4 pagamentos. |
| ask-es-pagaron-mes | lookup | lookup | my_payments | – | – | 3583 | $0.000523 | Este mes has recibido un total de 635.75 USDC y 0.35 ETH, a través de 8 pagos. |
| ask-es-turno-manana | lookup | lookup | my_schedule | – | – | 3355 | $0.000477 | Hoy tienes un trabajo presencial de 13:00 a 17:00. No aparece nada programado para la mañana. |
| ask-es-libre-domingo | lookup | lookup | my_schedule | – | – | 2712 | $0.000495 | Sí, el domingo te aparece libre en tu calendario. |
| ask-es-a-ver-si | lookup | lookup | my_schedule | – | – | 3562 | $0.000689 | Sí, tienes un trabajo programado para este sábado de 09:00 a 13:00 en el sitio. El estado aparece como aceptado, pero ha |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 71/91 (78%) | 71/91 (78%) | 1 | 0 |
| 0.4 | 71/91 (78%) | 71/91 (78%) | 1 | 0 |
| 0.45 | 71/91 (78%) | 71/91 (78%) | 0 | 1 |
| 0.5 | 70/91 (77%) | 71/91 (78%) | 0 | 2 |
| 0.55 | 70/91 (77%) | 71/91 (78%) | 0 | 2 |
| 0.6 | 70/91 (77%) | 71/91 (78%) | 0 | 2 |
| 0.65 | 70/91 (77%) | 71/91 (78%) | 0 | 2 |
| 0.7 | 69/91 (76%) | 71/91 (78%) | 0 | 3 |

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
| send-en-dollars-handle | en | action send | action send | 0.95 | amount recipient | 1368 | 2801 | 2802 | $0.000183 | Send is ready. Check the details and confirm there. |
| send-en-no-currency | en | action send | action send | 0.95 | amount recipient | 691 | 1738 | 1738 | $0.000180 | Send is ready. Check the details and confirm there. |
| send-en-usdc | en | action send | action send | 0.93 | amount recipient | 679 | 1867 | 1867 | $0.000183 | Send is ready. Check the details and confirm there. |
| send-en-euros | en | action send | action send | 0.96 | amount recipient | 546 | 1863 | 1863 | $0.000182 | Send is ready. Check the details and confirm there. |
| send-pt-manda-dolares | pt | action send | action send | 0.93 | amount recipient | 651 | 2077 | 2077 | $0.000063 | Enviar está pronto. Confira os detalhes e confirme lá. |
| send-pt-passa-reais | pt | action send | action send | 0.94 | amount currency recipient | 559 | 1732 | 1732 | $0.000173 | Enviar está pronto. Confira os detalhes e confirme lá. |
| send-pt-transfere-brl | pt | action send | action send | 0.94 | amount currency recipient | 800 | 3046 | 3046 | $0.000190 | Enviar está pronto. Confira os detalhes e confirme lá. |
| send-pt-paga-usdc | pt→es | action send | action send | 0.95 | amount recipient | 559 | 2218 | 2218 | $0.000174 | Enviar está listo. Revisa los detalles y confirma allí. |
| send-pt-envia-sem-moeda | pt | action send | action send | 0.92 | amount currency recipient | 717 | 2011 | 2011 | $0.000182 | Enviar está pronto. Confira os detalhes e confirme lá. |
| send-es-envia-dolares | es | action send | action send | 0.95 | amount recipient | 658 | 1895 | 1895 | $0.000183 | Enviar está listo. Revisa los detalles y confirma allí. |
| send-es-transfiere-pesos | es | action send | action send | 0.95 | amount recipient | 636 | 1548 | 1548 | $0.000124 | Enviar está listo. Revisa los detalles y confirma allí. |
| send-es-paga-usd | es | action send | action send | 0.91 | amount recipient | 559 | 1965 | 1965 | $0.000182 | Enviar está listo. Revisa los detalles y confirma allí. |
| send-es-dollar-sign | es | action send | action send | 0.95 | amount recipient | 709 | 2035 | 2035 | $0.000063 | Enviar está listo. Revisa los detalles y confirma allí. |
| send-es-manda-sin-moneda | es | action send | action send | 0.87 | amount recipient | 421 | 1589 | 1589 | $0.000189 | Enviar está listo. Revisa los detalles y confirma allí. |
| add-en-dollars | en | action add_money | action add_money | 0.97 | amount | 1034 | 2270 | 2270 | $0.000116 | Add money is ready. Check the details and confirm there. |
| add-en-euros | en | action add_money | action add_money | 0.98 | amount | 505 | 6507 | 6507 | $0.000181 | error: chat_action_fields_failed: chat-action gave no answer within 6000 ms |
| add-pt-reais | pt | action add_money | action add_money | 0.97 | amount currency | 1173 | 2452 | 2452 | $0.000184 | Adicionar dinheiro está pronto. Confira os detalhes e confirme lá. |
| add-pt-dolares | pt | action add_money | action add_money | 0.97 | amount | 1168 | 2485 | 2485 | $0.000174 | Adicionar dinheiro está pronto. Confira os detalhes e confirme lá. |
| add-es-usdc | es | action add_money | action add_money | 0.98 | amount | 703 | 1963 | 1963 | $0.000116 | Añadir dinero está listo. Revisa los detalles y confirma allí. |
| add-es-sin-monto | es | action add_money | action add_money | 0.97 | amount | 527 | 1770 | 1771 | $0.000056 | Añadir dinero está listo. Revisa los detalles y confirma allí. |
| find-en-passport | en | action find_document | action find_document | 0.95 | query | 354 | 1166 | 1166 | $0.000178 | Here is your document search. |
| find-pt-certificado | pt | action find_document | action find_document | 0.95 | query | 587 | 2168 | 2168 | $0.000118 | Aqui está a busca de documentos. |
| find-es-contrato | es | action find_document | action find_document | 0.92 | query✗(null) | 642 | 6643 | 6643 | $0.000051 | error: chat_action_fields_failed: chat-action gave no answer within 6000 ms |
| activity-en-app-month | en | action filter_activity | action filter_activity | 0.98 | app✗(null) month✗(null) | 977 | 6980 | 6980 | $0.000052 | error: chat_action_fields_failed: chat-action gave no answer within 6000 ms |
| activity-pt-mes | pt | lookup | lookup | 0.95 |  | 1217 | 5169 | 5169 | $0.000467 | Você recebeu um total de 900 USDC em dois pagamentos no mês passado. Como hoje é… |
| activity-es-app | es | action filter_activity | action filter_activity | 0.96 | app month | 549 | 1732 | 1732 | $0.000172 | Aquí están tus pagos. |
| schedule-en-saturday | en | lookup | lookup | 0.89 |  | 664 | 3799 | 3799 | $0.000574 | Yes, you are scheduled to work this Saturday from 09:00 to 13:00 on site. There … |
| schedule-pt-sabado | pt | lookup | lookup | 0.91 |  | 545 | 3318 | 3318 | $0.000623 | Sim, você tem um trabalho presencial no sábado, das 09:00 às 13:00. Note que há … |
| schedule-es-proximo | es | lookup | lookup | 0.95 |  | 478 | 3709 | 3709 | $0.000609 | Tu próximo turno es hoy mismo, miércoles 16 de diciembre, de 13:00 a 17:00. Es u… |
| schedule-en-show-week | en | action my_schedule | action my_schedule | 0.94 | view | 663 | 1956 | 1956 | $0.000195 | Here is your schedule. |
| schedule-pt-abre-mes | pt | action my_schedule | action my_schedule | 0.95 | view | 547 | 1728 | 1728 | $0.000190 | Aqui está sua escala. |
| schedule-es-ver-semana | es | action my_schedule | action my_schedule | 0.95 | view | 443 | 1610 | 1610 | $0.000133 | Aquí está tu horario. |
| activity-pt-app | pt | action filter_activity | action filter_activity | 0.97 | app month | 573 | 1743 | 1743 | $0.000176 | Aqui estão seus pagamentos. |
| lookup-en-made-week | en | lookup | lookup | 0.94 |  | 519 | 3170 | 3170 | $0.000643 | This week, you have received 400.5 USDC and 0.25 ETH across 4 payments. |
| lookup-pt-ganhei-semana | pt | lookup | lookup | 0.95 |  | 807 | 3426 | 3426 | $0.000464 | Você recebeu 400,5 USDC e 0,25 ETH esta semana, através de 4 pagamentos. |
| lookup-es-gane-semana | es | lookup | lookup | 0.95 |  | 567 | 3174 | 3174 | $0.000580 | Esta semana has recibido un total de 400.5 USDC y 0.25 ETH, a través de 4 pagos. |
| lookup-es-sabado | es | lookup | lookup | 0.89 |  | 522 | 3135 | 3136 | $0.000390 | Sí, tienes un trabajo programado para este sábado de 09:00 a 13:00 en el sitio. … |
| lookup-en-needs-me | en | lookup | lookup | 0.70 |  | 423 | 5785 | 5785 | $0.000622 | You have a few things that need your attention:  As a worker: 1. You can still a… |
| lookup-pt-precisa | pt | lookup | answer ✗ | 0.83 |  | 869 | 870 | 1625 | $0.000168 | Eu estou aqui para ajudar você com o que precisar! Posso te ajudar a encontrar t… |
| lookup-es-pendiente | es | lookup | lookup | 0.73 |  | 519 | 4726 | 4726 | $0.000550 | Hoy tienes un trabajo en sitio de 13:00 a 17:00.   También tienes estas cosas pe… |
| show-en-payments | en | action filter_activity | action filter_activity | 0.92 |  | 534 | 1327 | 1327 | $0.000112 | Here are your payments. |
| show-en-open-schedule | en | action my_schedule | action my_schedule | 0.91 |  | 514 | 1494 | 1494 | $0.000192 | Here is your schedule. |
| show-en-pull-up-next-week | en | action my_schedule | action my_schedule | 0.94 | view | 417 | 1701 | 1701 | $0.000195 | Here is your schedule. |
| show-en-see-payments | en | action filter_activity | action filter_activity | 0.97 | month | 712 | 2150 | 2150 | $0.000120 | Here are your payments. |
| show-pt-escala | pt | action my_schedule | action my_schedule | 0.95 |  | 552 | 1697 | 1697 | $0.000066 | Aqui está sua escala. |
| show-pt-me-mostra-turnos | pt | action my_schedule | action my_schedule | 0.96 | view | 453 | 1211 | 1211 | $0.000197 | Aqui está sua escala. |
| show-pt-abre-pagamentos | pt | action filter_activity | clarify [send, filter_activity] ✗ | 0.44 |  | 557 | 1607 | 1607 | $0.000175 | Você quis dizer uma destas? Toque em uma para abrir, ou pergunte de outro jeito. |
| show-pt-quero-ver-escala | pt | action my_schedule | action my_schedule | 0.96 |  | 572 | 1736 | 1736 | $0.000128 | Aqui está sua escala. |
| show-es-abre-horario | es | action my_schedule | action my_schedule | 0.94 |  | 533 | 1504 | 1504 | $0.000193 | Aquí está tu horario. |
| show-es-ensename-pagos | es | action filter_activity | action filter_activity | 0.59 |  | 818 | 1805 | 1805 | $0.000118 | Aquí están tus pagos. |
| show-es-muestras-septiembre | es | action filter_activity | action filter_activity | 0.97 | month | 564 | 1739 | 1739 | $0.000057 | Aquí están tus pagos. |
| show-es-turnos-mes | es | action my_schedule | action my_schedule | 0.93 | view | 539 | 1596 | 1596 | $0.000117 | Aquí está tu horario. |
| ask-en-made-last-week | en | lookup | lookup | 0.93 |  | 927 | 3398 | 3398 | $0.000588 | Last week, you received a total of 175.25 USDC and 0.1 ETH from 3 payments. |
| ask-en-work-tomorrow | en | lookup | lookup | 0.86 |  | 440 | 4335 | 4335 | $0.000548 | Yes, you have two entries scheduled for tomorrow:  1. A company shift on site fr… |
| ask-en-paid-today | en | lookup | lookup | 0.69 |  | 594 | 2679 | 2679 | $0.000457 | Yes, you received one payment of 250 USDC today. |
| ask-en-next-off | en | lookup | lookup | 0.94 |  | 542 | 3811 | 3811 | $0.000616 | You have work scheduled today until 17:00 and more tomorrow morning from 08:00 t… |
| ask-pt-recebi-semana | pt | lookup | lookup | 0.95 |  | 533 | 2849 | 2850 | $0.000586 | Você recebeu 400,5 USDC e 0,25 ETH esta semana, em um total de 4 pagamentos. |
| ask-pt-trabalho-amanha | pt | lookup | lookup | 0.89 |  | 530 | 4166 | 4166 | $0.000489 | Sim, você tem dois compromissos amanhã:  1. Um turno na empresa, presencial, das… |
| ask-pt-proxima-folga | pt | lookup | lookup | 0.95 |  | 820 | 4089 | 4090 | $0.000489 | Pelo que vejo na sua agenda, você tem compromissos hoje e amanhã, mas não há nen… |
| ask-pt-mostra-quanto | pt | lookup | lookup | 0.95 |  | 643 | 2758 | 2758 | $0.000406 | Você recebeu um total de 400.5 USDC e 0.25 ETH esta semana, através de 4 pagamen… |
| ask-es-pagaron-mes | es | lookup | lookup | 0.95 |  | 793 | 3583 | 3583 | $0.000523 | Este mes has recibido un total de 635.75 USDC y 0.35 ETH, a través de 8 pagos. |
| ask-es-turno-manana | es | lookup | lookup | 0.93 |  | 479 | 3355 | 3355 | $0.000477 | Hoy tienes un trabajo presencial de 13:00 a 17:00. No aparece nada programado pa… |
| ask-es-libre-domingo | es | lookup | lookup | 0.82 |  | 662 | 2712 | 2712 | $0.000495 | Sí, el domingo te aparece libre en tu calendario. |
| ask-es-a-ver-si | es | lookup | lookup | 0.84 |  | 386 | 3562 | 3562 | $0.000689 | Sí, tienes un trabajo programado para este sábado de 09:00 a 13:00 en el sitio. … |
| cv-en | en | action import_cv | action import_cv | 0.89 |  | 393 | 393 | 393 | $0.000157 | Import your CV is ready. Check the details and confirm there. |
| cv-pt | pt | action import_cv | action import_cv | 0.97 |  | 941 | 942 | 942 | $0.000093 | Importar seu currículo está pronto. Confira os detalhes e confirme lá. |
| cv-es | es | action import_cv | action import_cv | 0.89 |  | 798 | 799 | 799 | $0.000150 | Importar tu CV está listo. Revisa los detalles y confirma allí. |
| adddoc-en | en | action add_document | action add_document | 0.93 |  | 769 | 771 | 771 | $0.000151 | Add to Vault is ready. Check the details and confirm there. |
| adddoc-pt | pt | action add_document | action add_document | 0.94 |  | 688 | 689 | 689 | $0.000158 | Adicionar ao Cofre está pronto. Confira os detalhes e confirme lá. |
| adddoc-es | es | action add_document | action add_document | 0.87 |  | 591 | 593 | 593 | $0.000093 | Añadir a la Bóveda está listo. Revisa los detalles y confirma allí. |
| looking-en | en | action looking_for | action looking_for | 0.66 |  | 661 | 662 | 662 | $0.000031 | Looking for work is ready. Check the details and confirm there. |
| looking-pt | pt | action looking_for | action looking_for | 0.72 |  | 540 | 542 | 542 | $0.000093 | Procurando trabalho está pronto. Confira os detalhes e confirme lá. |
| looking-es | es | action looking_for | action looking_for | 0.91 |  | 547 | 549 | 549 | $0.000093 | Buscando trabajo está listo. Revisa los detalles y confirma allí. |
| message-en | en | action message | action message | 0.89 |  | 682 | 683 | 683 | $0.000157 | A new message is ready. Check the details and confirm there. |
| message-pt | pt | action message | action message | 0.94 |  | 304 | 305 | 306 | $0.000158 | Uma nova mensagem está pronto. Confira os detalhes e confirme lá. |
| message-es | es | action message | action message | 0.95 |  | 1201 | 1201 | 1202 | $0.000158 | Un mensaje nuevo está listo. Revisa los detalles y confirma allí. |
| group-en | en | action create_group | action create_group | 0.97 |  | 522 | 524 | 524 | $0.000093 | A new group is ready. Check the details and confirm there. |
| group-pt | pt | action create_group | action create_group | 0.97 |  | 559 | 560 | 560 | $0.000093 | Um novo grupo está pronto. Confira os detalhes e confirme lá. |
| group-es | es | action create_group | action create_group | 0.93 |  | 1082 | 1084 | 1084 | $0.000093 | Un grupo nuevo está listo. Revisa los detalles y confirma allí. |
| multi-pt-manda-joao | pt | action send | clarify [send] | 0.45 | amount recipient | 772 | 1999 | 1999 | $0.000182 | Você quis dizer uma destas? Toque em uma para abrir, ou pergunte de outro jeito. |
| multi-pt-conto-bia | pt | action send | action send | 0.91 | amount currency recipient | 330 | 1550 | 1550 | $0.000183 | Enviar está pronto. Confira os detalhes e confirme lá. |
| multi-pt-add-dolares | pt | action add_money | action add_money | 0.97 | amount | 572 | 1567 | 1567 | $0.000120 | Adicionar dinheiro está pronto. Confira os detalhes e confirme lá. |
| multi-pt-passaporte | pt | action find_document | action find_document | 0.95 | query | 888 | 1979 | 1979 | $0.000183 | Aqui está a busca de documentos. |
| multi-pt-correction | pt | action send | action send | 0.96 | recipient✗(null) | 596 | 6598 | 6598 | $0.000123 | error: chat_action_fields_failed: chat-action gave no answer within 6000 ms |
| multi-es-envia-sofi | es | action send | action send | 0.95 | amount recipient | 1104 | 2182 | 2182 | $0.000192 | Enviar está listo. Revisa los detalles y confirma allí. |
| multi-es-transfiere | es | action send | action send | 0.93 | amount recipient | 389 | 1465 | 1465 | $0.000183 | Enviar está listo. Revisa los detalles y confirma allí. |
| multi-es-pagos-agosto | es | action filter_activity | action filter_activity | 0.97 | month | 438 | 1600 | 1600 | $0.000180 | Aquí están tus pagos. |
| multi-es-pausa | es | action looking_for | action looking_for | 0.96 |  | 824 | 824 | 824 | $0.000032 | Buscando trabajo está listo. Revisa los detalles y confirma allí. |
| multi-es-dile-marta | es | action message | action message | 0.88 |  | 1066 | 1066 | 1066 | $0.000096 | Un mensaje nuevo está listo. Revisa los detalles y confirma allí. |
| facts-en-send-for-me | en | action send | action send | 0.96 | amount recipient | 711 | 1831 | 1831 | $0.000117 | Send is ready. Check the details and confirm there. |
| facts-en-cv-upload | en | action import_cv | action import_cv | 0.89 |  | 399 | 399 | 399 | $0.000158 | Import your CV is ready. Check the details and confirm there. |
