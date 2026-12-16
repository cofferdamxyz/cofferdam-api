// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0
//
// The voice picker's previews (workspace decision 0137): every offered Gemini voice reads one fixed test line in
// English, Portuguese and Spanish, written as AAC `<voice>-<lang>.m4a` into the folder given, for
// `upload-previews.sh` to put in R2. Runs on the Mac with the founder's gcloud login (a short-lived token, never
// stored) against Vertex in `cofferdam-vertex-ai`; afconvert makes the AAC. The voices and the version must match
// `src/services/inference/vertexSpeech.ts` `GEMINI_VOICES` and `src/routes/voicePreviews.ts` `PREVIEWS_VERSION`.
//
//   node scripts/voice/make-previews.mjs <out-dir>

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = process.argv[2];
if (!OUT) {
  console.error('usage: node scripts/voice/make-previews.mjs <out-dir>');
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });

const VOICES = ['Achird', 'Charon', 'Puck', 'Orus', 'Iapetus', 'Algieba', 'Kore', 'Aoede', 'Leda', 'Zephyr', 'Autonoe', 'Callirrhoe'];
const LINES = {
  en: "Hi! This is how I'll sound when I read your replies to you.",
  pt: 'Oi! É assim que eu vou soar quando ler as suas respostas para você.',
  es: '¡Hola! Así es como sonaré cuando te lea tus respuestas.',
};
const MODEL = 'gemini-3.8-flash-lite-tts';
const URL = `https://aiplatform.googleapis.com/v1/projects/cofferdam-vertex-ai/locations/global/publishers/google/models/${MODEL}:generateContent`;
const UA = 'cofferdam-voice-previews agent-skills/1.0 (skill:gcloud)';
const token = execFileSync('gcloud', ['auth', 'print-access-token'], {
  env: { ...process.env, CLOUDSDK_METRICS_REQUEST_ATTRIBUTION: 'agent-skills/1.0 (skill:gcloud)' },
})
  .toString()
  .trim();

async function one(voice, lang) {
  const r = await fetch(URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': UA },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: LINES[lang] }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } },
    }),
  });
  const part = (await r.json())?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
  if (!r.ok || !part) throw new Error(`${voice} ${lang}: HTTP ${r.status}`);
  const base = join(OUT, `${voice.toLowerCase()}-${lang}`);
  writeFileSync(`${base}.wav`, Buffer.from(part.data, 'base64'));
  execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '64000', `${base}.wav`, `${base}.m4a`]);
  rmSync(`${base}.wav`);
  return `${base}.m4a`;
}

const jobs = VOICES.flatMap((v) => Object.keys(LINES).map((l) => [v, l]));
let failed = 0;
for (let i = 0; i < jobs.length; i += 6) {
  const done = await Promise.allSettled(jobs.slice(i, i + 6).map(([v, l]) => one(v, l)));
  for (const d of done) {
    if (d.status === 'rejected') {
      failed++;
      console.error(d.reason.message);
    }
  }
}
console.log(`${jobs.length - failed} of ${jobs.length} previews in ${OUT}`);
process.exit(failed ? 1 : 0);
