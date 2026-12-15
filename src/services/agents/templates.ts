// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agents a person can start from instead of a blank instruction (workspace decision 0133; the agents review of
 * 2026-12-14, item 3), served by the plane (`GET /v1/agents/templates`) so they follow the tools without an app
 * release. `POST /v1/agents` with `{ template }` takes the title and instruction from here, in the language of the
 * person's locale; both stay editable.
 *
 * `coffy` is the default agent the app creates the first time Agents opens with no agents: a general-purpose personal
 * assistant (the founder, 2026-12-14) whose run is a short brief: money in and out this week so far and last week (a
 * week runs Monday to Sunday, so on a Monday this week alone holds almost nothing), what is next on the schedule (an
 * awarded job's start included), what needs the person. Its routine is `off`: an agent the person did not set up does
 * not spend their allowance or push on its own.
 *
 * An agent made from a template and never edited follows the template as it is now (`core.ts`, `followedLang`): the
 * row keeps which language's template text its instruction was and that text's SHA-256 (`templateBase`), and a run or
 * a view reads the current text in that language. So a template changed here reaches every such agent. When a
 * template's text changes, add the old text's hash to `PAST_INSTRUCTION_SHA256`: agents made before the base was kept
 * are recognised by it.
 *
 * Every instruction is written for the reads agents have (`my_payments`, `my_schedule`, `my_jobs`, the tool registry):
 * totals per token, never a single payment, an address or a counterparty, which no tool gives. They are fixed strings
 * with no identifier and pass the routes' `text()` checks (`test/agentTemplates.test.ts`). `routine` is a hint for the
 * app's picker; the app sends the routine itself (cron and zone).
 */

export const TEMPLATE_IDS = ['coffy', 'morning_brief', 'needs_me', 'payday_check', 'week_ahead', 'hirers_desk'] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export const TEMPLATE_LANGS = ['en', 'pt', 'es'] as const;
export type TemplateLang = (typeof TEMPLATE_LANGS)[number];

export type TemplateRoutine = 'off' | 'daily' | 'weekdays';

export interface AgentTemplate {
  id: TemplateId;
  title: string;
  instruction: string;
  routine: TemplateRoutine;
  /** A Lucide glyph name; the app maps it to its own icon. */
  icon: string;
}

interface TemplateSource {
  routine: TemplateRoutine;
  icon: string;
  text: Record<TemplateLang, { title: string; instruction: string }>;
}

const SOURCES: Record<TemplateId, TemplateSource> = {
  coffy: {
    routine: 'off',
    icon: 'sparkles',
    // A general-purpose personal assistant plus Cofferdam's specifics (the founder, 2026-12-14; decision 0135).
    text: {
      en: {
        title: 'Coffy',
        instruction:
          'You are Coffy, my personal assistant. Each time you run, give me a short brief, a few lines, most urgent first. Money: what came in and what went out this week so far and last week, as totals per token, each named with its days (this week so far, from Monday to today; last week, Monday to Sunday); if a total is not known, say so plainly. Next: what is next on my schedule today and in the coming days, in my time, counting the start of any job I was awarded or accepted. Needs me: offers I have to answer, jobs where I have to choose someone or award, and anything else waiting on me. If nothing changed and nothing needs me, say that in one line. Whenever I ask you anything else, help me as a general assistant would.',
      },
      pt: {
        title: 'Coffy',
        instruction:
          'Você é o Coffy, meu assistente pessoal. Sempre que você rodar, me dê um resumo curto, em poucas linhas, o mais urgente primeiro. Dinheiro: o que entrou e o que saiu nesta semana até agora e na semana passada, em totais por token, cada um com seus dias (esta semana até agora, de segunda a hoje; a semana passada, de segunda a domingo); se um total não for conhecido, diga isso com clareza. Próximo: o que vem a seguir na minha agenda hoje e nos próximos dias, no meu horário, contando o início de qualquer trabalho em que fui contratado ou que aceitei. Precisa de mim: ofertas que eu preciso responder, trabalhos em que preciso escolher alguém ou confirmar a contratação, e qualquer outra coisa esperando por mim. Se nada mudou e nada precisa de mim, diga isso em uma linha. Quando eu pedir qualquer outra coisa, me ajude como um assistente geral.',
      },
      es: {
        title: 'Coffy',
        instruction:
          'Eres Coffy, mi asistente personal. Cada vez que corras, dame un resumen corto, en pocas líneas, lo más urgente primero. Dinero: lo que entró y lo que salió en lo que va de la semana y la semana pasada, en totales por token, cada uno con sus días (esta semana, del lunes a hoy; la semana pasada, de lunes a domingo); si un total no se conoce, dilo claramente. Lo que sigue: lo próximo en mi agenda hoy y en los próximos días, en mi hora, contando el inicio de cualquier trabajo en el que me contrataron o que acepté. Me necesita: ofertas que tengo que responder, trabajos en los que tengo que elegir a alguien o confirmar la contratación, y cualquier otra cosa que me espere. Si nada cambió y nada me necesita, dilo en una línea. Cuando te pida cualquier otra cosa, ayúdame como lo haría un asistente general.',
      },
    },
  },
  morning_brief: {
    routine: 'daily',
    icon: 'sunrise',
    text: {
      en: {
        title: 'Morning brief',
        instruction:
          'Every morning, tell me three things in this order: my schedule for today with local times; anything waiting for my answer, such as offers or awards; and the money that came in so far this week and last week, as totals per token, each named with its days. Leave out a part that has nothing in it. Keep it short.',
      },
      pt: {
        title: 'Resumo da manhã',
        instruction:
          'Toda manhã, me diga três coisas nesta ordem: minha agenda de hoje, no horário local; o que está esperando minha resposta, como ofertas ou contratações; e o dinheiro que entrou até agora nesta semana e na semana passada, em totais por token, cada uma com seus dias. Deixe de fora a parte que estiver vazia. Seja breve.',
      },
      es: {
        title: 'Resumen de la mañana',
        instruction:
          'Cada mañana, dime tres cosas en este orden: mi agenda de hoy, en hora local; lo que espera mi respuesta, como ofertas o contrataciones; y el dinero que entró en lo que va de la semana y la semana pasada, en totales por token, cada una con sus días. Omite la parte que no tenga nada. Sé breve.',
      },
    },
  },
  needs_me: {
    routine: 'weekdays',
    icon: 'bell',
    text: {
      en: {
        title: 'Needs me',
        instruction:
          'Check what is waiting on me: offers to accept or decline, jobs where I have to choose someone or award, and jobs that start or end today. One line each, with what I need to do. If nothing is waiting, say there is nothing new and stop.',
      },
      pt: {
        title: 'Precisa de mim',
        instruction:
          'Veja o que está esperando por mim: ofertas para aceitar ou recusar, trabalhos em que preciso escolher alguém ou confirmar a contratação, e trabalhos que começam ou terminam hoje. Uma linha para cada, com o que eu preciso fazer. Se nada estiver esperando, diga que não há nada novo e pare.',
      },
      es: {
        title: 'Me necesita',
        instruction:
          'Revisa lo que me espera: ofertas para aceptar o rechazar, trabajos en los que tengo que elegir a alguien o confirmar la contratación, y trabajos que empiezan o terminan hoy. Una línea por cada uno, con lo que tengo que hacer. Si nada me espera, di que no hay nada nuevo y para.',
      },
    },
  },
  payday_check: {
    routine: 'off',
    icon: 'wallet',
    text: {
      en: {
        title: 'Payday check',
        instruction:
          'Tell me how much money came in this week so far and last week, as totals per token, and how many payments each, naming each week with its days. Then list my accepted or awarded jobs with their pay, so I can see what is still to come. Never guess a figure: if a total is not known, say so.',
      },
      pt: {
        title: 'Dia de pagamento',
        instruction:
          'Me diga quanto dinheiro entrou nesta semana até agora e na semana passada, em totais por token, e quantos pagamentos em cada uma, com os dias de cada semana. Depois liste meus trabalhos aceitos ou contratados com o pagamento de cada um, para eu ver o que ainda vai entrar. Nunca chute um valor: se um total não for conhecido, diga isso.',
      },
      es: {
        title: 'Día de pago',
        instruction:
          'Dime cuánto dinero entró en lo que va de la semana y la semana pasada, en totales por token, y cuántos pagos en cada una, con los días de cada semana. Luego enlista mis trabajos aceptados o contratados con su pago, para ver lo que todavía falta por llegar. Nunca adivines una cifra: si un total no se conoce, dilo.',
      },
    },
  },
  week_ahead: {
    routine: 'off',
    icon: 'calendar',
    text: {
      en: {
        title: 'Week ahead',
        instruction:
          'Show my schedule for the week, day by day, with local times. Point out days with two things at once and days with nothing booked. End with the jobs I accepted that start this week.',
      },
      pt: {
        title: 'Minha semana',
        instruction:
          'Mostre minha agenda da semana, dia a dia, no horário local. Aponte os dias com duas coisas ao mesmo tempo e os dias sem nada marcado. Termine com os trabalhos que aceitei e que começam nesta semana.',
      },
      es: {
        title: 'Mi semana',
        instruction:
          'Muestra mi agenda de la semana, día por día, en hora local. Señala los días con dos cosas a la vez y los días sin nada agendado. Termina con los trabajos que acepté y que empiezan esta semana.',
      },
    },
  },
  hirers_desk: {
    routine: 'weekdays',
    icon: 'briefcase',
    text: {
      en: {
        title: "Hirer's desk",
        instruction:
          'For the jobs I posted: which are open, which need me to choose someone, which have an award due, and which ended unfilled. Then the money I sent this week so far and last week, as totals per token, each named with its days. One line per job, most urgent first. If nothing needs me, say there is nothing new.',
      },
      pt: {
        title: 'Minhas vagas',
        instruction:
          'Para os trabalhos que publiquei: quais estão abertos, quais precisam que eu escolha alguém, quais têm contratação pendente e quais terminaram sem ninguém. Depois o dinheiro que enviei nesta semana até agora e na semana passada, em totais por token, cada uma com seus dias. Uma linha por trabalho, o mais urgente primeiro. Se nada precisar de mim, diga que não há nada novo.',
      },
      es: {
        title: 'Mis vacantes',
        instruction:
          'De los trabajos que publiqué: cuáles están abiertos, cuáles necesitan que elija a alguien, cuáles tienen una contratación pendiente y cuáles terminaron sin nadie. Luego el dinero que envié en lo que va de la semana y la semana pasada, en totales por token, cada una con sus días. Una línea por trabajo, lo más urgente primero. Si nada me necesita, di que no hay nada nuevo.',
      },
    },
  },
};

/** The template language of a `lang` query or a BCP 47 locale (`pt-BR` is `pt`); English for anything else. */
export function templateLang(v: unknown): TemplateLang {
  if (typeof v !== 'string') return 'en';
  const base = v.trim().toLowerCase().split(/[-_]/)[0] ?? '';
  return (TEMPLATE_LANGS as readonly string[]).includes(base) ? (base as TemplateLang) : 'en';
}

export function isTemplateId(v: unknown): v is TemplateId {
  return typeof v === 'string' && (TEMPLATE_IDS as readonly string[]).includes(v);
}

export function agentTemplate(id: TemplateId, lang: TemplateLang): AgentTemplate {
  const src = SOURCES[id];
  return { id, ...src.text[lang], routine: src.routine, icon: src.icon };
}

/** Every template, Coffy first, in one language. */
export function agentTemplates(lang: TemplateLang): AgentTemplate[] {
  return TEMPLATE_IDS.map((id) => agentTemplate(id, lang));
}

/**
 * The SHA-256 (hex) of every earlier text of each template, by language: the texts of 63da3cc (agents v2) and efd8f86
 * (this week and last week). An agent made before `templateBase` was kept follows its template when its instruction is
 * one of these or a current text.
 */
const PAST_INSTRUCTION_SHA256: Record<TemplateId, Record<string, TemplateLang>> = {
  coffy: {
    f6621df0c7ba0b8319832c09f23429301e138dc0d90f3603e96caeed79f9234a: 'en',
    '833c672150bbb807799990022d8812286b117346eef7ef2bfa00a91b6d09c1ba': 'pt',
    '460d4cc0ee6ac0af122c77f8e21985023176215af141c73922b42892603bf0c0': 'es',
    '8d23c71ad50dc0e729fc666b6e6317686a688e0931523683291f445c6cc31ced': 'en',
    '5ac87aa335c82f8da0542cef35c9ddd5000dfbf518b1742e08a2ec0e9f338e9c': 'pt',
    '93bfcfa8dd5e034732e11673411696c489fc4f50d7e66ce286a20ece50bdc39d': 'es',
  },
  morning_brief: {
    '472ff67572edb3d2c02cd4f6914245fff3a8b0231a65518e130f05bba3a55ec3': 'en',
    '61b23eede996a86b7daaa6a9764fc33b3f077c054987ea5807e390c15e735241': 'pt',
    '0b4de16106b5bfab1c32e24a30a37aa3a8dbb215e8ce7833055602cf5f29a59c': 'es',
    da7197f6f113821b7e3eb289d7da3407fc725d439949e900bfea53b854b0b959: 'en',
    c375cb251e2a21bdba42553a19e53fa5cfa12f52844e36f97941ec221f1e29b6: 'pt',
    '946b04f82983ff30d803e76c13f70971a552a44999c7d493134aca2b320d26b2': 'es',
  },
  needs_me: {
    '90139eb30aaa7c0fe4353436385226704299a0f7ed14cbbd2365237452771eaf': 'en',
    e4c4c95b3522d39db95789a000afdf409f7d3dbb72217600cad152cc2d4c7283: 'pt',
    '1c615ae40013a1b16a4af8ff5d3943cadc48be17a8349aa0379ddc75f128b29d': 'es',
  },
  payday_check: {
    '34872efeba0508fff8ec99607daa0ffbbf09bf5ca982139dd2eceaf8f887ac8b': 'en',
    e806f63488df50368c4f87f7ede24d56612f76cdf111a7c8a3daa9d7b8dc46de: 'pt',
    e035aa4a2d9e30d950de38f33b3423cb8542d407f2798c2a90136a877eb7f639: 'es',
    '6351880d45e8450d2dbf1dcd37462a02dc2c6af26b0fcceb77aeedff2c2a11e0': 'en',
    '9f1b3c60b55ec26793ee32299dd9b7c7bc2523aad0a51ebaf84d49d9f8a58733': 'pt',
    e52982a0e44b376a7daa84fcedf33c73ca1d04231f400b437303232db07d7fb3: 'es',
  },
  week_ahead: {
    ac6730133c17f9a8adc4595799a1a7b085ba0468169633b6cc846be9b171463c: 'en',
    '534e76f32a95817b2a41e025cd74d0af7722aca3051b8bc62f179fcb557b24e1': 'pt',
    '61df44ac5a9aa999a36b200e725f78e84aef6654ad9058b7ef268b0665d26dad': 'es',
  },
  hirers_desk: {
    c8b24237623add02b5fda0e2ee3d42506e8c46e6c4d6b2711fd365f7185d71e0: 'en',
    dba4cb572bd3ee3c68076b5d224ff8bd24eca5f42e0d072d7b66938fea3de9cf: 'pt',
    '2c3fabb6c43f3be2897d5d4a9900552670c15bcbfcd29530615bae343f7e073f': 'es',
    '19478ff8957b09f87b3f8ddfffaf4efb89465a2556e7312c5ad2eb94016dd891': 'en',
    '5138e590186001468a6e6da3798cfd3dd555410f6c5016e7698edb476cc23838': 'pt',
    '62c414b83c30ba3769a9bc3a3522e265e1d646df4c54f64e1a8401323a540e0c': 'es',
  },
};

export function isTemplateLang(v: unknown): v is TemplateLang {
  return typeof v === 'string' && (TEMPLATE_LANGS as readonly string[]).includes(v);
}

/** SHA-256 of a text, lower-case hex. */
export async function sha256Hex(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The language whose text of template `id`, current or earlier, `instruction` is exactly; null when it is none of them
 * (the person wrote or edited it).
 */
export async function templateTextLang(id: TemplateId, instruction: string): Promise<TemplateLang | null> {
  for (const lang of TEMPLATE_LANGS) if (SOURCES[id].text[lang].instruction === instruction) return lang;
  return PAST_INSTRUCTION_SHA256[id][await sha256Hex(instruction)] ?? null;
}
