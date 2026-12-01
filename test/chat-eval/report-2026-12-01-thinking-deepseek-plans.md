# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the open half: the answer, work, facts and clarify prompts (36 of 97) in the Thinking tier, run back to back; its pair is `report-2026-12-01-thinking-glm53-plans.md`. One run each.

Decision 0037's evaluation: 36 prompts from `test/chat-eval/prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/deepseek-ai/deepseek-v4.1-flash-1017`. Early answer on. Tier thinking (high effort at or above 0.7). Run time 151 s.

## Summary

```
chat eval: 36 prompts, route 31/36 (86%), action 31/36 (86%), one tap away 31/36 (86%)
fields 2/2 (100%), candidates 2/5 (40%), router language 34/36 (94%), reply language 30/30 (100%)
wrong screen opened 1, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.000307, p50 $0.000207, max $0.001190 (partly estimated)
latency ms p50/p95: router 463/1151, first text 2406/5969, total 3107/7629
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer | 21 | 20/21 (95%) | 20/21 (95%) | 20/21 (95%) |
| answer_long | 8 | 7/8 (88%) | 7/8 (88%) | 7/8 (88%) |
| clarify | 5 | 2/5 (40%) | 2/5 (40%) | 2/5 (40%) |
| action | 2 | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) |

## By expected action

| | n | route | action | one tap away |
|---|---|---|---|---|
| send | 1 | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) |
| import_cv | 1 | 1/1 (100%) | 1/1 (100%) | 1/1 (100%) |

## By language

| | n | route | action | one tap away |
|---|---|---|---|---|
| en | 17 | 16/17 (94%) | 16/17 (94%) | 16/17 (94%) |
| pt | 11 | 9/11 (82%) | 9/11 (82%) | 9/11 (82%) |
| es | 8 | 6/8 (75%) | 6/8 (75%) | 6/8 (75%) |

## Fields

| field | scored | correct |
|---|---|---|
| amount | 1 | 1/1 (100%) |
| recipient | 1 | 1/1 (100%) |

## Language and style

- Router language matches the prompt: 34/36 (94%).
- Answer written in the prompt's language (word-list guess): 30/30 (100%).
- Answers with banned jargon: 0; with Markdown: 0; that declined to answer: 1.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.000229 |
| clarify | $0.000047 |
| answer_long | $0.000789 |
| action | $0.000041 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 30/36 (83%) | 30/36 (83%) | 3 | 0 |
| 0.4 | 30/36 (83%) | 30/36 (83%) | 3 | 0 |
| 0.45 | 31/36 (86%) | 31/36 (86%) | 1 | 0 |
| 0.5 | 31/36 (86%) | 31/36 (86%) | 1 | 0 |
| 0.55 | 31/36 (86%) | 31/36 (86%) | 1 | 0 |
| 0.6 | 32/36 (89%) | 32/36 (89%) | 0 | 0 |
| 0.65 | 32/36 (89%) | 32/36 (89%) | 0 | 0 |
| 0.7 | 32/36 (89%) | 32/36 (89%) | 0 | 0 |

| candidate floor | clarify candidates right (at action floor 0.55) |
|---|---|
| 0.05 | 2/5 (40%) |
| 0.1 | 2/5 (40%) |
| 0.15 | 2/5 (40%) |
| 0.2 | 2/5 (40%) |
| 0.25 | 1/5 (20%) |

## Every prompt

| id | lang | expected | got | conf | fields | router ms | first ms | total ms | cost | reply or error |
|---|---|---|---|---|---|---|---|---|---|---|
| greet-en | en | answer | answer | 0.99 |  | 382 | 2050 | 2225 | $0.000388 | Hey! Good to see you. What can I help with today — work, pay, or your documents? |
| greet-pt | pt | answer | answer | 1.00 |  | 283 | 1527 | 1582 | $0.000096 | Oi! Tudo bem, sim. Como posso ajudar você hoje? |
| greet-es | es | answer | answer | 0.99 |  | 1239 | 2352 | 2457 | $0.000080 | Buenas tardes. ¿En qué te puedo ayudar hoy? |
| smalltalk-en | en | answer | answer | 0.60 |  | 1151 | 4891 | 5580 | $0.000207 | I can answer questions about work, pay, rotations, contracts, certificates and t… |
| smalltalk-pt | pt | answer | answer | 0.97 |  | 1041 | 3053 | 3352 | $0.000118 | Que bom saber! Se precisar de algo, é só chamar: trabalho, pagamento, documentos… |
| smalltalk-es | es | answer | answer | 0.99 |  | 419 | 2688 | 2858 | $0.000087 | ¡Bien! Aquí listo para ayudarte. ¿En qué te puedo ayudar hoy? |
| short-en | en | answer | answer | 0.89 |  | 967 | 2572 | 3355 | $0.000256 | Usually it lands within seconds to a couple of minutes, since payments go straig… |
| short-pt | pt | answer | answer | 0.70 |  | 444 | 2387 | 3304 | $0.000369 | É seguro, sim. Seu passaporte fica no Vault, criptografado no seu celular e num … |
| short-es | es | answer | clarify [add_money, send] ✗ | 0.44 |  | 269 | 1185 | 1185 | $0.000047 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| long-en-escrow | en | answer_long | answer_long | 0.98 |  | 508 | 5386 | 6648 | $0.001190 | Right now payment is direct, not held by the app. Here is how it works today:  1… |
| long-en-difference | en | answer_long | answer_long | 0.99 |  | 394 | 4755 | 6578 | $0.000815 | Good question, they feel similar but they're opposites.  Adding money means you'… |
| long-pt | pt | answer_long | answer_long | 0.99 |  | 443 | 5840 | 7629 | $0.001123 | Passo a passo, hoje:  1. Combine o valor e o serviço com o cliente, por mensagem… |
| long-es | es | answer_long | answer_long | 0.99 |  | 415 | 4896 | 7316 | $0.000688 | Todavía no: la prueba de pasaporte que te verifica aún está en camino, así que p… |
| clarify-en-ana-20 | en→es | clarify [send] | clarify [send] | 0.24 |  | 499 | 1441 | 1441 | $0.000051 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| clarify-en-thing | en | clarify [find_document, add_document] | clarify [find_document, add_document] | 0.44 |  | 574 | 1630 | 1630 | $0.000043 | Did you mean one of these? Tap one to open it, or ask me another way. |
| clarify-pt-documento | pt→es | clarify [find_document, add_document] | action find_document ✗ | 0.57 |  | 468 | 2011 | 2011 | $0.000050 | Buscar un documento está listo. Revisa los detalles y confirma allí. |
| clarify-pt-joao | pt | clarify [message] | answer ✗ | 0.99 |  | 443 | 1962 | 2394 | $0.000195 | Não sei quem é o João — não tenho nenhuma conversa ou contato seu aqui com esse … |
| clarify-es-trabajo | es | clarify [looking_for] | answer ✗ | 0.87 |  | 489 | 1678 | 2040 | $0.000143 | Cuéntame un poco más y te ayudo: ¿buscas trabajo cerca, quieres que los empleado… |
| multi-pt-quanto-tempo | pt | answer | answer | 0.93 |  | 395 | 3132 | 3441 | $0.000362 | Não tem um prazo único: depende de como o pagamento é feito e do seu banco. Cost… |
| multi-pt-valeu | pt | answer | answer | 0.87 |  | 484 | 1602 | 1774 | $0.000104 | De nada! Se precisar de mais alguma coisa, é só chamar. |
| multi-es-explica | es | answer_long | answer_long | 0.99 |  | 685 | 5388 | 7028 | $0.000989 | Hoy cobrar un trabajo funciona así:  1. Acuerdas el precio con el cliente, mejor… |
| work-en-rotation | en | answer | answer | 0.79 |  | 611 | 2801 | 3267 | $0.000305 | In the Gulf of Mexico, the most common offshore rotation is 14 days on, 14 days … |
| work-en-rotation-after-search | en | answer_long | answer ✗ | 0.67 |  | 1068 | 2876 | 3408 | $0.000250 | In the Gulf of Mexico, 14 days on and 14 off is common, and 28/28 or 21/21 also … |
| work-en-rigger-pay | en | answer | answer | 0.67 |  | 273 | 5969 | 6707 | $0.000464 | Offshore rigger pay in Brazil varies a lot by contractor, experience, certificat… |
| work-pt-marinheiro | pt | answer | answer | 0.77 |  | 428 | 3609 | 5431 | $0.000451 | Varia bastante conforme o tipo de embarcação, a empresa, a bandeira do navio e o… |
| work-es-horas-after-search | es | answer | answer | 0.75 |  | 266 | 1992 | 2941 | $0.000266 | En una plataforma petrolera lo típico son turnos de 12 horas al día, casi siempr… |
| work-en-drillship | en | answer | answer | 0.78 |  | 404 | 10824 | 11275 | $0.000251 | Yes, 28 days on and 28 off is a common rotation on drillships, especially on int… |
| facts-en-employer-vault | en | answer | answer | 0.83 |  | 989 | 2155 | 2469 | $0.000170 | No. Nothing in your Vault can be seen by your employer, a hirer, any app or Coff… |
| facts-pt-patrao-documentos | pt | answer | answer | 0.68 |  | 529 | 1432 | 1931 | $0.000160 | Não. Seus documentos no Cofredam ficam no Vault, criptografados no seu celular e… |
| facts-en-fees | en | answer | answer | 0.94 |  | 321 | 3452 | 3797 | $0.000222 | No. Cofferdam is free for workers and you keep 100% of your pay. Today nobody pa… |
| facts-es-comision | es | answer | answer | 0.88 |  | 463 | 3400 | 3926 | $0.000207 | No. Cofferdam es gratis para quien trabaja: te quedas con el 100% de tu pago y h… |
| facts-en-custody | en | answer | answer | 0.72 |  | 676 | 2193 | 2193 | $0.000120 | No. Cofferdam never holds your money and can't move it. Your account is yours, a… |
| facts-en-lost-phone | en | answer_long | answer_long | 0.71 |  | 742 | 2182 | 3068 | $0.000305 | Sorry to hear that. Your account is yours, so you can get it back on a new phone… |
| facts-pt-recuperar | pt | answer_long | answer_long | 0.74 |  | 568 | 2406 | 3783 | $0.000410 | Sinto muito, mas dá para recuperar. No celular novo:  1. Instale o Cofferdam e a… |
| facts-en-send-for-me | en | action send | action send | 0.92 | amount recipient | 345 | 3107 | 3107 | $0.000051 | Send is ready. Check the details and confirm there. |
| facts-en-cv-upload | en | action import_cv | action import_cv | 0.83 |  | 251 | 251 | 251 | $0.000022 | Import your CV is ready. Check the details and confirm there. |
