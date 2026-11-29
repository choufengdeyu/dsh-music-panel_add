/**
 * Regression: a KuGou CDN URL that 404s at the requested quality must not turn
 * the whole song into a 502. Folia's ladder retries lower; the Host route has the
 * same last-resort step after a successfully resolved URL turns out to be dead.
 */

import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.js'
import { omni } from '../../src/host/providers/sources/index.js'
import { fakeReq, fakeRes } from '../helpers.mjs'

const home = await mkdtemp(join(tmpdir(), 'dsh-music-stream-'))
let handler = null
const disposers = []
const ctx = {
  effect(callback) {
    const dispose = callback()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose
  },
  webServer: {
    register(options) {
      handler = options.handler
      return () => { handler = null }
    },
  },
  get: () => undefined,
}
apply(ctx, { dshHome: home, roots: [], depth: 1, extensions: [] })
assert.equal(typeof handler, 'function')

const originalStream = omni.stream
const originalFetch = globalThis.fetch
const qualities = []
omni.stream = async (_provider, _id, _ctx, quality) => {
  qualities.push(quality)
  return { url: 'https://cdn.test/' + quality + '.mp3', quality, preview: false }
}
globalThis.fetch = async (url) => {
  if (String(url).includes('/high.mp3')) {
    return new Response('', { status: 404 })
  }
  return new Response(Buffer.from([0x49, 0x44, 0x33, 0x03]), {
    status: 206,
    headers: { 'content-type': 'audio/mpeg', 'content-length': '4', 'content-range': 'bytes 0-3/4' },
  })
}

try {
  const res = fakeRes()
  await handler(fakeReq('/music/online/stream?provider=kugouLite&id=deadbeef&quality=high'), res)
  assert.equal(res.status, 206, 'the fallback serves the lower quality instead of 502; body=' + res.body)
  assert.deepEqual(qualities, ['high', 'standard'], 'high falls back to standard')
  assert.equal(res.body, '73,68,51,3', 'the response body is the lower-quality audio')

  // 酷狗的 legacy play-info 退路现在在移植源里面（上游 playback.audio@1.getAudioSource 自己走
  // /song/url → legacy → 降档的顺序），Host 路由只负责把上游给的地址代理出去并做降档，
  // 所以这里不再有「用 getSongInfo.php 修一个 404」的一步。

// CDNs commonly answer application/octet-stream even for MP3. The Host must
// expose a real audio MIME or MediaSource refuses the stream.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  omni.stream = async (_provider, _id, _ctx, quality) => ({
    url: 'https://cdn.test/octet.mp3',
    quality,
    preview: false,
  })
  globalThis.fetch = async () => new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
    status: 200,
    headers: { 'content-type': 'application/octet-stream', 'content-length': '4' },
  })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=kugouLite&id=octet-mime&quality=high'), res)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'audio/mpeg', 'octet-stream is normalized for MSE')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// Issue #28: NetEase's lossless CDN labels a real FLAC file as audio/mpeg. Sniffing the
// first bytes must win, or the media element tries to demux it as MP3 and fails.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  omni.stream = async (_provider, _id, _ctx, quality) => ({
    url: 'https://cdn.test/lossless',
    quality,
    preview: false,
  })
  const flac = Buffer.concat([Buffer.from('fLaC', 'latin1'), Buffer.alloc(12)])
  globalThis.fetch = async () => new Response(flac, {
    status: 200,
    headers: { 'content-type': 'audio/mpeg', 'content-length': String(flac.length) },
  })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=flac-mime&quality=lossless'), res)
    assert.equal(res.status, 200)
    assert.equal(res.headers['content-type'], 'audio/flac', 'the bytes beat the CDN\'s audio/mpeg label')
    assert.equal(res.body, Array.from(flac).join(','), 'the sniffed first chunk is still written')
    assert.equal(res.headers['content-length'], String(flac.length), 'length is unchanged')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// The first media Range probe is normally bytes=0-. If the CDN answers 200,
// relay it as a full 206 so Chromium knows the resource is seekable.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  omni.stream = async (_provider, _id, _ctx, quality) => ({
    url: 'https://cdn.test/full-range.mp3',
    quality,
    preview: false,
  })
  globalThis.fetch = async () => new Response(Buffer.from('0123456789'), {
    status: 200,
    headers: { 'content-type': 'audio/mpeg', 'content-length': '10' },
  })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=kugouLite&id=full-range&quality=high', 'GET', { range: 'bytes=0-' }), res)
    assert.equal(res.status, 206, 'a 200 answer to bytes=0- becomes a full 206')
    assert.equal(res.headers['content-range'], 'bytes 0-9/10')
    assert.equal(res.body, '48,49,50,51,52,53,54,55,56,57', 'the full body is passed through')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// A media seek asks for a later byte range. Some CDNs answer 200 anyway;
