// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * A time zone in plain words for the text the person tools hand a model: the city of an IANA id ("Sao Paulo time"
 * for `America/Sao_Paulo`), `UTC` as it is. A model copies what a tool says, and an agent's report once read "checked
 * through Jan 12, America/Sao_Paulo"; the runners keep the id in their structured value (the card's field) and write
 * the plain form in their text. The agents' and the chat's prompts also tell the model never to print a zone id.
 */

/** `America/Sao_Paulo` is "Sao Paulo time", `America/Argentina/Buenos_Aires` "Buenos Aires time", `UTC` "UTC". */
export function plainZone(zone: string): string {
  const id = zone.trim();
  if (!id || id === 'UTC' || id === 'Etc/UTC' || id === 'GMT' || id === 'Etc/GMT') return 'UTC';
  if (id.startsWith('Etc/')) return id.slice(4);
  if (!id.includes('/')) return id;
  return `${id.slice(id.lastIndexOf('/') + 1).replace(/_/g, ' ')} time`;
}

/** `text` with every occurrence of the zone id replaced by its plain form. */
export function withPlainZone(text: string, zone: string): string {
  return zone && zone.includes('/') ? text.split(zone).join(plainZone(zone)) : text;
}
