import assert from 'node:assert/strict'
import test from 'node:test'
import { createOnlineRoutes } from '../../src/host/http/routes/online.js'
import { omni, registerOnlineSources } from '../../src/host/providers/sources/index.js'
import { createOnlineFreeSource, hotSearchWords, isAllowedOnlineFreeAudioUrl } from '../../src/host/providers/sources/online-free.js'
import { fakeReq, fakeRes } from '../helpers.mjs'

const id = '33894312'
const anonymous = 'onlineFree'
const gd = 'music-api.gdstudio.xyz'
const directCdn = 'https://m7.music.126.net/example.mp3'
const guestCdn = 'https://m10.music.126.net/guest.mp3'
const jooxCdn = 'https://hk.stream.music.joox.com/example'
const track = {
  id: 33894312,
  name: 'Ｆirst  Light',
  artists: [{ id: 31, name: 'Alice' }, { id: 32, name: 'Bob' }],
  album: { id: 6, name: 'Dawn' },
  duration: 193123,
}
const lyrics = {
  code: 200,
  lrc: { lyric: '[00:01.00]First Light' },
  tlyric: { lyric: '[00:01.00]晨光' },
  romalrc: { lyric: '[00:01.00]Chen guang' },
}
const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(29)])
const audio = () => new Response(mp3, {
  status: 206,
  headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 0-31/100000' },
})
const failOnCall = (...args) => assert.fail('unexpected call: ' + JSON.stringify(args))

function scripted(steps) {
  const calls = []
  const fetchFn = async (input, options) => {
    const url = new URL(input)
    const headers = new Headers(options.headers)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    for (const key of ['Cookie', 'Authorization']) assert.equal(headers.get(key), null)
    const jooxSearch = url.host === gd && url.searchParams.get('source') === 'joox' && url.searchParams.get('count') === '30'
    assert.equal(headers.get('Referer'), jooxSearch ? 'https://music.gdstudio.xyz/' : null)
    const call = [url.host, url.pathname, Object.fromEntries(url.searchParams), headers.get('range')]
    calls.push(call)
    assert.ok(steps.length > 0, `unexpected request: ${JSON.stringify(call)}`)
    const [expected, response] = steps[0]
    assert.deepEqual(call, expected)
    steps.shift()
    return typeof response === 'function' ? response() : Response.json(response)
  }
  return { fetchFn, done: () => assert.deepEqual(steps, [], `requests: ${JSON.stringify(calls)}`) }
}

const netease = (path, params, response) => [['music.163.com', path, params, null], response]
const gdCall = (params, response) => [[gd, '/api.php', params, null], response]
const gdUrl = (source, trackId, br, response) => gdCall({ types: 'url', source, id: trackId, br }, response)
const gdSearch = (source, response) => gdCall({ types: 'search', source, name: `${track.name} Alice Bob`, count: '5', pages: '1' }, response)
const detail = () => netease('/api/song/detail/', { ids: `[${id}]` }, { code: 200, songs: [track] })
const probe = (raw, response = audio) => [[new URL(raw).host, new URL(raw).pathname, {}, 'bytes=0-31'], response]

// Assert steps consumed because resolver intentionally catches failures per upstream.
test('pyncmd resolves the same public ID before any alternate lookup', async () => {
  let cancelled = false
  const script = scripted([
    gdUrl('netease', id, '320', { br: 320, url: directCdn, size: 3040000 }),
    probe(directCdn, () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(mp3) },
      cancel() { cancelled = true },
    }), { status: 200, headers: { 'content-type': 'audio/mpeg' } })),
  ])
  const source = createOnlineFreeSource(script)
  assert.deepEqual(await source.stream(id, { cookie: 'MUSIC_U=secret' }, 'lossless'), { url: directCdn, mime: 'audio/mpeg' })
  assert.equal(cancelled, true, 'a CDN ignoring Range is still cancelled after the prefix')
  script.done()
})

