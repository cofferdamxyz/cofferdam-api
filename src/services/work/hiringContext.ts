// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { REGION } from '@cofferdam/tools/constants';
import { hiringSession, type HiringPlanner, type HiringReader } from './hiringSession.js';

type Host = 'typed' | 'live';
interface Owner {
  host: Host;
  account: string;
  agentId: string | null;
}
interface JobArea {
  region: string;
  zone: string;
}
type Writer = ReturnType<typeof hiringSession>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Only the authenticated selection host supplies the area and zone. A phone
 * reference selects a binding. It is never proof of location or authority. */
export function hiringConversation(owner: Owner, planner: HiringPlanner, now: () => number) {
  const { account, agentId, host } = owner;
  const conversation = crypto.randomUUID();
  let selection: string | undefined;

  function clear() {
    selection = undefined;
  }

  return {
    conversation,
    clear,
    // Called after explicit selection, never from a chat message or tool call.
    // Changing area invalidates pending reads, drafts and in-flight research.
    select(area: JobArea | null, expiresAt: number) {
      clear();
      if (!area || !Number.isFinite(expiresAt) || expiresAt <= now()) return null;
      const { region, zone } = area;
      if (typeof region !== 'string' || !REGION.test(region)) return null;
      if (typeof zone !== 'string' || !/^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(zone) || zone.length > 64) return null;
      let clock: Intl.DateTimeFormat;
      try {
        clock = new Intl.DateTimeFormat('en-US', {
          timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
        });
      } catch {
        return null;
      }

      const id = crypto.randomUUID();
      selection = id;
      const active = () => selection === id && now() < expiresAt;
      const session = hiringSession(host, planner);
      const reader: HiringReader = {
        take: source => active() ? session.reader.take(source) : null,
      };
      return {
        // Only these opaque references and routing labels go back to the phone.
        reference: Object.freeze({ conversation, selection: id, host, agentId }),
        readerFor(request: Owner, ref: string) {
          if (!active() || ref !== id || request.host !== host || request.agentId !== agentId) return undefined;
          return request.account.toLowerCase() === account.toLowerCase() ? reader : undefined;
        },
        async revise(description: string, draft: Parameters<Writer['revise']>[2]) {
          if (!active()) return false;
          const parts = Object.fromEntries(clock.formatToParts(now()).map(p => [p.type, p.value]));
          const local = { region, today: `${parts.year}-${parts.month}-${parts.day}`, now: `${parts.hour}:${parts.minute}` };
          return (await session.revise(description, local, draft)) && active();
        },
        async research(lookup: Parameters<Writer['research']>[0]) {
          return active() && (await session.research(lookup)) && active();
        },
      };
    },
  };
}

type Selection = NonNullable<ReturnType<ReturnType<typeof hiringConversation>['select']>>;
export type HiringLookup = (conversation: string) => Pick<Selection, 'reference' | 'readerFor'> | undefined;

/** Routes call this only after device proof, authority, account and budget checks.
 * No registry in Worker globals. The host must supply the current conversation. */
export function hiringReader(lookup: HiringLookup | undefined, header: string | undefined, owner: Owner): HiringReader | undefined {
  if (!lookup || header?.length !== 76) return undefined;
  const [version, conversation, selection] = header.split('.');
  if (version !== 'v1' || !conversation || !selection || !UUID.test(conversation) || !UUID.test(selection)) return undefined;
  try {
    const current = lookup(conversation);
    if (current?.reference.conversation !== conversation) return undefined;
    return current.readerFor(owner, selection);
  } catch {
    // An unavailable binding leaves the normal chat and voice paths intact.
    return undefined;
  }
}
