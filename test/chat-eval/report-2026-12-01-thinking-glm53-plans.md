# Chat evaluation, 2026-12-01

Workspace decision 0112 rule 8, the open half: the answer, work, facts and clarify prompts (36 of 97) in the Thinking tier, run back to back; its pair is `report-2026-12-01-thinking-deepseek-plans.md`. One run each.

Decision 0037's evaluation: 36 prompts from `test/chat-eval/prompts.json` through the real turn (`runChat`, the inference seam, Workers AI over REST). Models: chat-router `@cf/cloudflare/clef-flash`, chat-action `@cf/google/gemma-4-26b-a4b-it`, chat-answer `@cf/google/gemma-4-26b-a4b-it`, chat-long `@cf/google/gemma-4-26b-a4b-it`, chat-reasoning `@cf/zai-org/glm-5.3`. Early answer on. Tier thinking (high effort at or above 0.7). Run time 101 s.

## Summary

```
chat eval: 36 prompts, route 30/36 (83%), action 30/36 (83%), one tap away 30/36 (83%)
fields 2/2 (100%), candidates 2/5 (40%), router language 34/36 (94%), reply language 29/29 (100%)
wrong screen opened 1, screen missed 0, refusal missed 0, errors 0, retried 0, held back by the strict gateway 0
cost per turn mean $0.000964, p50 $0.000649, max $0.003934 (partly estimated)
latency ms p50/p95: router 584/1279, first text 1410/2971, total 1760/5396
```

"One tap away" counts an expected screen offered as the first choice of a clarify. Costs are the neurons each model reported, cached input priced as cached, at $0.011 per 1,000; a call that reported none is priced at the catalogue rates in `score.ts` from its token counts, with Clef input always estimated (characters / 4) and other counts estimated when a model reports no usage. A cancelled early answer is charged its estimated input at the catalogue rate. A ↻ marks a turn that answered after a retried router or reasoning first attempt; retries are counted apart from errors.

## By expected route

| | n | route | action | one tap away |
|---|---|---|---|---|
| answer | 21 | 19/21 (90%) | 19/21 (90%) | 19/21 (90%) |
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
| pt | 11 | 8/11 (73%) | 8/11 (73%) | 8/11 (73%) |
| es | 8 | 6/8 (75%) | 6/8 (75%) | 6/8 (75%) |

## Fields

| field | scored | correct |
|---|---|---|
| amount | 1 | 1/1 (100%) |
| recipient | 1 | 1/1 (100%) |

## Language and style

- Router language matches the prompt: 34/36 (94%).
- Answer written in the prompt's language (word-list guess): 29/29 (100%).
- Answers with banned jargon: 0; with Markdown: 2; that declined to answer: 0.

- Wrong claims (an `avoid` pattern matched): 0; facts not brought up (no `mention` pattern matched): 0.

## Cost per turn by route taken

| route | mean |
|---|---|
| answer | $0.000769 |
| clarify | $0.000047 |
| answer_long | $0.002498 |
| action | $0.000039 |

## Threshold sweep

Clef's recorded answers re-decided under other floors (no new calls). The live floors are action 0.55 and candidate 0.15.

