// Copyright (c) 2026 Cofferdam Inc.
// SPDX-License-Identifier: Apache-2.0

/** The certificate, the signed request, the revocation list, the settings and the enrolment routes. */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Hono } from 'hono';
import vector from '../fixtures/integrity/phoneVector.json';
import { createIntegrityRoutes } from '../../src/routes/integrity.js';
import { attest } from '../../src/services/integrity/attest.js';
import { ATTEST_PREFIX, digestText, integrityStatus, REQUEST_PREFIX, verifySignedRequest } from '../../src/services/integrity/assertion.js';
import { fromBase64Url, toBase64Url, utf8 } from '../../src/services/integrity/bytes.js';
import { acceptedOf, integrityConfigOf, type IntegrityEnv } from '../../src/services/integrity/config.js';
import { IntegrityError } from '../../src/services/integrity/errors.js';
import { revocationList } from '../../src/services/integrity/revocation.js';
import { anchorOf, CERTIFICATE_TTL_S, CHALLENGE_TTL_S, issueChallenge, openCertificate, openChallenge, sealCertificate } from '../../src/services/integrity/token.js';
import { androidChain, androidSignature, APP_ID, appleAssertion, appleAttestation, cat, p256, PACKAGE, pointOf, sha, SIGNER, type Pair } from './builder.js';

const SECRET = 's'.repeat(40);
const ANDROID_APP = `${PACKAGE}:${SIGNER}`;
const NOW = Date.UTC(2026, 5, 1);
const URL_ = 'https://api.cofferdam.xyz/v1/pepper/evaluate';
const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

/** What the pinned roots refuse to vouch for in a test: the two verifiers run under a test root. */
const roots = vi.hoisted(() => ({ apple: null as unknown, android: [] as unknown[] }));
vi.mock('../../src/services/integrity/roots.js', () => ({
  get APPLE_APP_ATTEST_ROOT() {
    return roots.apple;
  },
  get ANDROID_ATTESTATION_ROOTS() {
    return roots.android;
  },
}));

/** The replay store as the plane's own forgets: a claim holds until its expiry. */
function memoryReplay() {
  const seen = new Map<string, number>();
  return {
    seen,
    claim: (jkt: string, key: string, expiresAt: number, now: number) => {
      const id = `${jkt}|${key}`;
      if ((seen.get(id) ?? -1) > now) return Promise.resolve(false);
      seen.set(id, expiresAt);
      return Promise.resolve(true);
    },
  };
}

describe('the challenge', () => {
  it('opens for ten minutes, for its own secret, unchanged', async () => {
    const { challenge, expiresAt } = await issueChallenge(SECRET, NOW);
    expect(expiresAt).toBe(NOW / 1000 + CHALLENGE_TTL_S);
    expect(await codeOf(openChallenge(SECRET, challenge, NOW + (CHALLENGE_TTL_S - 1) * 1000))).toBe('ok');
    expect(await codeOf(openChallenge(SECRET, challenge, NOW + CHALLENGE_TTL_S * 1000))).toBe('challenge_expired');
    expect(await codeOf(openChallenge('t'.repeat(40), challenge, NOW))).toBe('challenge');
    for (const at of [0, 15, 16, 21, 22, 53]) {
      const raw = fromBase64Url(challenge, 54)!;
      raw[at]! ^= 1;
      expect(await codeOf(openChallenge(SECRET, toBase64Url(raw), NOW))).toBe('challenge');
    }
    for (const bad of [undefined, 1, '', 'AAAA', `${challenge}A`, `${challenge}=`]) expect(await codeOf(openChallenge(SECRET, bad, NOW))).toBe('challenge');
    expect((await issueChallenge(SECRET, NOW)).challenge).not.toBe(challenge);
  });
});

