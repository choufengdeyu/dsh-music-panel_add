import assert from 'node:assert/strict'
import test from 'node:test'
import { createOnlineRoutes } from '../../src/host/http/routes/online.js'
import { registerOnlineSources } from '../../src/host/providers/sources/index.js'
import { createJooxSource, isAllowedJooxAudioUrl, JOOX_ID } from '../../src/host/providers/sources/joox.js'
import { fakeReq, fakeRes } from '../helpers.mjs'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36'
const REFERER = 'https://music.gdstudio.xyz/'
const cdn = 'https://hk.stream.music.joox.com/M800TEST.mp3?vkey=abc'
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(29)])

const searchRows = [{
  id: 'Ii1l6fZ4vC6rURvKJV_TfQ==',
  name: '擱淺',
  artist: ['周杰倫'],
  album: '葉惠美',
}]

function scripted(steps) {
  const calls = []
  const fetchFn = async (input, options) => {
    const url = new URL(input)
    const headers = new Headers(options.headers)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    const call = [url.host, url.pathname, Object.fromEntries(url.searchParams), headers.get('user-agent'), headers.get('referer'), headers.get('range')]
    calls.push(call)
    assert.ok(steps.length > 0, `unexpected request: ${JSON.stringify(call)}`)
    const [expected, response] = steps[0]
    assert.deepEqual(call, expected)
    steps.shift()
    return typeof response === 'function' ? response() : Response.json(response)
  }
  return { fetchFn, done: () => assert.deepEqual(steps, [], `requests: ${JSON.stringify(calls)}`) }
}

const gdCall = (params, response) => [
  ['music-api.gdstudio.xyz', '/api.php', params, UA, REFERER, null],
  response,
]
const probe = (raw, response) => [
  [new URL(raw).host, new URL(raw).pathname, Object.fromEntries(new URL(raw).searchParams), null, null, 'bytes=0-31'],
  response,
]
const audio = () => new Response(mp3, {
  status: 206,
  headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes 0-31/10792943' },
})

test('JOOX search returns anonymous song-only identities with GD headers', async () => {
  const script = scripted([
    gdCall({ types: 'search', source: 'joox', name: '晴天', count: '30', pages: '1' }, searchRows),
  ])
  const source = createJooxSource(script)
  const result = await source.searchPage('晴天', {}, 1)
  assert.equal(result.total, 1)
  assert.deepEqual(result.results.map(({ provider, id, title, artist, coverUrl, albumDetail }) =>
    [provider, id, title, artist, coverUrl, albumDetail.ref]), [
    [JOOX_ID, 'Ii1l6fZ4vC6rURvKJV_TfQ==', '擱淺', '周杰倫', '', false],
  ])
  assert.equal(result.hasMore, false)
  script.done()
})

test('JOOX stream accepts opaque string IDs and returns a full (non-preview) CDN URL', async () => {
  const id = 'Ii1l6fZ4vC6rURvKJV_TfQ=='
  const script = scripted([
    gdCall({ types: 'url', source: 'joox', id, br: '320' }, { url: cdn, br: 320, size: 10792943 }),
    probe(cdn, audio),
  ])
  const source = createJooxSource(script)
  assert.deepEqual(await source.stream(id), { url: cdn, mime: 'audio/mpeg', preview: false, clipStartMs: 0 })
  await assert.rejects(source.stream('bad id &source=netease'), { code: 'invalid-response' })
  script.done()
})

test('JOOX lyric reads the public GD lyric endpoint anonymously', async () => {
  const id = 'Ii1l6fZ4vC6rURvKJV_TfQ=='
  const script = scripted([
    gdCall({ types: 'lyric', source: 'joox', id }, { lyric: '[ti:擱淺]\n[ar:周杰倫]' }),
  ])
  const source = createJooxSource(script)
  assert.deepEqual(await source.lyric(id), { lrc: '[ti:擱淺]\n[ar:周杰倫]', translation: '', romaji: '' })
  script.done()
})

test('GD challenge HTML is retried and then surfaced as an invalid response', async () => {
  let attempts = 0
  const fetchFn = async (input, options) => {
    attempts += 1
    assert.equal(options.redirect, 'error')
    assert.equal(options.credentials, 'omit')
    if (attempts === 1) return new Response('<html>Just a moment...</html>', { status: 200 })
    return Response.json(searchRows)
  }
  const source = createJooxSource({ fetchFn })
  const result = await source.searchPage('晴天', {}, 1)
  assert.equal(result.total, 1)
  assert.equal(attempts, 2, 'the first Cloudflare challenge should be retried')

  let rejected = 0
  const rejectAll = createJooxSource({ fetchFn: async () => {
    rejected += 1
    return new Response('<html>Checking your browser</html>', { status: 200 })
  } })
  await assert.rejects(rejectAll.searchPage('晴天', {}, 1), { code: 'invalid-response' })
  assert.equal(rejected, 4, 'a persistent challenge stops after the bounded retry count')
})