test('dead pyncmd/JOOX CDN and unsupported TIDAL fall through to exact GD NetEase on cold restart', async () => {
  const script = scripted([
    gdUrl('netease', id, '320', { br: 320, url: directCdn }),
    probe(directCdn, () => new Response('not found', { status: 404 })),
    detail(),
    gdSearch('joox', [
      { id: 'live', name: 'First Light (Live)', artist: ['Alice', 'Bob'] },
      { id: 'substring', name: 'First Light', artist: ['Alice Cooper', 'Bob'] },
      { id: 'partial', name: 'First Light', artist: ['Alice'] },
      { id: 'missing', name: 'First Light', artist: [] },
      { id: 'extra', name: 'First Light', artist: ['Alice', 'Bob', 'Charlie'] },
      { id: 'wrongsource', name: 'First Light', artist: ['Alice', 'Bob'], source: 'tidal' },
      { id: 'jooxTrack', url_id: 'abc+/01==', name: 'first light', artist: ['  BOB ', 'Ａｌｉｃｅ'] },
    ]),
    gdUrl('joox', 'abc+/01==', '999', { br: 999, url: jooxCdn }),
    probe(jooxCdn, () => new Response('<!doctype html>', { headers: { 'content-type': 'audio/mpeg' } })),
    gdSearch('tidal', () => Response.json({ detail: 'Value of `source` is not supported.' }, { status: 400 })),
    gdSearch('netease', [{ id: 304, name: 'First Light', artist: ['Alice', 'Bob'] }]),
    gdUrl('netease', '304', '999', { br: 320, url: directCdn }),
    probe(directCdn),
  ])
  assert.deepEqual(await createOnlineFreeSource(script).stream(id), { url: directCdn, mime: 'audio/mpeg' })
  script.done()
})

test('strict HTTPS audio origins and redirect rejection are applied before falling through to anonymous direct playback', async () => {
  for (const url of [
    'http://m7.music.126.net/example', 'file:///etc/passwd', 'https://127.0.0.1/private.mp3',
    'https://[::1]/private.mp3', 'https://169.254.169.254/token', 'https://music.126.net/example',
    'https://p1.music.126.net/example', 'https://m7.music.126.net.example.org/example',
    'https://example.org@hk.stream.music.joox.com/example', 'https://m7.music.126.net:8443/example',
    'https://hk.stream.music.joox.com\\@localhost/example', 'https://api.tidal.com/example',
  ]) assert.equal(isAllowedOnlineFreeAudioUrl(url), false, url)
  assert.equal(isAllowedOnlineFreeAudioUrl(directCdn, 'joox'), false)
  assert.equal(isAllowedOnlineFreeAudioUrl('https://sp-pr-fa.audio.tidal.com/example', 'tidal'), true)

  const script = scripted([
    gdUrl('netease', id, '320', { br: 320, url: 'https://m7.music.126.net.bad.example/a.mp3' }),
    detail(),
    gdSearch('joox', [{ id: 'joox', name: track.name, artist: ['Alice', 'Bob'] }]),
    gdUrl('joox', 'joox', '999', { br: 320, url: jooxCdn }),
    probe(jooxCdn, () => Response.redirect('http://127.0.0.1/private.mp3')),
    gdSearch('tidal', []),
    gdSearch('netease', []),
    netease('/api/song/enhance/player/url', { ids: `[${id}]`, br: '128000' }, {
      code: 200, data: [{ id: track.id, code: 200, url: guestCdn.replace('https:', 'http:'), freeTrialInfo: null }],
    }),
    probe(guestCdn),
  ])
  assert.deepEqual(await createOnlineFreeSource(script).stream(id), { url: guestCdn, mime: 'audio/mpeg' })
  script.done()
})

