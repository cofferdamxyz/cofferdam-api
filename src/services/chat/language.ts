// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * The language a message is written in, read from its words by code: no model is asked. The phone's own rule
 * (cofferdam-app `src/lib/localAi/chatLanguage.ts`), with the words a request to the chat's screens uses added.
 */

import type { ChatLanguage } from './router.js';

/** Short words often written in one language and rarely in the other two, accents folded; shared ones are left out. */
const WORDS: Readonly<Record<ChatLanguage, ReadonlySet<string>>> = {
  en: new Set([
    'the', 'and', 'of', 'with', 'for', 'to', 'from', 'in', 'on', 'at', 'is', 'are', 'was', 'were', 'be', 'an', 'if', 'or',
    'not', 'just', 'im', 'you', 'your', 'my', 'we', 'our', 'they', 'it', 'its', 'this', 'that', 'there', 'what',
    'whats', 'why', 'how', 'who', 'where', 'when', 'which', 'can', 'could', 'would', 'should', 'will', 'does', 'did',
    'dont', 'didnt', 'cant', 'have', 'has', 'get', 'want', 'need', 'help', 'please', 'thanks', 'thank', 'hello', 'hi',
    'hey', 'yes', 'about', 'mean', 'english',
    'send', 'pay', 'show', 'open', 'find', 'tell', 'create', 'add', 'dollars', 'bucks', 'today', 'tomorrow', 'yesterday', 'week', 'money', 'job', 'work', 'am', 'good', 'morning', 'any',
  ]),
  pt: new Set([
    'voce', 'voces', 'nao', 'sim', 'obrigado', 'obrigada', 'valeu', 'ola', 'oi', 'tchau', 'tudo', 'bem', 'beleza', 'quem',
    'qual', 'quais', 'isso', 'isto', 'esse', 'essa', 'meu', 'minha', 'meus', 'minhas', 'seu', 'sua', 'estou', 'com',
    'da', 'dos', 'das', 'na', 'nas', 'um', 'uma', 'pra', 'eu', 'ele', 'ela', 'eles', 'elas', 'tambem', 'muito', 'muita',
    'preciso', 'quero', 'posso', 'pode', 'fazer', 'trabalho', 'onde', 'quando', 'ainda', 'agora', 'entao', 'ta',
    'dinheiro', 'pagamento', 'conta', 'ajuda', 'ajudar', 'falar', 'fala',
    'reais', 'mostra', 'mostre', 'hoje', 'amanha', 'ontem', 'pro', 'pros', 'ao', 'aos', 'escala', 'curriculo', 'mim', 'bom', 'dia',
  ]),
  es: new Set([
    'usted', 'ustedes', 'quien', 'quienes', 'hola', 'gracias', 'adios', 'si', 'yo', 'el', 'los', 'las', 'del', 'con',
    'es', 'eres', 'soy', 'estoy', 'hay', 'mi', 'cual', 'cuales', 'esto', 'eso', 'ese', 'esa', 'tambien', 'mucho', 'mucha',
    'muy', 'bien', 'pero', 'hasta', 'puedo', 'puede', 'quiero', 'necesito', 'tengo', 'tiene', 'trabajo', 'donde',
    'cuando', 'ahora', 'dinero', 'pago', 'cuenta', 'ayuda', 'ayudar', 'hablar',
    'hoy', 'manana', 'ayer', 'mis', 'al', 'muestra', 'muestrame', 'ensename', 'dile', 'horario', 'enviale', 'mandale', 'pagale', 'escribele', 'transfiere', 'espero',
  ]),
};

/**
 * Letters and marks one of the three writes: Portuguese's tildes over a and o, its ç and circumflexes; Spanish's ñ and
 * opening ¿ ¡. French writes ç and the circumflexes too, so those count only beside a word of the language.
 */
const MARKS: Readonly<Record<'pt' | 'es', RegExp>> = { pt: /[ãõçêôâ]/giu, es: /[ñ¿¡]/giu };

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();

/** The launch language a message is written in, by its words and marks; null when they do not say or tie. */
export function messageLanguage(text: string): ChatLanguage | null {
  const score: Record<ChatLanguage, number> = { en: 0, pt: 0, es: 0 };
  for (const word of fold(text).split(/[^a-z]+/)) {
    if (!word) continue;
    for (const lang of ['en', 'pt', 'es'] as const) if (WORDS[lang].has(word)) score[lang]++;
  }
  if (score.pt > 0 || /[ãõ]/iu.test(text)) score.pt += text.match(MARKS.pt)?.length ?? 0;
  score.es += text.match(MARKS.es)?.length ?? 0;
  const ranked = (['en', 'pt', 'es'] as const).map((lang) => [lang, score[lang]] as const).sort((a, b) => b[1] - a[1]);
  const [first, second] = [ranked[0]!, ranked[1]!];
  return first[1] > 0 && first[1] > second[1] ? first[0] : null;
}

/** How many of the person's latest messages may say the language. */
const LANGUAGE_LOOKBACK = 3;

/**
 * The language of a turn: the latest message's, else that of the latest of the person's last three messages that says
 * one, else `fallback` (the app's). `sure` is false on the fallback: it then settles neither a coin nor a figure.
 */
export function turnLanguage(
  messages: readonly { role: 'user' | 'assistant'; text: string }[],
  fallback: ChatLanguage | null | undefined,
): { language: ChatLanguage; sure: boolean } {
  for (const m of messages.filter((x) => x.role === 'user').slice(-LANGUAGE_LOOKBACK).reverse()) {
    const language = messageLanguage(m.text);
    if (language) return { language, sure: true };
  }
  return { language: fallback ?? 'en', sure: false };
}