describe('the certificate', () => {
  const point = pointOf(p256());
  it('opens for its secret and its days, and no other sealed value opens as one', async () => {
    const { certificate, expiresAt } = await sealCertificate(SECRET, { platform: 'ios', point, app: APP_ID, level: 'production' }, NOW);
    expect(expiresAt).toBe(NOW / 1000 + CERTIFICATE_TTL_S);
    expect(await openCertificate(SECRET, certificate, NOW)).toEqual({ platform: 'ios', point, app: APP_ID, level: 'production', expiresAt });
    expect(await codeOf(openCertificate('t'.repeat(40), certificate, NOW))).toBe('certificate');
    expect(await codeOf(openCertificate(SECRET, certificate, expiresAt * 1000))).toBe('certificate_expired');
    const [v, body, tag] = certificate.split('.') as [string, string, string];
    const other = toBase64Url(utf8(JSON.stringify({ p: 'ios', k: toBase64Url(pointOf(p256())), a: APP_ID, l: 'production', x: expiresAt })));
    for (const bad of [`${v}.${other}.${tag}`, `cdi2.${body}.${tag}`, `${v}.${body}`, `${certificate}.x`, (await issueChallenge(SECRET, NOW)).challenge, 'a.b.c', null]) {
      expect(await codeOf(openCertificate(SECRET, bad, NOW))).toBe('certificate');
    }
  });
  it('needs a real secret', async () => {
    await expect(issueChallenge('short', NOW)).rejects.toThrow('too short');
  });
  it('names an installation by a keyed hash, not its key', async () => {
    const a = await anchorOf(SECRET, point);
    expect(a).toHaveLength(24);
    expect(a).toBe(await anchorOf(SECRET, point));
    expect(a).not.toBe(await anchorOf('t'.repeat(40), point));
    expect(a).not.toBe(await anchorOf(SECRET, pointOf(p256())));
  });
});