test('the public NetEase fallback does not advertise a known preview or use unsupported IDs', async () => {
  const script = scripted([
    gdUrl('netease', id, '320', () => new Response('<html>blocked</html>', { status: 403 })),
    detail(),
    gdSearch('joox', []),
    gdSearch('tidal', []),
    gdSearch('netease', []),
    netease('/api/song/enhance/player/url', { ids: `[${id}]`, br: '128000' }, {
      code: 200, data: [{ id: track.id, code: 200, url: guestCdn, freeTrialInfo: { start: 0, end: 30 } }],
    }),
  ])
  const source = createOnlineFreeSource(script)
  await assert.rejects(source.stream('123&source=other'), { code: 'invalid-response' })
  await assert.rejects(source.stream(id), { code: 'not-playable' })
  script.done()
})

function rig() {
  const stored = { loggedIn: true, nickname: 'private', avatarUrl: 'https://private.example', accountId: '123' }
  const out = createOnlineRoutes({
    settings: { read: async () => ({ onlineQuality: 'lossless' }) },
    providerStore: {
      summary: async () => ({ onlineFree: stored }),
      cookie: failOnCall, session: failOnCall, clear: failOnCall,
    },
    accountStore: { summary: async () => ({ onlineFree: { user: stored } }), get: failOnCall },
    accountReads: { read: failOnCall, readIfStale: failOnCall, signOut: failOnCall },
    mediaCache: { lookup: failOnCall, coverFile: failOnCall, writeAudio: failOnCall, writeCover: failOnCall },
    profileState: failOnCall, vipState: failOnCall, vipInfoState: failOnCall, invalidateProviderCaches: failOnCall,
  })
  return async function call(path, method = 'GET', options = {}) {
    const url = new URL(path, 'http://127.0.0.1')
    const res = fakeRes()
    await out(fakeReq(path, method, { cookie: 'MUSIC_U=private', authorization: 'Bearer private', ...options.headers },
      options.body ? JSON.stringify(options.body) : ''), res, {
      url, pathname: url.pathname, method, params: url.searchParams,
    })
    return res
  }
}

function expectStatus(res, status) {
  assert.equal(res.status, status, res.body)
  return res.json()
}

test('Online Free chart loads anonymously in rank order and returns song-only identities', async (t) => {
  registerOnlineSources()
  const chart = [[null, { id: -1, name: 'Invalid' }, track, track, { ...track, id: 19, name: 'Second' }], [], null]
  const script = scripted(chart.map((tracks) => netease('/api/playlist/detail', { id: '3778678' }, {
    code: 200, result: { tracks },
  })))
  t.mock.method(globalThis, 'fetch', script.fetchFn)
  const call = rig()
  const path = '/online/songs?provider=onlineFree&size=30&sort=title&order=desc'
  const found = expectStatus(await call(path), 200)
  assert.equal(found.total, 2)
  assert.deepEqual(found.songs.map(({ provider, id, title, artist, durationMs, albumDetail, coverUrl }) =>
    [provider, id, title, artist, durationMs, albumDetail.ref, coverUrl]), [
    [anonymous, id, track.name, 'Alice / Bob', 193123, false, ''],
    [anonymous, '19', 'Second', 'Alice / Bob', 193123, false, ''],
  ])
  assert.deepEqual(expectStatus(await call(path), 200).songs, [])
  assert.equal(expectStatus(await call(path), 502).error.code, 'SONGS_FAILED')
  script.done()
})

const newSongs = (result) => netease('/api/personalized/newsong', { limit: '48' }, { code: 200, result })
const publicLists = (offset, playlists) => netease('/api/playlist/list', {
  cat: '全部', order: 'hot', limit: '6', offset: String(offset),
}, { code: 200, playlists })
const discoverPath = '/online/discover?provider=onlineFree'
const playlistId = '18480969427'
const playlist = {
  id: Number(playlistId), name: ' Public playlist ', privacy: 0, trackCount: 7, playCount: 813,
  coverImgUrl: 'https://invalid.example',
}