test('JOOX audio URL allowlist rejects arbitrary, private, credentialed and wrong-host URLs', () => {
  assert.equal(isAllowedJooxAudioUrl(cdn), true)
  for (const url of [
    'http://hk.stream.music.joox.com/a.mp3',
    'https://hk.stream.music.joox.com.example.org/a.mp3',
    'https://example.org@hk.stream.music.joox.com/a.mp3',
    'https://hk.stream.music.joox.com:8443/a.mp3',
    'https://127.0.0.1/a.mp3',
    'https://169.254.169.254/token',
    'https://hk.stream.music.joox.com\\@localhost/a.mp3',
    'https://music.joox.com/a.mp3',
    'file:///etc/passwd',
    null,
  ]) assert.equal(isAllowedJooxAudioUrl(url), false, url)
})

test('JOOX declares only the read capabilities it implements', () => {
  const source = createJooxSource()
  assert.equal(source.id, JOOX_ID)
  assert.equal(source.requiresAccount, false)
  const enabled = Object.entries(source.capabilities).filter(([, value]) => value === true).map(([key]) => key).sort()
  assert.deepEqual(enabled, ['lyrics', 'playback', 'search'])
})

test('anonymous source routes never read credentials or write a media cache', async (t) => {
  registerOnlineSources()
  const failOnCall = (...args) => assert.fail('unexpected call: ' + JSON.stringify(args))
  const out = createOnlineRoutes({
    settings: { read: async () => ({ onlineQuality: 'high' }) },
    providerStore: { summary: async () => ({ joox: { loggedIn: true, nickname: 'private' } }), cookie: failOnCall, session: failOnCall, clear: failOnCall },
    accountStore: { summary: async () => ({ joox: { user: { nickname: 'private' } } }), get: failOnCall },
    accountReads: { read: failOnCall, readIfStale: failOnCall, signOut: failOnCall },
    mediaCache: { lookup: failOnCall, coverFile: failOnCall, writeAudio: failOnCall, writeCover: failOnCall },
    profileState: failOnCall, vipState: failOnCall, vipInfoState: failOnCall, invalidateProviderCaches: failOnCall,
  })
  const call = async (path, method = 'GET', body) => {
    const url = new URL(path, 'http://127.0.0.1')
    const res = fakeRes()
    await out(fakeReq(path, method, { cookie: 'MUSIC_U=private', authorization: 'Bearer private' }, body ? JSON.stringify(body) : ''), res, {
      url, pathname: url.pathname, method, params: url.searchParams,
    })
    return res
  }
  const json = (res, status) => { assert.equal(res.status, status, res.body); return res.json() }

  const id = 'Ii1l6fZ4vC6rURvKJV_TfQ=='
  t.mock.method(globalThis, 'fetch', async () => Response.json(searchRows))
  const found = json(await call(`/online/search?provider=joox&q=${encodeURIComponent('晴天')}`), 200)
  assert.equal(found.provider, JOOX_ID)
  assert.equal(found.results[0].id, id)

  assert.deepEqual(json(await call(`/online/quality?provider=joox&id=${id}`), 200), { ok: true, quality: '', playable: null })
  assert.deepEqual(json(await call('/online/check-playable', 'POST', { provider: JOOX_ID, ids: [id] }), 200).playable, {})
  assert.deepEqual(json(await call('/online/best-lyric', 'GET'), 400).error.code, 'BAD_REQUEST')
  assert.deepEqual(json(await call(`/online/best-lyric?provider=joox&id=${id}`), 200), { ok: true, match: null, persisted: false })
  assert.deepEqual(json(await call('/online/account', 'GET'), 400).error.code, 'BAD_PROVIDER')
  assert.deepEqual(json(await call(`/online/account?provider=joox`), 200), { ok: true, account: null })
  assert.deepEqual(json(await call('/online/account-sync', 'POST', { provider: JOOX_ID }), 200), { ok: true, account: null })
  assert.equal((await call('/online/login/start', 'POST', { provider: JOOX_ID })).status, 400)
  assert.equal((await call('/online/logout', 'POST', { provider: JOOX_ID })).status, 200)
  assert.deepEqual(json(await call('/online/played', 'POST', { provider: JOOX_ID, id }), 200), { ok: true, stored: false, reason: 'unavailable' })
  assert.equal(json(await call(`/online/cache-info?provider=joox&id=${id}`), 200).cached, false)
  assert.equal((await call(`/online/cover?provider=joox&id=${id}&url=https://image.joox.com/x`)).status, 404)

  const providers = json(await call('/online/providers'), 200).providers.joox
  assert.deepEqual([providers.displayName, providers.status, providers.requiresAccount, providers.user, providers.loginMethods],
    ['JOOX (GD)', 'anonymous', false, null, []])
})