describe('a signed request', () => {
  const body = utf8('{"blindedQuery":{}}');
  const deps = (o: Partial<Omit<Parameters<typeof verifySignedRequest>[1], 'replay'>> = {}) => ({
    secret: SECRET,
    apps: [APP_ID, ANDROID_APP],
    levels: ['production', 'tee', 'strongbox'],
    replay: memoryReplay(),
    now: NOW,
    ...o,
  });
  type Claims = Record<string, unknown>;
  const claims = async (o: Claims = {}): Promise<Claims> => ({
    htm: 'POST',
    htu: URL_,
    bh: await digestText(body),
    ath: await digestText(utf8('csa1:token')),
    iat: NOW / 1000,
    jti: 'j'.repeat(22),
    ...o,
  });
  const header = async (
    platform: 'ios' | 'android',
    o: { claims?: Claims; key?: Pair; signer?: Pair; level?: string; app?: string; prefix?: string; data?: Uint8Array<ArrayBuffer> } = {},
  ) => {
    const key = o.key ?? p256();
    const data = o.data ?? utf8(JSON.stringify(await claims(o.claims)));
    const app = o.app ?? (platform === 'ios' ? APP_ID : ANDROID_APP);
    const { certificate } = await sealCertificate(SECRET, { platform, point: pointOf(key), app, level: o.level ?? (platform === 'ios' ? 'production' : 'tee') }, NOW);
    const signed = cat(utf8(o.prefix ?? REQUEST_PREFIX), data);
    const signature = platform === 'ios' ? appleAssertion(o.signer ?? key, sha(signed), { appId: app }) : androidSignature(o.signer ?? key, signed);
    return `${certificate}~${toBase64Url(data)}~${toBase64Url(signature)}`;
  };
  const req = (h: string | undefined, o: Partial<Parameters<typeof verifySignedRequest>[0]> = {}) => ({
    header: h,
    method: 'POST',
    url: URL_,
    body,
    sessionToken: 'csa1:token',
    ...o,
  });

  for (const platform of ['ios', 'android'] as const) {
    it(`passes once, ${platform}`, async () => {
      const d = deps();
      const h = await header(platform);
      expect(await verifySignedRequest(req(h), d)).toMatchObject({ platform });
      expect(await codeOf(verifySignedRequest(req(h), d))).toBe('replayed');
    });

    it(`is never taken twice while its time holds, ${platform}`, async () => {
      // Dated a minute ahead: it verifies for two minutes, the last one counted in whole seconds.
      const h = await header(platform, { claims: { iat: NOW / 1000 + 60 } });
      const replay = memoryReplay();
      const at = (ms: number) => codeOf(verifySignedRequest(req(h), { ...deps({ now: NOW + ms }), replay }));
      expect(await at(0)).toBe('ok');
      for (const ms of [1, 60_000, 120_000, 120_999]) expect(await at(ms)).toBe('replayed');
      expect(await at(121_000)).toBe('request_time');
    });

    it(`is for one request, session and moment, ${platform}`, async () => {
      const h = await header(platform);
      const at = (r: Partial<Parameters<typeof verifySignedRequest>[0]>, d: Parameters<typeof deps>[0] = {}) => codeOf(verifySignedRequest(req(h, r), deps(d)));
      expect(await at({})).toBe('ok');
      expect(await at({ method: 'PUT' })).toBe('request');
      expect(await at({ url: `${URL_}?x=1` })).toBe('request');
      expect(await at({ url: 'https://api.cofferdam.xyz/v1/handles/claim' })).toBe('request');
      expect(await at({ url: URL_.replace('api.', 'evil.') })).toBe('request');
      expect(await at({ body: utf8('{}') })).toBe('request');
      expect(await at({ sessionToken: 'csa1:other' })).toBe('request');
      expect(await at({ sessionToken: null })).toBe('request');
      expect(await at({}, { now: NOW + 61_000 })).toBe('request_time');
      expect(await at({}, { now: NOW - 61_000 })).toBe('request_time');
      expect(await at({}, { apps: ['other'] })).toBe('certificate');
      expect(await at({}, { levels: ['development'] })).toBe('certificate');
      expect(await at({}, { secret: 't'.repeat(40) })).toBe('certificate');
      expect(await at({}, { now: NOW + (CERTIFICATE_TTL_S + 1) * 1000 })).toBe('certificate_expired');
    });

    it(`needs the certificate's own key and the request's prefix, ${platform}`, async () => {
      expect(await codeOf(verifySignedRequest(req(await header(platform, { signer: p256() })), deps()))).toBe('signature');
      expect(await codeOf(verifySignedRequest(req(await header(platform, { prefix: ATTEST_PREFIX })), deps()))).toBe('signature');
      expect(await codeOf(verifySignedRequest(req(await header(platform, { prefix: '' })), deps()))).toBe('signature');
    });
  }

  it('takes the lane with no session only when it says so', async () => {
    const h = await header('android', { claims: { ath: await digestText(utf8('')) } });
    expect(await codeOf(verifySignedRequest(req(h, { sessionToken: null }), deps()))).toBe('ok');
    expect(await codeOf(verifySignedRequest(req(h), deps()))).toBe('request');
  });

  it('refuses malformed claims, and never spends a replay slot on a refused one', async () => {
    const d = deps();
    for (const bad of [{ jti: 'short' }, { jti: 1 }, { jti: 'j'.repeat(65) }, { iat: 1.5 }, { iat: '1' }, { htm: 1 }, { htu: null }, { bh: undefined }, { ath: 2 }]) {
      expect(await codeOf(verifySignedRequest(req(await header('android', { claims: bad })), d))).toBe('request');
    }
    for (const text of ['null', '[]', '"x"', '{', '']) {
      expect(await codeOf(verifySignedRequest(req(await header('android', { data: utf8(text) })), d))).toMatch(/^(request|integrity_malformed)$/);
    }
    expect(d.replay.seen.size).toBe(0);
  });

  it('refuses a missing or malformed header', async () => {
    expect(await codeOf(verifySignedRequest(req(undefined), deps()))).toBe('integrity_required');
    const h = await header('android');
    const [c, data, sig] = h.split('~') as [string, string, string];
    for (const bad of ['x', `${c}~${data}`, `${h}~x`, `${c}~${data}=~${sig}`, `${c}~~${sig}`, `${c}~${data}~`, 'a'.repeat(5000)]) {
      expect(await codeOf(verifySignedRequest(req(bad), deps()))).toBe('integrity_malformed');
    }
  });

  it('an Android certificate never opens an iOS signature, nor the other way', async () => {
    const key = p256();
    const data = utf8(JSON.stringify(await claims()));
    const signed = cat(utf8(REQUEST_PREFIX), data);
    const mixed = async (platform: 'ios' | 'android', sig: Uint8Array) => {
      const { certificate } = await sealCertificate(SECRET, { platform, point: pointOf(key), app: platform === 'ios' ? APP_ID : ANDROID_APP, level: platform === 'ios' ? 'production' : 'tee' }, NOW);
      return codeOf(verifySignedRequest(req(`${certificate}~${toBase64Url(data)}~${toBase64Url(sig)}`), deps()));
    };
    expect(await mixed('ios', androidSignature(key, signed))).not.toBe('ok');
    expect(await mixed('android', appleAssertion(key, sha(signed)))).not.toBe('ok');
  });
});