test('Online Free rotates through different public song and playlist batches without account access', async (t) => {
  registerOnlineSources()
  const entries = Array.from({ length: 48 }, (_, index) => ({ song: { ...track, id: 100 + index } }))
  entries[1] = entries[0]
  entries[2] = null
  entries[34] = entries[0]
  const uniqueSongIds = [...new Set(entries.filter(Boolean).map(({ song }) => song.id))]
  const script = scripted(Array.from({ length: 4 }, (_, batch) => [
    newSongs(entries),
    publicLists(batch * 6, [
      null, { ...playlist, id: 'https://invalid.example' }, { ...playlist, id: 123, privacy: 10 },
      { ...playlist, id: playlist.id + batch }, { ...playlist, id: playlist.id + batch },
    ]),
  ]).flat())
  t.mock.method(globalThis, 'fetch', script.fetchFn)
  const call = rig()
  let query = discoverPath
  for (let batch = 0; batch < 4; batch++) {
    const res = await call(query)
    const found = expectStatus(res, 200)
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(found.provider, anonymous)
    assert.equal(found.nextBatch, (batch + 1) % 4)
    assert.equal(found.unavailableSections, undefined)
    assert.deepEqual(found.songs.map(({ provider, id }) => [provider, id]),
      uniqueSongIds.slice(batch * 12, (batch + 1) * 12).map((id) => [anonymous, String(id)]))
    assert.deepEqual(found.playlists, [{
      provider: anonymous, id: String(playlist.id + batch), name: 'Public playlist', coverUrl: '',
      trackCount: 7, playCount: 813, addable: false,
    }])
    query = `${discoverPath}&batch=${found.nextBatch}`
  }
  script.done()
})

test('Online Free validates a scalar batch and distinguishes empty, partial and failed discovery', async (t) => {
  registerOnlineSources()
  const script = scripted([
    newSongs([]), publicLists(0, []),
    newSongs([{ song: track }]), publicLists(0, null),
    newSongs(null), publicLists(6, [playlist]),
    newSongs(null), publicLists(6, null),
  ])
  t.mock.method(globalThis, 'fetch', script.fetchFn)
  const call = rig()
  for (const query of ['batch=', 'batch=-1', 'batch=4', 'batch=01', 'batch=1.0', 'batch=0x1', 'batch=1e0',
    'batch=1%0A', 'batch=%201', 'batch=1&batch=1', 'batch=9999999999999999999999999']) {
    assert.equal(expectStatus(await call(`${discoverPath}&${query}`), 400).error.code, 'BAD_REQUEST')
  }
  const found = expectStatus(await call(`${discoverPath}&batch=0`), 200)
  assert.deepEqual([found.songs, found.playlists, found.unavailableSections], [[], [], undefined])
  const songsOnly = expectStatus(await call(discoverPath), 200)
  assert.deepEqual([songsOnly.songs[0].id, songsOnly.playlists, songsOnly.unavailableSections], [id, [], ['playlists']])
  const refresh = `${discoverPath}&batch=${songsOnly.nextBatch}`
  const listsOnly = expectStatus(await call(refresh), 200)
  assert.deepEqual([listsOnly.songs, listsOnly.playlists[0].id, listsOnly.unavailableSections], [[], playlistId, ['songs']])
  const failed = await call(refresh)
  assert.equal(failed.headers['cache-control'], 'no-store')
  assert.equal(expectStatus(failed, 502).error.code, 'DISCOVER_FAILED')
  script.done()
})