// the Host must turn the slice into a real 206 or Chromium restarts at zero.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  omni.stream = async (_provider, _id, _ctx, quality) => ({
    url: 'https://cdn.test/range.mp3',
    quality,
    preview: false,
  })
  globalThis.fetch = async () => new Response(Buffer.from('0123456789'), {
    status: 200,
    headers: { 'content-type': 'audio/mpeg', 'content-length': '10' },
  })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=kugouLite&id=seek-range&quality=high', 'GET', { range: 'bytes=4-' }), res)
    assert.equal(res.status, 206, 'a 200 to a seek is sliced into 206')
    assert.equal(res.headers['content-range'], 'bytes 4-9/10')
    assert.equal(res.headers['content-length'], '6')
    assert.equal(res.body, '456789', 'the body is the requested slice')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// Issue #26: the platform signs the address for ONE CDN node, and that node can refuse this
// client while the same file is served fine elsewhere. Ask for a fresh address once at the same
// quality (a new signature, usually another node) before telling the listener anything.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  const asked = []
  let calls = 0
  omni.stream = async (_provider, _id, _ctx, quality) => {
    asked.push(quality)
    return { url: 'https://cdn.test/node-' + asked.length + '-' + quality + '.mp3', quality, preview: false }
  }
  globalThis.fetch = async () => {
    calls += 1
    if (calls === 1) return new Response('', { status: 403 })
    return new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
      status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-length': '4', 'content-range': 'bytes 0-3/4' },
    })
  }
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=node-refusal-once&quality=high'), res)
    assert.equal(res.status, 206, 'a node refusal is retried with a fresh address instead of reported')
    assert.deepEqual(asked, ['high', 'high'], 'the first retry keeps the requested quality')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// A node that keeps refusing ends the song, and the answer carries a reason a person can read:
// the status alone used to reach Chromium and come back as a demuxer error.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  const asked = []
  omni.stream = async (_provider, _id, _ctx, quality) => {
    asked.push(quality)
    return { url: 'https://cdn.test/always-' + asked.length + '-' + quality + '.mp3', quality, preview: false }
  }
  globalThis.fetch = async () => new Response('', { status: 403 })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=node-refusal-always&quality=high'), res)
    assert.equal(res.status, 502, 'a node that keeps refusing ends as an error, not as silence')
    assert.deepEqual(asked, ['high', 'high', 'standard'], 'same quality once more, then one level down')
    const body = res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'UPSTREAM_FAILED')
    assert.equal(body.error.upstreamStatus, 403, 'the CDN status travels so the client can classify it')
    assert.match(body.error.message, /403/, 'the message quotes what the CDN answered')
    assert.match(body.error.message, /CDN 节点/, 'a 403 is reported as a node refusal, not as a generic failure')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// The direct element may probe without Range first; the client marks it direct=1 so
// the Host still refuses to change quality underneath a resource it is already using.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  const asked = []
  omni.stream = async (_provider, _id, _ctx, quality) => {
    asked.push(quality)
    return { url: 'https://cdn.test/direct-' + asked.length + '.mp3', quality, preview: false }
  }
  globalThis.fetch = async () => new Response('', { status: 403 })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=direct-pin&quality=hires&direct=1'), res)
    assert.equal(res.status, 502)
    assert.deepEqual(asked, ['hires', 'hires', 'hires'], 'a direct stream never downgrades')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}
// Issue #31: a media element asks for Range, and each answer must stay the same file.
// A 403 may mint a fresh address at the SAME quality; it must not downgrade mid-resource.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  const asked = []
  const ranges = []
  let calls = 0
  omni.stream = async (_provider, _id, _ctx, quality) => {
    asked.push(quality)
    return { url: 'https://cdn.test/range-node-' + asked.length + '.mp3', quality, preview: false }
  }
  globalThis.fetch = async (_url, options) => {
    ranges.push(options && options.headers ? options.headers.Range : undefined)
    calls += 1
    if (calls === 1) return new Response('', { status: 403 })
    return new Response(Buffer.from([0x49, 0x44, 0x33, 0x04]), {
      status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-length': '4', 'content-range': 'bytes 0-3/4' },
    })
  }
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=range-node&quality=hires', 'GET', { range: 'bytes=0-' }), res)
    assert.equal(res.status, 206, 'a Range request is retried and served')
    assert.deepEqual(asked, ['hires', 'hires'], 'the retry keeps the requested quality')
    assert.ok(ranges.every((value) => value === 'bytes=0-'), 'the Range header is forwarded on both attempts')
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}