describe('the revocation list', () => {
  const answer = (entries: unknown) => new Response(JSON.stringify({ entries }));
  const H = 3600_000;

  it('is read once for six hours, every status counting, whatever its case or zeros', async () => {
    const fetcher = vi.fn(() => Promise.resolve(answer({ '00ABCD': { status: 'REVOKED' }, '12': { status: 'SUSPENDED' } })));
    const list = revocationList(fetcher as never);
    const revoked = await list.isRevoked(NOW);
    expect([revoked('abcd'), revoked('12'), revoked('13')]).toEqual([true, true, false]);
    await list.isRevoked(NOW + 5 * H);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await list.isRevoked(NOW + 7 * H);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('asks as Workers allows, and refuses a redirect', async () => {
    const fetcher = vi.fn((_url: string, _init: RequestInit) => Promise.resolve(answer({ ab: {} })));
    await revocationList(fetcher as never).isRevoked(NOW);
    const [url, init] = fetcher.mock.calls[0]!;
    expect([url, init.redirect, init.signal instanceof AbortSignal]).toEqual(['https://android.googleapis.com/attestation/status', 'manual', true]);
    const moved = new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
    expect(await codeOf(revocationList((() => Promise.resolve(moved)) as never).isRevoked(NOW))).toBe('revocation_unavailable');
  });

  it("never waits on another request's read", async () => {
    let calls = 0;
    // The first request's read never ends, as when its caller is cancelled.
    const fetcher = () => (++calls === 1 ? new Promise<Response>(() => undefined) : Promise.resolve(answer({ ab: {} })));
    const list = revocationList(fetcher as never);
    void list.isRevoked(NOW);
    expect((await list.isRevoked(NOW))('ab')).toBe(true);
  });

  it('asks Google once a minute while an older list serves', async () => {
    const fetcher = vi.fn<() => Promise<Response>>().mockResolvedValueOnce(answer({ ab: {} })).mockRejectedValue(new Error('down'));
    const list = revocationList(fetcher as never);
    await list.isRevoked(NOW);
    for (const ms of [0, 10_000, 59_000]) await list.isRevoked(NOW + 7 * H + ms);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await list.isRevoked(NOW + 7 * H + 61_000);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('outlives a day of Google not answering, then refuses; and refuses with no list at all', async () => {
    const fetcher = vi.fn<() => Promise<Response>>().mockResolvedValueOnce(answer({ ab: {} })).mockRejectedValue(new Error('down'));
    const list = revocationList(fetcher as never);
    await list.isRevoked(NOW);
    expect((await list.isRevoked(NOW + 47 * H))('ab')).toBe(true);
    expect(await codeOf(list.isRevoked(NOW + 49 * H))).toBe('revocation_unavailable');
    for (const bad of [new Response('', { status: 500 }), new Response('{'), answer({}), answer(undefined)]) {
      expect(await codeOf(revocationList((() => Promise.resolve(bad)) as never).isRevoked(NOW))).toBe('revocation_unavailable');
    }
  });
});

const ENV: IntegrityEnv = {
  ENVIRONMENT: 'production',
  INTEGRITY_ENABLED: 'true',
  INTEGRITY_KEY: SECRET,
  INTEGRITY_IOS_APP_IDS: APP_ID,
  INTEGRITY_ANDROID_PACKAGE: PACKAGE,
  INTEGRITY_ANDROID_SIGNERS: SIGNER,
};

describe('the settings', () => {
  it('are off unless every part is there', () => {
    expect(integrityConfigOf(ENV)).not.toBeNull();
    for (const off of [{ INTEGRITY_ENABLED: 'TRUE' }, { INTEGRITY_ENABLED: undefined }, { INTEGRITY_KEY: 'short' }, { INTEGRITY_KEY: undefined }]) {
      expect(integrityConfigOf({ ...ENV, ...off })).toBeNull();
    }
    expect(integrityConfigOf({ ...ENV, INTEGRITY_IOS_APP_IDS: '', INTEGRITY_ANDROID_SIGNERS: '' })).toBeNull();
  });
  it("take Apple's development keys on development and staging alone", () => {
    const of = (ENVIRONMENT: string | undefined) => integrityConfigOf({ ...ENV, ENVIRONMENT })!.iosEnvironments;
    expect(of('staging')).toContain('development');
    expect(of('development')).toContain('development');
    for (const e of ['production', undefined, 'Staging', 'preview']) expect(of(e)).toEqual(['production']);
  });
  it("never take React Native's public debug certificate in production", () => {
    const debug = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';
    const of = (ENVIRONMENT: string | undefined, signers = debug) => integrityConfigOf({ ...ENV, ENVIRONMENT, INTEGRITY_ANDROID_SIGNERS: signers })!;
    for (const e of ['development', 'staging']) expect(of(e).androidSigners).toEqual([debug]);
    for (const e of ['production', undefined, 'preview']) {
      expect(of(e).androidPackage).toBeNull();
      expect(of(e, `${debug},${SIGNER}`).androidSigners).toEqual([SIGNER]);
    }
  });
  it('drop a malformed app, and take Android only with a signer', () => {
    const c = integrityConfigOf({ ...ENV, INTEGRITY_IOS_APP_IDS: `bad, ${APP_ID} ,x.y`, INTEGRITY_ANDROID_SIGNERS: 'AB' })!;
    expect(c.iosAppIds).toEqual([APP_ID]);
    expect(c.androidPackage).toBeNull();
    expect(acceptedOf(integrityConfigOf(ENV)!).apps).toEqual([APP_ID, ANDROID_APP]);
    expect(acceptedOf(c)).toEqual({ apps: [APP_ID], levels: ['production', 'tee', 'strongbox'] });
  });
});

describe('enrolment', () => {
  let log: MockInstance;
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => log.mockRestore());
  const now = Date.UTC(2026, 5, 1);
  const none = { isRevoked: () => Promise.resolve(() => false) };
  const app = (revocation: { isRevoked(now: number): Promise<(s: string) => boolean> } = none) =>
    new Hono().route('/v1/integrity', createIntegrityRoutes({ now: () => now, revocation }));
  const post = (path: string, body: unknown, env: object = ENV, a = app()) =>
    a.request(`/v1/integrity${path}`, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }, env as never);
  const challengeOf = async () => ((await (await post('/challenge', {})).json()) as { challenge: string }).challenge;
  const hashOf = (challenge: string) => sha(utf8(ATTEST_PREFIX), fromBase64Url(challenge, 54)!);

  const iosBody = async (o: { challenge?: string } = {}) => {
    const challenge = await challengeOf();
    const a = appleAttestation({ clientDataHash: hashOf(o.challenge ?? challenge) });
    roots.apple = a.root;
    return { key: a.key, body: { platform: 'ios', challenge, keyId: toBase64Url(a.keyId), attestation: toBase64Url(a.object) } };
  };
  const androidBody = async () => {
    const challenge = await challengeOf();
    const c = androidChain({ challenge: hashOf(challenge) });
    roots.android = c.roots;
    return { key: c.leaf, body: { platform: 'android', challenge, chain: c.ders.map(toBase64Url) } };
  };

  it('is a 404 while off', async () => {
    for (const path of ['/challenge', '/attest']) expect((await post(path, {}, { ...ENV, INTEGRITY_ENABLED: 'false' })).status).toBe(404);
  });

  for (const [platform, make] of [
    ['ios', iosBody],
    ['android', androidBody],
  ] as const) {
    it(`certifies the attested key, which then signs a request, ${platform}`, async () => {
      const { key, body } = await make();
      const res = await post('/attest', body);
      expect(res.status).toBe(200);
      const answer = (await res.json()) as { ok: boolean; certificate: string };
      expect(Object.keys(answer).sort()).toEqual(['certificate', 'expiresAt', 'ok']);
      const opened = await openCertificate(SECRET, answer.certificate, now);
      expect(opened.point).toEqual(pointOf(key));
      expect(acceptedOf(integrityConfigOf(ENV)!).apps).toContain(opened.app);
      // A signer taken off the list stops its certificates at once.
      if (platform === 'android') expect(acceptedOf(integrityConfigOf({ ...ENV, INTEGRITY_ANDROID_SIGNERS: 'cd'.repeat(32) })!).apps).not.toContain(opened.app);
      // The log names the platform and the outcome, and nothing of the phone.
      expect(log.mock.calls.map(([l]) => JSON.parse(l as string) as unknown)).toEqual([{ kind: 'integrity', op: 'attest', platform, outcome: 'certified' }]);
    });
  }

  it('refuses an attestation made for another challenge, without saying why to the caller', async () => {
    const { body } = await iosBody({ challenge: toBase64Url(new Uint8Array(54).fill(1)) });
    const res = await post('/attest', body);
    expect([res.status, await res.json()]).toEqual([401, { ok: false, error: 'integrity_rejected' }]);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toEqual({ kind: 'integrity', op: 'attest', outcome: 'nonce' });
  });

  it('refuses a challenge the plane never issued, unknown keys, and an unknown platform', async () => {
    const { body } = await androidBody();
    const at = async (b: unknown) => {
      const r = await post('/attest', b);
      return r.status;
    };
    expect(await at(body)).toBe(200);
    expect(await at({ ...body, challenge: toBase64Url(new Uint8Array(54)) })).toBe(401);
    expect(await at({ ...body, account: '0x1' })).toBe(401);
    expect(await at({ ...body, platform: 'web' })).toBe(401);
    expect(await at({ ...body, chain: ['!'] })).toBe(401);
    expect(await at([])).toBe(401);
    expect(await at('not json')).toBe(400);
    expect(await at('x'.repeat(33 * 1024))).toBe(413);
  });

  it('refuses a key it does not know on iOS too, and an attestation that is not bytes', async () => {
    const { body } = await iosBody();
    expect((await post('/attest', { ...body, account: '0x1' })).status).toBe(401);
    expect((await post('/attest', { ...body, keyId: 'AQ' })).status).toBe(401);
    expect((await post('/attest', { ...body, attestation: 7 })).status).toBe(401);
    expect((await post('/attest', body)).status).toBe(200);
  });

  it('answers 503 when Google gives no revocation list, and refuses Android where it is not set', async () => {
    const { body } = await androidBody();
    const down = { isRevoked: () => Promise.reject(new IntegrityError('revocation_unavailable')) };
    const res = await post('/attest', body, ENV, app(down));
    expect([res.status, await res.json()]).toEqual([503, { ok: false, error: 'revocation_unavailable' }]);
    expect((await post('/attest', body, { ...ENV, INTEGRITY_ANDROID_SIGNERS: '' })).status).toBe(401);
  });

  it('refuses a revoked phone', async () => {
    const { body } = await androidBody();
    const res = await post('/attest', body, ENV, app({ isRevoked: () => Promise.resolve((s) => s === '1234') }));
    expect(res.status).toBe(401);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ outcome: 'revoked' });
  });

  it('is limited before any work, over all and per caller', async () => {
    const rl = (success: boolean) => ({ limit: () => Promise.resolve({ success }) });
    expect((await post('/challenge', {}, { ...ENV, INTEGRITY_GLOBAL_RL: rl(false) })).status).toBe(429);
    expect((await post('/attest', {}, { ...ENV, INTEGRITY_GLOBAL_RL: rl(true), INTEGRITY_IP_RL: rl(false) })).status).toBe(429);
  });

  it('a staging plane takes a development key, production none', async () => {
    const challenge = await challengeOf();
    const a = appleAttestation({ clientDataHash: hashOf(challenge), aaguid: 'appattestdevelop' });
    roots.apple = a.root;
    const body = { platform: 'ios', challenge, keyId: toBase64Url(a.keyId), attestation: toBase64Url(a.object) };
    const config = (ENVIRONMENT: string) => integrityConfigOf({ ...ENV, ENVIRONMENT })!;
    expect(await codeOf(attest(body, config('staging'), none, now))).toBe('ok');
    expect(await codeOf(attest(body, config('production'), none, now))).toBe('environment');
  });
});

describe('the answer to a refusal', () => {
  it('names no reason but the two a phone can act on', () => {
    expect(integrityStatus(new IntegrityError('integrity_required'))).toEqual({ status: 401, error: 'integrity_required' });
    expect(integrityStatus(new IntegrityError('boot_state'))).toEqual({ status: 401, error: 'integrity_rejected' });
    expect(integrityStatus(new IntegrityError('revocation_unavailable'))).toEqual({ status: 503, error: 'revocation_unavailable' });
    expect(integrityStatus(new Error('secret inside'))).toEqual({ status: 503, error: 'integrity_failed' });
  });
});

describe("the phone's vector", () => {
  it('passes the verifier as the phone made it, and not with its body changed', async () => {
    const run = (body: string) =>
      verifySignedRequest(
        { header: vector.header, method: vector.request.method, url: vector.request.url, body: utf8(body), sessionToken: vector.request.sessionToken },
        { secret: vector.secret, apps: [ANDROID_APP], levels: ['tee'], replay: memoryReplay(), now: vector.now },
      );
    expect(await run(vector.request.body)).toMatchObject({ platform: 'android' });
    expect(await codeOf(run('{}'))).toBe('request');
  });
});