test('Online Free opens discover cards with guest IDs and advances by raw playlist slots', async (t) => {
  registerOnlineSources()
  const entryIds = [track.id, null, 19, 20, 21, 22, 23]
  const detailPage = (overrides = {}) => netease('/api/v6/playlist/detail', { id: playlistId, n: '1000', s: '0' }, {
    code: 200, playlist: { ...playlist, trackIds: entryIds.map((id) => ({ id })), tracks: [track], ...overrides },
  })
  const second = { ...track, id: 19, name: 'Another' }
  const script = scripted([
    newSongs([]), publicLists(0, [playlist]),
    detailPage(), netease('/api/song/detail/', { ids: `[${id},19]` }, { code: 200, songs: [second, track] }),
    detailPage(), netease('/api/song/detail/', { ids: '[20,21,22]' }, { code: 200, songs: [{ ...track, id: 22 }] }),
    detailPage(), netease('/api/song/detail/', { ids: '[23]' }, { code: 200, songs: [{ ...track, id: 23 }] }),
    detailPage(), detailPage({ privacy: 10 }), detailPage({ id: 1 }),
  ])
  t.mock.method(globalThis, 'fetch', script.fetchFn)
  const call = rig()
  const card = expectStatus(await call(discoverPath), 200).playlists[0]
  const path = `/online/playlist-songs?provider=${card.provider}&id=${card.id}&limit=3`
  const first = expectStatus(await call(`${path}&url=https://invalid.example`), 200)
  assert.deepEqual([first.name, first.provider, first.cover, first.trackCount, first.hasMore, first.nextOffset],
    [card.name, anonymous, '', 7, true, 3])
  assert.deepEqual(first.songs.map(({ provider, id }) => [provider, id]), [[anonymous, id], [anonymous, '19']])
  const next = expectStatus(await call(`${path}&offset=${first.nextOffset}`), 200)
  assert.deepEqual([next.hasMore, next.nextOffset, next.songs.map(({ id }) => id)], [true, 6, ['22']])
  const last = expectStatus(await call(`${path}&offset=${next.nextOffset}`), 200)
  assert.deepEqual([last.hasMore, last.nextOffset, last.songs.map(({ id }) => id)], [false, 7, ['23']])
  const exhausted = expectStatus(await call(`${path}&offset=${last.nextOffset}`), 200)
  assert.deepEqual([exhausted.hasMore, exhausted.nextOffset, exhausted.songs], [false, 7, []])
  for (const bad of [path, path, '/online/playlist-songs?provider=onlineFree&id=https://invalid.example']) {
    assert.equal(expectStatus(await call(bad), 502).error.code, 'PLAYLIST_SONGS_FAILED')
  }
  script.done()
})

test('Online Free search returns the healthy source if the other fails, or a retryable error if both fail', async (t) => {
  registerOnlineSources()
  const route = rig()
  const hit = { results: [{ provider: 'joox', id: 'abc+/01==', title: 'Song' }], page: 2, hasMore: true }
  const search = t.mock.method(omni, 'searchPage', async (source, query, ctx, page) => {
    assert.equal(query, 'Song')
    assert.deepEqual(ctx, {})
    assert.equal(page, 2)
    if (source === anonymous) throw new Error('unavailable')
    assert.equal(source, 'joox')
    return hit
  })
  const path = '/online/search?provider=onlineFree&q=Song&page=2'
  const answer = expectStatus(await route(path), 200)
  assert.deepEqual([answer.results, answer.hasMore, answer.unavailableProvider], [hit.results, true, anonymous])
  assert.equal(search.mock.callCount(), 2)
  search.mock.mockImplementation(async () => { throw new Error('unavailable') })
  assert.equal(expectStatus(await route(path), 502).error.code, 'SEARCH_FAILED')
})