// If the node keeps refusing a Range request, stop rather than mixing a lower quality
// into a resource whose byte offsets already belong to the requested quality.
{
  const oldStream = omni.stream
  const oldFetch = globalThis.fetch
  const asked = []
  omni.stream = async (_provider, _id, _ctx, quality) => {
    asked.push(quality)
    return { url: 'https://cdn.test/range-refused-' + asked.length + '.mp3', quality, preview: false }
  }
  globalThis.fetch = async () => new Response('', { status: 403 })
  try {
    const res = fakeRes()
    await handler(fakeReq('/music/online/stream?provider=netease&id=range-refused&quality=hires', 'GET', { range: 'bytes=0-' }), res)
    assert.equal(res.status, 502)
    assert.deepEqual(asked, ['hires', 'hires', 'hires'], 'Range retries never lower the quality')
    assert.match(res.json().error.message, /403/)
  } finally {
    omni.stream = oldStream
    globalThis.fetch = oldFetch
  }
}
// A replacement uses only the registered platform flow, refuses different versions
// and unmarked short clips, and delivers the same complete bytes it checked.
{
  const wav = (seconds) => {
    const samples = 8000 * seconds
    const data = Buffer.alloc(44 + samples * 2)
    data.write('RIFF', 0); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8)
    data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22)
    data.writeUInt32LE(8000, 24); data.writeUInt32LE(16000, 28)
    data.writeUInt16LE(2, 32); data.writeUInt16LE(16, 34); data.write('data', 36)
    data.writeUInt32LE(samples * 2, 40)
    return data
  }
  const search = omni.searchPage
  const checked = []
  const track = { id: 'match', title: 'A Song', artist: 'A Singer', album: 'The Album', durationSec: 10 }
  let candidates = [track]
  let candidateStream = { url: 'https://93.184.216.34/candidate', preview: true }
  try {
    omni.searchPage = async (provider, query) => {
      assert.notEqual(provider, 'onlineFree')
      assert.notEqual(provider, 'kugouLite')
      assert.equal(query, 'A Song A Singer')
      return { results: provider === 'netease' ? candidates : [] }
    }
    omni.stream = async (provider, id) => {
      if (provider === 'kugouLite') return { url: 'https://cdn.test/original', preview: id === 'only-preview', clipStartMs: 1800 }
      checked.push(id)
      return candidateStream
    }
    let candidateBody = wav(3)
    globalThis.fetch = async (url) => new Response(String(url).endsWith('/candidate') ? candidateBody : wav(3))
    const get = async (path) => {
      const res = fakeRes()
      await handler(fakeReq('/music/online/' + path), res)
      return res
    }
    const query = new URLSearchParams({ provider: 'kugouLite', id: 'only-preview', ...track, id: 'only-preview' })
    const replacement = 'preview-replacement?' + query
    assert.equal((await get(replacement)).status, 204, 'no alternative search before the original preview resolves')
    await get('stream-info?provider=kugouLite&id=full')
    assert.equal((await get(replacement.replace('only-preview', 'full'))).status, 204, 'full original does not trigger search')
    const info = await get('stream-info?provider=kugouLite&id=only-preview')
    assert.equal(info.json().preview, true)
    assert.equal(info.json().clipStartMs, 1800)
    candidates = [{ ...track, title: 'A Song (Live)' }, { ...track, album: 'Another Album' }, { ...track, durationSec: 60 }]
    assert.equal((await get(replacement)).status, 204)
    assert.deepEqual(checked, [], 'different versions were never resolved')
    candidates = [track, { ...track, id: 'ambiguous' }]
    assert.equal((await get(replacement)).status, 204)
    assert.deepEqual(checked, [], 'ambiguous catalogue results were never resolved')
    candidates = [track]
    assert.equal((await get(replacement)).status, 204, 'another explicit preview does not replace the origin')
    candidateStream.preview = false
    assert.equal((await get(replacement)).status, 204, 'the downloaded short fragment is rejected even without a flag')
    candidateBody = wav(10)
    const full = await get(replacement)
    assert.equal(full.status, 200)
    assert.equal(full.headers['content-type'], 'audio/wav')
    assert.equal(full.headers['content-length'], String(candidateBody.length))
    assert.equal(full.headers['cache-control'], 'no-store')
    assert.equal((await get('stream-info?provider=kugouLite&id=only-preview')).json().preview, true, 'original preview remains available')

    // The replacement fetch is a server-to-server download: no credentials, no redirect,
    // no localhost / private-network target, whatever the platform API returned.
    let fetchOptions = null
    globalThis.fetch = async (url, options) => {
      fetchOptions = options
      return new Response(candidateBody, { status: 200 })
    }
    assert.equal((await get(replacement)).status, 200)
    assert.equal(fetchOptions.redirect, 'error', 'CDN redirects must not bypass the URL check')
    assert.equal(fetchOptions.credentials, 'omit', 'no cookies may follow a replacement URL')
    for (const url of [
      'http://127.0.0.1/candidate',
      'http://192.168.1.1/candidate',
      'http://user:pass@cdn.test/candidate',
    ]) {
      candidateStream = { url, preview: false }
      assert.equal((await get(replacement)).status, 204, 'unsafe candidate URL is rejected: ' + url)
      candidateStream = { url: 'https://93.184.216.34/candidate', preview: false }
    }
  } finally {
    omni.searchPage = search
  }
}
} finally {
  omni.stream = originalStream
  globalThis.fetch = originalFetch
  for (const dispose of disposers.reverse()) {
    if (typeof dispose === 'function') dispose()
  }
}

console.log('online-stream-fallback.test.mjs ok')