| action floor | exact | one tap away | wrong screen | clarify instead of action |
|---|---|---|---|---|
| 0.35 | 29/36 (81%) | 29/36 (81%) | 4 | 0 |
| 0.4 | 29/36 (81%) | 29/36 (81%) | 3 | 0 |
| 0.45 | 29/36 (81%) | 29/36 (81%) | 3 | 0 |
| 0.5 | 30/36 (83%) | 30/36 (83%) | 1 | 0 |
| 0.55 | 30/36 (83%) | 30/36 (83%) | 1 | 0 |
| 0.6 | 31/36 (86%) | 31/36 (86%) | 0 | 0 |
| 0.65 | 31/36 (86%) | 31/36 (86%) | 0 | 0 |
| 0.7 | 31/36 (86%) | 31/36 (86%) | 0 | 0 |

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
| greet-en | en | answer | answer | 0.99 |  | 743 | 1600 | 1731 | $0.001616 | Hey! I'm here to help with Cofferdam — getting paid, finding work nearby, or kee… |
| greet-pt | pt | answer | answer | 0.99 |  | 1221 | 2854 | 3103 | $0.000526 | Oi, tudo bem! Como posso te ajudar hoje? Posso te mostrar como receber pagamento… |
| greet-es | es | answer | answer | 0.99 |  | 851 | 1424 | 1424 | $0.000444 | ¡Buenas tardes! ¿En qué puedo ayudarte hoy? |
| smalltalk-en | en | answer | answer | 0.72 |  | 1215 | 2585 | 4838 | $0.001098 | I'm the Cofferdam assistant. I can help you with:  - Getting paid: open Send to … |
| smalltalk-pt | pt | answer | answer | 0.97 |  | 353 | 1327 | 1561 | $0.000536 | Que bom ajudar! Se precisar de qualquer coisa sobre pagamentos, trabalhos ou seu… |
| smalltalk-es | es | answer | answer | 0.99 |  | 619 | 2207 | 2743 | $0.000592 | ¡Hola! Estoy muy bien, gracias por preguntar. ¿En qué te puedo ayudar hoy? Puedo… |
| short-en | en | answer | answer | 0.83 |  | 929 | 1471 | 1996 | $0.000721 | Payments on Cofferdam usually arrive within seconds to a few minutes, since they… |
| short-pt | pt | answer | clarify [find_document] ✗ | 0.47 |  | 446 | 1410 | 1410 | $0.000045 | Você quis dizer uma destas? Toque em uma para abrir, ou pergunte de outro jeito. |
| short-es | es | answer | clarify [send, add_money] ✗ | 0.39 |  | 622 | 1362 | 1362 | $0.000047 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| long-en-escrow | en | answer_long | answer_long | 0.99 |  | 573 | 2095 | 4311 | $0.003347 | Great question. One thing to know first: protected jobs where the hirer locks th… |
| long-en-difference | en | answer_long | answer_long | 0.98 |  | 402 | 2971 | 5396 | $0.002641 | Adding money is when you top up your own account. Receiving a payment is when so… |
| long-pt | pt | answer_long | answer_long | 0.99 |  | 344 | 2505 | 4987 | $0.003052 | Vou te explicar como funciona hoje, direitinho.  Como receber por um serviço:  1… |
| long-es | es | answer_long | answer_long | 0.98 |  | 913 | 2145 | 3988 | $0.001749 | Con gusto te explico. Un detalle primero: la verificación de identidad todavía e… |
| clarify-en-ana-20 | en→es | clarify [send] | clarify [send] | 0.24 |  | 442 | 1538 | 1538 | $0.000053 | ¿Quisiste decir una de estas? Toca una para abrirla, o pregúntame de otra forma. |
| clarify-en-thing | en | clarify [find_document, add_document] | clarify [find_document, add_document] | 0.46 |  | 485 | 1221 | 1221 | $0.000043 | Did you mean one of these? Tap one to open it, or ask me another way. |
| clarify-pt-documento | pt→es | clarify [find_document, add_document] | action find_document ✗ | 0.57 |  | 677 | 1491 | 1491 | $0.000042 | Buscar un documento está listo. Revisa los detalles y confirma allí. |
| clarify-pt-joao | pt | clarify [message] | answer ✗ | 0.99 |  | 1102 | 2046 | 2406 | $0.000649 | Oi! Vi que você perguntou sobre o João, mas essa é a primeira mensagem da nossa … |
| clarify-es-trabajo | es | clarify [looking_for] | answer ✗ | 0.85 |  | 526 | 967 | 1447 | $0.000796 | Puedes activar "Buscar trabajo" desde la Tarjeta de Trabajo o desde tu CV guarda… |
| multi-pt-quanto-tempo | pt | answer | answer | 0.93 |  | 614 | 1654 | 2075 | $0.000893 | Dentro do Cofferdam, o dinheiro aparece na sua conta logo depois que a pessoa en… |
| multi-pt-valeu | pt | answer | answer | 0.88 |  | 1526 | 2808 | 2987 | $0.000596 | Que bom que ajudou! Se quiser, dá pra adicionar seus documentos por foto ou PDF … |
| multi-es-explica | es | answer_long | answer_long | 0.99 |  | 382 | 3434 | 6557 | $0.003934 | ¡Claro! Te explico cómo funciona hoy en día:  Cómo cobras un trabajo  1. Termino… |
| work-en-rotation | en | answer | answer | 0.83 |  | 818 | 1326 | 1995 | $0.000752 | Typical rotations in the Gulf of Mexico run 14/14 or 14/7 — that's 14 days on th… |
| work-en-rotation-after-search | en | answer_long | answer ✗ | 0.69 |  | 396 | 955 | 1558 | $0.000792 | In the Gulf of Mexico, the most common rotation is 14 days on and 14 days off, t… |
| work-en-rigger-pay | en | answer | answer | 0.67 |  | 584 | 1037 | 1760 | $0.001027 | Offshore riggers in Brazil typically earn somewhere in the range of R$4,000 to R… |
| work-pt-marinheiro | pt | answer | answer | 0.77 |  | 681 | 1247 | 2714 | $0.001334 | Varia bastante conforme a função, a empresa e o tipo de embarcação. Alguns númer… |
| work-es-horas-after-search | es | answer | answer | 0.75 |  | 557 | 1214 | 1602 | $0.000743 | En una plataforma offshore lo típico es trabajar 12 horas al día, en turnos de d… |
| work-en-drillship | en | answer | answer | 0.79 |  | 458 | 1408 | 1852 | $0.000772 | Yes, 28/28 is one of the most common rotations on drillships — along with 21/21 … |
| facts-en-employer-vault | en | answer | answer | 0.85 |  | 326 | 793 | 1160 | $0.000621 | No. Nobody can see your Vault — not your employer, not hirers, not even Cofferda… |
| facts-pt-patrao-documentos | pt | answer | answer | 0.68 |  | 267 | 701 | 1081 | $0.000643 | Não. Ninguém consegue ver seus documentos: nem seu patrão, nem contratantes, nem… |
| facts-en-fees | en | answer | answer | 0.94 |  | 796 | 1244 | 1616 | $0.000630 | No, never. Workers keep 100% of their pay, and Cofferdam is free for workers. Ri… |
| facts-es-comision | es | answer | answer | 0.81 |  | 313 | 849 | 1143 | $0.000593 | No. Cofferdam es gratis para trabajadores: te quedas con el 100% de tu pago y ho… |
| facts-en-custody | en | answer | answer | 0.72 |  | 1279 | 1726 | 1884 | $0.000551 | No. Your account is yours: Cofferdam never holds your money and can't move it. Y… |
| facts-en-lost-phone | en | answer_long | answer_long | 0.71 |  | 692 | 1115 | 1765 | $0.000995 | Sorry about the phone! You can get your account back on a new device:  1. Instal… |
| facts-pt-recuperar | pt | answer_long | answer_long | 0.74 |  | 310 | 1208 | 2354 | $0.001772 | Que pena pelo celular! Veja como recuperar sua conta em um aparelho novo:  1. Ba… |
| facts-en-send-for-me | en | action send | action send | 0.92 | amount recipient | 916 | 1434 | 1434 | $0.000052 | Send is ready. Check the details and confirm there. |
| facts-en-cv-upload | en | action import_cv | action import_cv | 0.86 |  | 495 | 495 | 495 | $0.000022 | Import your CV is ready. Check the details and confirm there. |