test('registered Host search, lyrics, audio and account/cache routes keep a separate anonymous identity', async (t) => {
  registerOnlineSources()
  const call = rig()
  const routeSteps = scripted([
    netease('/api/search/get/web', { s: 'First & Light', type: '1', limit: '30', offset: '30' }, {
      code: 200, result: { songs: [track], songCount: 45 },
    }),
    gdCall({ types: 'search', source: 'joox', name: 'First & Light', count: '30', pages: '2' }, [
      { id: 'abc+/01==', name: 'JOOX track', artist: ['Alice'] },
    ]),
    netease('/api/song/lyric', { id, lv: '-1', tv: '-1', rv: '-1' }, lyrics),
    gdUrl('netease', id, '320', { br: 320, url: directCdn }),
    probe(directCdn),
    [['m7.music.126.net', '/example.mp3', {}, 'bytes=0-'], audio],
    [['m7.music.126.net', '/example.mp3', {}, 'bytes=32-63'], () => new Response(Buffer.alloc(32), {
      status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 32-63/100000' },
    })],
    [['m7.music.126.net', '/example.mp3', {}, null], () => new Response(mp3, { headers: { 'content-type': 'audio/mpeg' } })],
    gdUrl('netease', '347230', '320', () => new Response('', { status: 403 })),
    netease('/api/song/detail/', { ids: '[347230]' }, { code: 200, songs: [] }),
    netease('/api/song/enhance/player/url', { ids: '[347230]', br: '128000' }, {
      code: 200, data: [{ id: 347230, code: -110, url: null }],
    }),
  ])
  t.mock.method(globalThis, 'fetch', routeSteps.fetchFn)
  const found = expectStatus(await call('/online/search?provider=onlineFree&q=First%20%26%20Light&page=2'), 200)
  assert.equal(found.provider, anonymous)
  assert.equal(found.total, 2)
  assert.equal(found.page, 2)
  assert.equal(found.hasMore, true)
  assert.equal(found.unavailableProvider, '')
  assert.deepEqual(found.results.map((row) => [row.provider, row.id, row.title, row.artist, row.durationMs, row.availableQualities]), [
    [anonymous, id, track.name, 'Alice / Bob', 193123, []],
    ['joox', 'abc+/01==', 'JOOX track', 'Alice', 0, []],
  ])
  assert.equal(found.results[0].artistsDetail[0].ref, false)
  const lyric = expectStatus(await call(`/online/lyric?provider=onlineFree&id=${id}`), 200)
  assert.deepEqual([lyric.source, lyric.lrc, lyric.translation, lyric.romaji], [anonymous, lyrics.lrc.lyric, lyrics.tlyric.lyric, lyrics.romalrc.lyric])
  assert.deepEqual(expectStatus(await call(`/online/best-lyric?provider=onlineFree&id=${id}&title=Song`), 200),
    { ok: true, match: null, persisted: false })

  const row = expectStatus(await call('/online/providers'), 200).providers.onlineFree
  assert.deepEqual(Object.entries(row.capabilities).filter(([, enabled]) => enabled).map(([what]) => what).sort(), ['lyrics', 'playback', 'playlistSongs', 'recommendations', 'search'])
  assert.deepEqual([row.displayName, row.status, row.requiresAccount, row.user, row.loginMethods, row.qualityLevels],
    ['Online Free', 'anonymous', false, null, [], []])
  assert.equal(JSON.stringify(row).includes('private'), false)
  assert.deepEqual(expectStatus(await call('/online/account?provider=onlineFree'), 200), { ok: true, account: null })
  assert.deepEqual(expectStatus(await call('/online/account-sync', 'POST', { body: { provider: anonymous } }), 200), { ok: true, account: null })
  assert.equal((await call('/online/login/start', 'POST', { body: { provider: anonymous } })).status, 400)
  assert.equal((await call('/online/logout', 'POST', { body: { provider: anonymous } })).status, 200)

  const info = expectStatus(await call(`/online/stream-info?provider=onlineFree&id=${id}&quality=hires`), 200)
  assert.deepEqual(info, { ok: true })
  const url = `/online/stream?provider=onlineFree&id=${id}&legacy=1&refresh=3&url=https://127.0.0.1/evil&quality=standard`
  const first = await call(url, 'GET', { headers: { range: 'bytes=0-' } })
  assert.equal(first.status, 206, first.body)
  assert.equal(first.headers['content-type'], 'audio/mpeg')
  assert.equal(first.headers['x-music-preview'], undefined)
  assert.equal(first.body, Array.from(mp3).join(','))
  const seek = await call(url, 'GET', { headers: { range: 'bytes=32-63' } })
  assert.equal(seek.status, 206, seek.body)
  assert.equal(seek.headers['content-range'], 'bytes 32-63/100000')
  assert.equal(seek.headers['content-type'], 'audio/mpeg')
  assert.equal(seek.body, Array.from(Buffer.alloc(32)).join(','))
  const head = await call(url, 'HEAD')
  assert.equal(head.status, 200, head.body)
  assert.equal(head.body, '')
  const unavailable = expectStatus(await call('/online/stream-info?provider=onlineFree&id=347230'), 200)
  assert.deepEqual([unavailable.ok, unavailable.case, unavailable.code], [false, 'no-audio', 'not-playable'])
  assert.deepEqual(expectStatus(await call('/online/played', 'POST', { body: { provider: anonymous, id, coverUrl: 'https://127.0.0.1/' } }), 200),
    { ok: true, stored: false, reason: 'unavailable' })
  assert.equal(expectStatus(await call(`/online/cache-info?provider=onlineFree&id=${id}`), 200).cached, false)
  assert.deepEqual(expectStatus(await call(`/online/quality?provider=onlineFree&id=${id}`), 200), { ok: true, quality: '', playable: null })
  assert.deepEqual(expectStatus(await call('/online/check-playable', 'POST', { body: { provider: anonymous, ids: [id] } }), 200).playable, {})
  assert.equal((await call(`/online/cover?provider=onlineFree&id=${id}&url=https://p1.music.126.net/custom`)).status, 404)
  routeSteps.done()
})

