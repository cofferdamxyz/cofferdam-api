// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * GET /v1/live — a live voice call with the bot, Gemini Live through `cofferdam-voice` (workspace decision 0137 rules 5
 * to 10; the founder's rulings of 2026-12-16). A WebSocket the plane holds at both ends: the phone on one side, Google
 * on the other, through the voice gateway with the Gemini key and the gateway's run token, which the phone never sees.
 *
 *   GET /v1/live?account=0x…&voice=Achird[&agentId=…][&zone=…][&locale=…]   (Upgrade: websocket)
 *   Authorization: DPoP csa1:…, DPoP: <proof of GET and this URL>
 *
 *  - **Google Search** inside the call when `LIVE_SEARCH` is `"on"` (Gemini's own tool; the plane sees no call).
 *  - **Off** unless `LIVE_VOICE` is `"on"` (404); `503 live_unprovisioned` without the key, the token or the gateway.
 *  - **The gate** is the chat's: a fast session pinned to the account, an active High remembered in the chat's memo,
 *    the account's root; the per-IP ceiling first and `CHAT_SPEAK_RL` on `live:<account>` after. The person's opt-in
 *    to sending their voice to Google is the app's consent screen (rule 5).
 *  - **Allowance:** a call draws on voice's half of the account's monthly allowance, as spoken replies do: refused
 *    with `voice_allowance` on the socket when under 30 seconds' worth is left, and ended when it runs out; at most
 *    `LIVE_LIMITS.maxSeconds`. The call is recorded to the meter when it ends (model row `chat-speak`).
 *  - **Tools:** the chat's own tool step for the account's root (`chatToolStep`: the person's schedule, jobs and
 *    payments, help, and `web_read` when the plan has it), every call through the one gateway; `browse` starts the
 *    bot's browsing run as the chat does (`startChatBrowse`), its result a card in the chat. Drafts are never offered.
 *  - **To the phone:** binary frames are Gemini's voice (24 kHz PCM); text frames are JSON events: `ready`, `transcript`
 *    (`role`, `text`), `turn_complete`, `interrupted`, `tool` (`name`, `done`), `card` (`doc`), `run_started`
 *    (`agentId`), `error` (`error`), `ended` (`reason`). **From the phone:** binary frames are the microphone (16 kHz
 *    PCM); text frames `{type:"text",text}` and `{type:"end"}`.
 *  - **Nothing kept:** no audio, transcript or tool argument reaches a log or a store; the log lines are the outcome and
 *    the call's seconds.
 */

import { Hono, type Context } from 'hono';
import { getAddress } from 'viem';

import type { Env } from '../env.js';
import { rootRefusal, accountRootOf } from '../services/accountSuccession.js';
import { accountCapMicro, primeDevPro } from '../services/agents/plans.js';
import { TIER } from '../services/ceremony.js';
import { agentBrief, chatCards } from '../services/chat/run.js';
import { nowLine } from '../services/chat/tools.js';
import { monthOf, type ChatUsageDelta } from '../services/chatUsageStore.js';
import { googleLiveUrl } from '../services/inference/liveGateway.js';
import { GEMINI_VOICES, isGeminiVoice } from '../services/inference/vertexSpeech.js';
import {
  frameBytes,
  frameText,
  LIVE_LIMITS,
  liveCostMicroUsd,
  liveSetup,
  micMessage,
  serverEvents,
  textMessage,
  toolResponseMessage,
} from '../services/live/session.js';
import { issuedHiringHost, liveHiringHost } from '../services/work/hiringHost.js';
import { readHiringArea } from '../services/work/hiringArea.js';
import { hiringReader } from '../services/work/hiringContext.js';
import { hiringRead, liveHiringQuestion } from '../services/live/hiring.js';
import { envReplayStore } from '../services/popReplayStore.js';
import { checkSession, isRefusal } from '../services/sessionGate.js';
import { defaultToolDeps } from '../tools/gateway.js';
import { envAgentPorts } from './agents.js';
import { chatToolStep, chatWebOn, defaultChatRouteDeps, loadAgentBrief, startChatBrowse } from './chat.js';
import { SPEAK_METER_MODEL, VOICE_SHARE_OF_CAP, voiceSpentMicroUsd } from './speak.js';

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const AGENT_ID = /^[0-9a-f]{20}$/;
/** Under this much allowance left, a call is not started: about 30 seconds of talk. */
const MIN_START_MICRO_USD = liveCostMicroUsd(30 * 2 * LIVE_LIMITS.micRate, 15 * 2 * LIVE_LIMITS.outRate);

/** Never a transcript, an argument or an address: the event and its numbers only. */
const log = (fields: Record<string, unknown>) => console.log(JSON.stringify(fields));

async function overLimit(rl: RateLimit | undefined, key: string): Promise<boolean> {
  if (!rl) return false;
  try {
    return !(await rl.limit({ key })).success;
  } catch {
    return false;
  }
}

type C = Context<{ Bindings: Env }>;

function waitUntil(c: C, p: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(p.catch(() => undefined));
  } catch {
    void p.catch(() => undefined);
  }
}

