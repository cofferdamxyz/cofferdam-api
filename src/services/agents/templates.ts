// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The agents a person can start from instead of a blank instruction (workspace decision 0133; the agents review of
 * 2026-12-14, item 3), served by the plane (`GET /v1/agents/templates`) so they follow the tools without an app
 * release. `POST /v1/agents` with `{ template }` takes the title and instruction from here, in the language of the
 * person's locale; both stay editable.
 *
 * `coffy` is the default agent the app creates the first time Agents opens with no agents: money in and out this week
 * so far and last week (a week runs Monday to Sunday, so on a Monday this week alone holds almost nothing), what is
 * next, what needs the person. Its routine is `off`: an agent the person did not set up does not spend their
 * allowance or push on its own.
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
    text: {
      en: {
        title: 'Coffy',
        instruction:
          'Give me a short update on three things. Money: what came in and what went out this week so far and last week, as totals per token, read together and each named with its days (this week so far, from Monday to today; last week, Monday to Sunday); if a total is not known, say so plainly. Next: what is next on my schedule today and in the coming days, with local times. Needs me: offers I have to answer, jobs where I have to choose someone or award, and anything else waiting on me. A few lines, most urgent first. If nothing changed and nothing needs me, say that in one line.',
      },
      pt: {
        title: 'Coffy',
        instruction:
          'Me dê um resumo curto de três coisas. Dinheiro: o que entrou e o que saiu nesta semana até agora e na semana passada, em totais por token, lidos juntos e cada um com seus dias (esta semana até agora, de segunda a hoje; a semana passada, de segunda a domingo); se um total não for conhecido, diga isso com clareza. Próximo: o que vem a seguir na minha agenda hoje e nos próximos dias, no horário local. Precisa de mim: ofertas que eu preciso responder, trabalhos em que preciso escolher alguém ou confirmar a contratação, e qualquer outra coisa esperando por mim. Poucas linhas, o mais urgente primeiro. Se nada mudou e nada precisa de mim, diga isso em uma linha.',
      },
      es: {
        title: 'Coffy',
        instruction:
          'Dame un resumen corto de tres cosas. Dinero: lo que entró y lo que salió en lo que va de la semana y la semana pasada, en totales por token, leídos juntos y cada uno con sus días (esta semana, del lunes a hoy; la semana pasada, de lunes a domingo); si un total no se conoce, dilo claramente. Lo que sigue: lo próximo en mi agenda hoy y en los próximos días, en hora local. Me necesita: ofertas que tengo que responder, trabajos en los que tengo que elegir a alguien o confirmar la contratación, y cualquier otra cosa que me espere. Pocas líneas, lo más urgente primero. Si nada cambió y nada me necesita, dilo en una línea.',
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