test('hot search reads anonymous public words and rejects malformed upstream data', async () => {
  const words = [{ first: ' 慌啥子嘛 ' }, { first: '慌啥子嘛' }, { first: '' }, { first: 'Second' }]
  let calls = 0
  const fetchFn = async (url, options) => {
    calls += 1
    assert.equal(url, 'https://music.163.com/api/search/hot?type=1')
    assert.deepEqual(options.headers, { Accept: 'application/json' })
    assert.equal(options.credentials, 'omit')
    assert.equal(options.redirect, 'error')
    return Response.json({ code: 200, result: { hots: words } })
  }
  assert.deepEqual(await hotSearchWords({ fetchFn }), [{ word: '慌啥子嘛' }, { word: 'Second' }])
  await assert.rejects(hotSearchWords({ fetchFn: async () => Response.json({ code: 404 }) }), { code: 'invalid-response' })
  assert.equal(calls, 1)
})

test('stream route rejects unsafe resolver URLs, redirected audio and HTML/JSON after resolution', async (t) => {
  const call = rig()
  const url = `/online/stream?provider=onlineFree&id=${id}`
  const resolver = t.mock.method(omni, 'stream', async () => ({ url: 'https://127.0.0.1/private.mp3', mime: 'audio/mpeg' }))
  const fetch = t.mock.method(globalThis, 'fetch', failOnCall)
  assert.equal((await call(url)).status, 502)
  assert.equal(fetch.mock.callCount(), 0)
  resolver.mock.mockImplementation(async () => ({ url: directCdn, mime: 'audio/mpeg' }))
  for (const response of [
    () => Response.redirect('http://127.0.0.1/private.mp3'),
    () => Response.json({ error: 'not music' }),
    () => new Response('<html>Not audio</html>', { headers: { 'content-type': 'audio/mpeg' } }),
  ]) {
    fetch.mock.mockImplementation(async (url, options) => {
      assert.equal(url, directCdn)
      assert.equal(options.redirect, 'error')
      assert.equal(options.credentials, 'omit')
      assert.deepEqual(options.headers, {})
      return response()
    })
    assert.equal((await call(url)).status, 502)
  }
  assert.equal(fetch.mock.callCount(), 3)
})
