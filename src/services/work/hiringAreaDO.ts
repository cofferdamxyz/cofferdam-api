// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../../env.js';
import { matchesArea, type HiringArea, type HiringOwner } from './hiringArea.js';

const KEY = 'selection';

/** One binding per conversation, with no job text, precise location or evidence. */
export class HiringAreaDO extends DurableObject<Env> {
  async issue(record: HiringArea, previous: string | null): Promise<boolean> {
    return this.ctx.storage.transaction(async tx => {
      const current = await tx.get<HiringArea>(KEY);
      if (previous === null ? current !== undefined : !matchesArea(current, record.owner, previous, Date.now())) return false;
      await tx.put(KEY, record);
      await tx.setAlarm(record.expiresAt);
      return true;
    });
  }

  async read(owner: HiringOwner, selection: string): Promise<HiringArea | null> {
    const record = await this.ctx.storage.get<HiringArea>(KEY);
    return matchesArea(record, owner, selection, Date.now()) ? record : null;
  }

  override async alarm(): Promise<void> {
    await this.ctx.storage.transaction(async tx => {
      const record = await tx.get<HiringArea>(KEY);
      if (!record || record.expiresAt <= Date.now()) await tx.delete(KEY);
      else await tx.setAlarm(record.expiresAt);
    });
  }
}