export function createLiveRoutes(deps = defaultChatRouteDeps) {
  const routes = new Hono<{ Bindings: Env }>();

  routes.get('/', async (c) => {
    if (c.env.LIVE_VOICE !== 'on') return c.json({ ok: false, error: 'not_found' }, 404);
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.json({ ok: false, error: 'upgrade_required' }, 426);
    if (!c.env.GEMINI_LIVE_API_KEY || !c.env.AI_GATEWAY_VOICE_TOKEN || !c.env.AI_GATEWAY_VOICE_ID) {
      return c.json({ ok: false, error: 'live_unprovisioned' }, 503);
    }
    const raw = c.req.query('account');
    if (!raw || !ADDRESS.test(raw)) return c.json({ ok: false, error: 'bad_request', message: 'account must be a 0x address' }, 400);
    const voice = c.req.query('voice') ?? 'Achird';
    if (!isGeminiVoice(voice)) return c.json({ ok: false, error: 'bad_request', message: `voice must be one of ${GEMINI_VOICES.join(', ')}` }, 400);
    const agentId = c.req.query('agentId') ?? null;
    if (agentId !== null && !AGENT_ID.test(agentId)) return c.json({ ok: false, error: 'bad_request', message: 'bad agentId' }, 400);
    const zone = c.req.query('zone')?.slice(0, 64) ?? null;
    const locale = c.req.query('locale')?.slice(0, 16) ?? null;

    const ip = c.req.header('cf-connecting-ip');
    if (ip && (await overLimit(c.env.CHAT_IP_RL, `live-ip:${ip}`))) return c.json({ ok: false, error: 'rate_limited' }, 429);
    const account = getAddress(raw);
    const result = await checkSession(
      { env: c.env, authorization: c.req.header('authorization'), proof: c.req.header('dpop'), method: 'GET', url: c.req.url },
      { account, requiredTier: 'fast', v1MaxAgeMs: deps.attestationMaxAgeMs, now: deps.now(), replay: (deps.replayStore ?? envReplayStore)(c.env) },
    );
    if (isRefusal(result)) return c.json(result.body, result.status);
    const remembered = await deps.authorityMemo.get(result.session);
    const check = remembered ?? (await deps.authorityCheck(c.env, result.session));
    if (check.status === 'check_failed') return c.json({ ok: false, error: 'authority_check_unavailable' }, 503);
    if (check.status !== 'active' || check.tier !== TIER.High) return c.json({ ok: false, error: 'attestation_rejected' }, 401);
    if (!remembered) await deps.authorityMemo.put(result.session, check);
    const moved = await rootRefusal(c.env, account);
    if (moved) return c.json(moved.body, moved.status);
    if (await overLimit(c.env.CHAT_SPEAK_RL, `live:${account.toLowerCase()}`)) return c.json({ ok: false, error: 'rate_limited' }, 429);

    const pair = new WebSocketPair();
    const [client, phone] = [pair[0], pair[1]];
    phone.accept();
    const send = (event: Record<string, unknown>) => {
      try {
        phone.send(JSON.stringify(event));
      } catch {
        // the phone has gone
      }
    };
    const refuse = (error: string) => {
      send({ type: 'error', error });
      phone.close(1000, error);
      log({ event: 'live', outcome: error });
      return new Response(null, { status: 101, webSocket: client });
    };

    // The allowance: voice's half of the month's cap, and the whole cap, as spoken replies count it.
    const store = deps.usageStore?.(c.env) ?? null;
    if (!store) return refuse('meter_unavailable');
    const now = deps.now();
    const month = monthOf(now);
    let budgetMicro = Number.POSITIVE_INFINITY;
    try {
      const cap = await accountCapMicro(c.env, account);
      if (cap != null) {
        const usage = await store.read(account, month);
        const voiceLeft = Math.floor(cap * VOICE_SHARE_OF_CAP) - voiceSpentMicroUsd(usage);
        const capLeft = cap - (usage?.estimatedMicroUsd ?? 0);
        budgetMicro = Math.min(voiceLeft, capLeft);
      }
    } catch {
      return refuse('meter_unavailable');
    }
    if (budgetMicro < MIN_START_MICRO_USD) return refuse('voice_allowance');

    // The bot's brief and tools.
    const root = (await accountRootOf(c.env, account)).toLowerCase();
    const ports = deps.agentPorts?.(c.env) ?? envAgentPorts(c.env);
    let brief: string | null = null;
    if (agentId) {
      const loaded = await loadAgentBrief(c.env, ports, account, agentId);
      if (typeof loaded === 'object') brief = agentBrief(loaded.brief);
    }
    await primeDevPro(c.env).catch(() => undefined);
    const toolDeps = (deps.toolDeps ?? ((env, w) => defaultToolDeps(w)))(c.env, (p) => waitUntil(c, p));
    const tools = chatToolStep(c.env, toolDeps, { root, zone, locale }, () => Date.now()).tools('thinking');
    const browse = chatWebOn(c.env) && ports != null;

    // Google, through the voice gateway.
    const url = await googleLiveUrl(c.env);
    if (!url) return refuse('live_unprovisioned');
    let upstream: WebSocket;
    try {
      const res = await fetch(url.replace(/^wss:/, 'https:'), {
        headers: { Upgrade: 'websocket', 'cf-aig-authorization': `Bearer ${c.env.AI_GATEWAY_VOICE_TOKEN}` },
      });
      if (!res.webSocket) {
        log({ event: 'live', outcome: 'upstream_refused', status: res.status });
        return refuse('live_failed');
      }
      upstream = res.webSocket;
      upstream.accept();
    } catch {
      return refuse('live_failed');
    }
    const search = c.env.LIVE_SEARCH === 'on';
    const hiringOwner = { account, agentId, host: 'live' as const };
    const hiringHeader = c.req.header('x-cofferdam-hiring');
    const eligible = result.tier !== 'legacy' && (agentId === null || brief !== null);
    const area = eligible ? await readHiringArea(c.env, hiringOwner, hiringHeader) : null;
    const hiring = eligible
      ? (area ? deps.hiringFromArea?.(area) : hiringReader(deps.hiring, hiringHeader, hiringOwner))
      : undefined;
    const host = area ? issuedHiringHost(c.env, area, root, toolDeps, () => deps.now()) : null;
    const lang = locale?.slice(0, 2);
    const liveHiring = host ? liveHiringHost(host, lang === 'pt' || lang === 'es' ? lang : 'en') : null;
    const declarations = hiring || liveHiring ? [...tools.list(), hiringRead] : tools.list();
    upstream.send(liveSetup({ voice, brief, tools: declarations, browse, search, nowLine: nowLine(zone, Date.now()) }));

    let inBytes = 0;
    let outBytes = 0;
    let ended = false;
    const startedAt = Date.now();
    const end = (reason: string, detail?: { code?: number; why?: string }) => {
      if (ended) return;
      ended = true;
      liveHiring?.interrupt();
      clearInterval(watch);
      send({ type: 'ended', reason });
      try {
        phone.close(1000, reason);
      } catch {
        // gone
      }
      try {
        upstream.close(1000, reason);
      } catch {
        // gone
      }
      const cost = liveCostMicroUsd(inBytes, outBytes);
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      log({ event: 'live', outcome: reason, seconds, micro_usd: cost, ...(detail ?? {}) });
      if (cost > 0) {
        const delta: ChatUsageDelta = {
          turns: 0,
          tokensIn: Math.round(inBytes / (2 * LIVE_LIMITS.micRate)),
          tokensOut: Math.round(outBytes / (2 * LIVE_LIMITS.outRate)),
          routerCalls: 0,
          estimatedMicroUsd: cost,
          model: SPEAK_METER_MODEL,
          modelMicroUsd: cost,
          at: Date.now(),
        };
        waitUntil(c, Promise.all([store.record(account, month, delta), store.recordGlobal(month, delta)]));
      }
    };
    const watch = setInterval(() => {
      if (Date.now() - startedAt > LIVE_LIMITS.maxSeconds * 1000) end('max_length');
      else if (liveCostMicroUsd(inBytes, outBytes) >= budgetMicro) end('voice_allowance');
    }, 2_000);

    let mic: Promise<void> = Promise.resolve();
    phone.addEventListener('message', (e: MessageEvent) => {
      if (ended) return;
      if (typeof e.data === 'string') {
        let m: { type?: unknown; text?: unknown };
        try {
          m = JSON.parse(e.data) as typeof m;
        } catch {
          return;
        }
        if (m.type === 'end') end('hung_up');
        else if (m.type === 'text' && typeof m.text === 'string' && m.text.trim()) {
          liveHiring?.interrupt();
          liveHiring?.hear(m.text);
          upstream.send(textMessage(m.text.slice(0, 2_000)));
        }
        return;
      }
      // The mic's audio arrives as bytes or, in a Worker, a Blob; one chain keeps the blocks in order.
      const data: unknown = e.data;
      mic = mic
        .then(async () => {
          const pcm = await frameBytes(data);
          if (ended || pcm.length === 0) return;
          inBytes += pcm.length;
          upstream.send(micMessage(pcm));
        })
        .catch(() => end('relay_error'));
    });
    phone.addEventListener('close', () => end('hung_up'));
    phone.addEventListener('error', () => end('phone_error'));
    // Google's code and the start of its reason, never more: a reason can quote the request.
    upstream.addEventListener('close', (e: CloseEvent) => end('google_closed', { code: e.code, why: String(e.reason ?? '').slice(0, 120) }));
    upstream.addEventListener('error', (e: Event) =>
      end('google_error', { why: String((e as ErrorEvent).message ?? '').slice(0, 120) }),
    );

    // Google's frames arrive as text, bytes or, in a Worker, a Blob; a Blob reads asynchronously, so frames are
    // handled through one chain, in the order they came.
    let frames: Promise<void> = Promise.resolve();
    upstream.addEventListener('message', (e: MessageEvent) => {
      const data: unknown = e.data;
      frames = frames
        .then(async () => {
          if (ended) return;
          const raw = await frameText(data);
          onFrame(raw);
        })
        .catch(() => end('relay_error'));
    });
    const onFrame = (raw: string) => {
      for (const ev of serverEvents(raw)) {
        switch (ev.kind) {
          case 'ready':
            send({ type: 'ready' });
            break;
          case 'audio':
            outBytes += ev.pcm.length;
            try {
              phone.send(ev.pcm);
            } catch {
              end('phone_error');
            }
            break;
          case 'transcript':
            if (ev.role === 'user') liveHiring?.hear(ev.text);
            send({ type: 'transcript', role: ev.role, text: ev.text });
            break;
          case 'turn_complete':
            liveHiring?.complete();
            send({ type: 'turn_complete' });
            break;
          case 'interrupted':
            liveHiring?.interrupt();
            send({ type: 'interrupted' });
            break;
          case 'go_away':
            end('google_go_away');
            break;
          case 'tool_calls':
            void (async () => {
              const responses = await Promise.all(
                ev.calls.map(async (call) => {
                  send({ type: 'tool', name: call.name, done: false });
                  let output: string;
                  if ((hiring || liveHiring) && call.name === hiringRead.name) {
                    if (liveHiring && !Object.keys(call.args).length) {
                      const turn = await liveHiring.read();
                      if (turn && !ended) for (const doc of chatCards([turn.card])) send({ type: 'card', doc });
                      output = turn?.question ?? 'No pending question.';
                    } else output = liveHiringQuestion(hiring, call.args);
                  } else if (call.name === 'browse') {
                    const task = typeof call.args.task === 'string' ? call.args.task : '';
                    const out = await startChatBrowse(c.env, ports, root, agentId, task, log);
                    if (out.ok) send({ type: 'run_started', agentId: out.agentId });
                    output = out.ok ? 'Started. The result will appear in the chat as a card.' : `Could not start (${out.reason}).`;
                  } else {
                    const r = await tools.call(call.name, call.args);
                    for (const doc of chatCards(r.structuredContent ? [r.structuredContent] : [])) send({ type: 'card', doc });
                    output = r.content.map((x) => x.text).join('\n') || (r.status === 'ok' ? 'Done.' : `Not done (${r.error ?? r.status}).`);
                  }
                  send({ type: 'tool', name: call.name, done: true });
                  return { id: call.id, name: call.name, output };
                }),
              );
              if (!ended) upstream.send(toolResponseMessage(responses));
            })().catch(() => end('tool_error'));
            break;
        }
      }
    };

    log({ event: 'live', outcome: 'started', bot: agentId != null, tools: tools.list().length, browse, search });
    return new Response(null, { status: 101, webSocket: client });
  });

  return routes;
}

export const liveRoutes = createLiveRoutes();
