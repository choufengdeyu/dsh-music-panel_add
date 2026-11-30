import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, request } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { createRoutes } from '../../src/host/http/routes.js'
import { createMediaCache } from '../../src/host/stores/media-cache.js'
import { createPlayback } from '../../src/host/services/playback/playback.js'
import { VIDEO_IMPORT_PROVIDER, VIDEO_IMPORT_SCRATCH, VIDEO_UPLOAD_LIMIT, VIDEO_AUDIO_LIMIT, saveVideoUpload } from '../../src/host/services/media/video-link.js'
import { inspectData } from '../../src/host/services/media/plugin-data.js'

const bvid = 'BV1xx411c7mD'
const headers = { 'content-type': 'application/octet-stream', 'x-music-video-authorized': '1' }
const binary = Buffer.from('000000186674797069736f6d0000000069736f6d6d703431', 'hex')
// Stub FFmpeg's stdout with structurally valid MPEG-1 Layer III CBR frames.
const frame = Buffer.alloc(417)
frame.set([0xff, 0xfb, 0x90, 0x00])
const mp3 = Buffer.concat(Array(80).fill(frame))
// A valid audio stream can still contain an image in an ID3 APIC frame.
const picture = Buffer.concat([
  Buffer.from('\0image/png\0\x03\0', 'latin1'),
  Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a27sAAAAASUVORK5CYII=', 'base64'),
])
const mp3WithPicture = Buffer.concat([
  Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 10 + picture.length]),
  Buffer.from([0x41, 0x50, 0x49, 0x43, 0, 0, 0, picture.length, 0, 0]),
  picture, mp3,
])
function atom(type, payload) {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(head.length + payload.length)
  head.write(type, 4)
  return Buffer.concat([head, payload])
}
function dashMp4(handler) {
  const audioTrack = atom('trak', atom('mdia', atom('hdlr', Buffer.concat([Buffer.alloc(8), Buffer.from(handler)]))))
  return Buffer.concat([binary, atom('moov', audioTrack), atom('mdat', Buffer.from('test payload'))])
}
const audio = dashMp4('soun')
const dashHost = 'cn-sh-fx-01-01.bilivideo.com'
const dashMedia = `https://${dashHost}/high.m4s?deadline=999`
const dashRequests = []
let dashMode = 'success'
let upstreamOpened, upstreamClosed
const upstream = createServer((req, res) => {
  dashRequests.push({ url: req.url, headers: req.headers })
  if (req.url.startsWith('/x/player/playurl')) {
    if (dashMode === 'api-redirect') return res.writeHead(302, { location: '/never' }).end()
    const rows = [
      { mimeType: 'audio/mp4', bandwidth: 32, baseUrl: `https://${dashHost}/low.m4s` },
      { mimeType: 'video/mp4', bandwidth: 999, baseUrl: `https://${dashHost}/video.m4s` },
      { mime_type: 'audio/mp4', bandwidth: 128, base_url: /^https?:/.test(dashMode) ? dashMode : dashMedia },
    ]
    if (dashMode === 'backup') {
      rows[2].base_url = 'https://unknown.bilivideo.com/unknown.m4s'
      rows[2].backup_url = ['https://127.0.0.1/private', dashMedia]
    }
    const result = { code: dashMode === 'refusal' ? -403 : 0, data: { is_preview: dashMode === 'preview' ? 1 : 0, dash: {
      audio: dashMode === 'no-audio' ? [rows[1]] : rows,
      video: [{ mimeType: 'audio/mp4', bandwidth: 12345, baseUrl: `https://${dashHost}/video.m4s` }],
    } } }
    if (dashMode === 'metadata-limit') result.excess = 'x'.repeat(512 * 1024)
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
  }
  if (req.url !== '/high.m4s?deadline=999') return res.writeHead(500).end()
  if (dashMode === 'cdn-redirect') return res.writeHead(302, { location: '/never' }).end()
  if (dashMode === 'cdn-refusal') return res.writeHead(403).end()
  const opts = { 'content-type': 'audio/mp4' }
  if (dashMode === 'partial') return res.writeHead(206, { ...opts, 'content-range': `bytes 0-${audio.length - 1}/${audio.length}` }).end(audio)
  if (dashMode === 'range-200') return res.writeHead(200, { ...opts, 'content-range': `bytes 0-${audio.length - 1}/${audio.length}` }).end(audio)
  if (dashMode === 'declared-limit') return res.writeHead(200, { ...opts, 'content-length': VIDEO_UPLOAD_LIMIT + 1 }).end()
  if (dashMode === 'wrong-type') return res.writeHead(200, { 'content-type': 'text/html' }).end('<html>upstream error</html>')
  if (dashMode === 'encoded') return res.writeHead(200, { ...opts, 'content-encoding': 'gzip' }).end(audio)
  if (dashMode === 'wait') {
    res.writeHead(200, opts).write(audio)
    res.on('close', upstreamClosed)
    upstreamOpened()
    return
  }
  if (dashMode === 'stream-limit') {
    res.writeHead(200, opts)
    const chunk = Buffer.alloc(1024 * 1024)
    const stream = Readable.from(function* () { for (let n = 0; n <= VIDEO_UPLOAD_LIMIT / chunk.length; n++) yield chunk }())
    res.on('close', () => stream.destroy())
    return stream.pipe(res)
  }
  if (dashMode === 'truncation') {
    res.writeHead(200, { ...opts, 'content-length': audio.length + 8 }).write(audio)
    return setImmediate(() => res.destroy())
  }
  if (dashMode === 'broken-box') return res.writeHead(200, opts).end(audio.subarray(0, -1))
  if (dashMode === 'video-box') return res.writeHead(200, opts).end(dashMp4('vide'))
  res.writeHead(200, { ...opts, 'content-length': audio.length }).end(audio)
})
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
const upstreamOrigin = `http://127.0.0.1:${upstream.address().port}`
const dir = await mkdtemp(join(tmpdir(), 'music-video-link-'))
const mediaCache = createMediaCache({ dir: join(dir, 'cache') })
const playback = createPlayback({ dir })
const settings = { dir, read: async () => ({ roots: [] }) }
let fetches = 0
let ffmpegRuns = 0
let audioSeconds = 2
let metadataMode = 'success'
let metadataStarted
let stopExtraction
let extractionStarted
let ffmpegMode = 'success'
function spawnFfmpeg(command, args, options) {
  ffmpegRuns++
  assert.equal(command, 'ffmpeg')
  assert.equal(options.shell, undefined)
  assert.deepEqual(args.slice(args.indexOf('-protocol_whitelist'), args.indexOf('-protocol_whitelist') + 6), ['-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0'])
  assert.deepEqual(args.slice(args.indexOf('-f'), args.indexOf('-i') + 1), ['-f', 'mov', '-i'])
  assert.match(args[args.indexOf('-i') + 1], /video-import-tmp[/\\]work-[a-zA-Z0-9]+[/\\]video\.mp4$/)
  assert.deepEqual(args.slice(args.indexOf('-map'), args.indexOf('-map') + 5), ['-map', '0:a:0', '-vn', '-sn', '-dn'])
  assert.deepEqual(args.slice(-3), ['-f', 'mp3', 'pipe:1'])
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.kill = () => {
    child.stdout.destroy()
    child.emit('close', null)
  }
  setImmediate(() => {
    if (ffmpegMode === 'unavailable') {
      child.emit('error', Object.assign(new Error('missing ffmpeg'), { code: 'ENOENT' }))
      child.stdout.end()
      child.emit('close', -2)
    } else if (ffmpegMode === 'timeout' || ffmpegMode === 'wait') {
      extractionStarted?.()
    } else if (ffmpegMode === 'oversize') {
      const chunk = Buffer.alloc(1024 * 1024)
      const stream = Readable.from(function* () { for (let n = 0; n <= VIDEO_AUDIO_LIMIT / chunk.length; n++) yield chunk }())
      stream.pipe(child.stdout)
      child.stdout.on('close', () => stream.destroy())
      child.stdout.on('finish', () => child.emit('close', 0))
    } else {
      child.stdout.end(ffmpegMode === 'garbage' ? Buffer.from('not an audio file') : ffmpegMode === 'picture' ? mp3WithPicture : mp3)
      child.emit('close', ffmpegMode === 'failure' ? 1 : 0)
    }
  })
  return child
}
const route = createRoutes({
  settings, mediaCache, playback,
  resetData: async () => { await mediaCache.clear('all'); playback.invalidate() },
  videoLinkOptions: {
    extractTimeout: 2000, spawnFfmpeg,
    fetcher: async (url, init) => {
      fetches++
      if (url.pathname === '/x/player/playurl' || url.hostname === dashHost) {
        assert.equal(init.method, 'GET')
        assert.equal(init.credentials, 'omit')
        assert.equal(init.redirect, 'error')
        assert.equal(url.href, url.hostname === dashHost ? dashMedia : `https://api.bilibili.com/x/player/playurl?bvid=${bvid}&cid=9002&fnval=16`)
        return fetch(upstreamOrigin + url.pathname + url.search, init)
      }
      const isPartList = url.pathname === '/x/player/pagelist'
      assert.equal(url.href, `https://api.bilibili.com${isPartList ? '/x/player/pagelist' : '/x/web-interface/view'}?bvid=${bvid}`)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'error')
      assert.deepEqual(init.headers, { accept: 'application/json' })
      const parts = [{ cid: 9002, page: 2, part: 'Second', duration: audioSeconds }, { cid: 9001, page: 1, part: 'First', duration: 2 }]
      if (metadataMode === 'oversize' || (metadataMode === 'fallback' && !isPartList)) {
        return Response.json({ code: 0, data: { bvid, pages: parts, largeExtraField: 'x'.repeat(1_680_000) } })
      }
      if (isPartList) {
        assert.equal(metadataMode, 'fallback')
        return Response.json({ code: 0, data: parts })
      }
      if (metadataMode === 'wait') return await new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        metadataStarted(init.signal)
      })
      return Response.json({ code: 0, data: {
        bvid, title: 'Video', owner: { name: 'Uploader' },
        pages: parts,
      } })
    },
  },
})
const server = createServer(route)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const source = (url) => `/music/video-link/resolve?url=${encodeURIComponent(url)}`
const importPath = `/music/video-link/import?bvid=${bvid}&cid=9002`
const sameUpload = (body = binary, pathname = importPath, options = {}) => fetch(origin + pathname, { method: 'POST', headers, body, ...options })
async function code(response, status, expected) {
  assert.equal(response.status, status)
  assert.equal((await response.json()).error.code, expected)
}
const jsonPost = (path, body) => fetch(origin + path, { method: 'POST', body: JSON.stringify(body) })
try {
  for (const hostile of [
    `http://www.bilibili.com/video/${bvid}`, `https://b23.tv/${bvid}`,
    `https://www.bilibili.com.attacker.test/video/${bvid}`, `https://bilibili.com@127.0.0.1/video/${bvid}`,
    `https://bilibili.com:443/video/${bvid}`, `https://bilibili.com/extra/../video/${bvid}`,
    `https://bilibili.com/watch/${bvid}`, `https://bilibili.com/video/${bvid}/more`,
    `https://bilibili.com/video/${bvid}?p=2&p=1`, `https://bilibili.com/video/${bvid}?p=-1`,
  ]) await code(await fetch(origin + source(hostile)), 400, 'BAD_VIDEO_URL')
  assert.equal(fetches, 0)
  const link = source(`https://www.bilibili.com/video/${bvid}/?p=2&from=share`)
  assert.deepEqual(await (await fetch(origin + link)).json(), { ok: true, video: {
    bvid, title: 'Video', selectedCid: '9002', parts: [
      { cid: '9001', page: 1, title: 'First', durationSec: 2 },
      { cid: '9002', page: 2, title: 'Second', durationSec: 2 },
    ],
  } })
  assert.equal((await (await fetch(origin + source(`https://bilibili.com/video/${bvid}`))).json()).video.selectedCid, '9001')
  metadataMode = 'fallback'
  const beforeFallback = fetches
  const fallback = await (await fetch(origin + link)).json()
  assert.equal(fetches - beforeFallback, 2)
  assert.equal(fallback.ok, true)
  assert.equal(fallback.video.title, bvid, 'do not use a part title as the title of a multipart video')
  assert.equal(fallback.video.selectedCid, '9002')
  assert.deepEqual(fallback.video.parts.map((part) => part.cid), ['9001', '9002'])
  await code(await fetch(origin + source(`https://bilibili.com/video/${bvid}?p=3`)), 400, 'BAD_CID')
  await code(await sameUpload(binary, importPath.replace('9002', '9003')), 400, 'BAD_CID')
  metadataMode = 'oversize'
  await code(await fetch(origin + link), 502, 'VIDEO_METADATA_FAILED')
  metadataMode = 'wait'
  const resolving = new Promise((resolve) => { metadataStarted = resolve })
  const client = new AbortController()
  const disconnected = assert.rejects(fetch(origin + link, { signal: client.signal }), { name: 'AbortError' })
  const upstreamSignal = await resolving
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Upstream metadata request did not abort')), 500)
    upstreamSignal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
    client.abort()
  })
  await disconnected
  metadataMode = 'success'
  await code(await fetch(origin + source(`https://bilibili.com/video/${bvid}?p=3`)), 400, 'BAD_CID')
  await code(await sameUpload(binary, importPath, { headers: { 'content-type': headers['content-type'] } }), 403, 'VIDEO_AUTH_REQUIRED')
  await code(await sameUpload(binary, importPath, { headers: { ...headers, origin: 'http://example.org' } }), 403, 'BAD_ORIGIN')
  await code(await sameUpload(binary, importPath, { headers: { ...headers, 'content-type': 'application/json' } }), 415, 'VIDEO_UPLOAD_TYPE')
  await code(await sameUpload(binary, importPath + '&cid=9001'), 400, 'BAD_CID')
  await code(await sameUpload(binary, importPath.replace('9002', '9002%2F..')), 400, 'BAD_CID')
  await code(await sameUpload(binary, importPath.replace(bvid, 'https%3A%2F%2Fexample.org')), 400, 'BAD_BVID')
  await code(await sameUpload(binary, importPath.replace('9002', '9003')), 400, 'BAD_CID')
  await code(await sameUpload(Buffer.from('/file/supplied/by/client.mp4')), 400, 'VIDEO_UPLOAD_INVALID')
  assert.equal(ffmpegRuns, 0)

  const declaredOversize = await new Promise((resolve, reject) => {
    const outgoing = request(origin + importPath, { method: 'POST', headers: { ...headers, 'content-length': VIDEO_UPLOAD_LIMIT + 1 } }, (res) => {
      let data = ''
      res.setEncoding('utf8').on('data', (chunk) => { data += chunk })
      res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(data) }))
    })
    outgoing.on('error', reject).end()
  })
  assert.equal(declaredOversize.status, 413)
  assert.equal(declaredOversize.error.code, 'VIDEO_UPLOAD_TOO_LARGE')
  // Exercise the streaming cap independently of Content-Length, reusing one chunk in RAM.
  const chunk = Buffer.alloc(1024 * 1024)
  const unknownLength = Readable.from(function* () { for (let n = 0; n <= VIDEO_UPLOAD_LIMIT / chunk.length; n++) yield chunk }())
  await assert.rejects(saveVideoUpload(unknownLength, join(dir, 'oversize.temp'), new AbortController().signal), { code: 'VIDEO_UPLOAD_TOO_LARGE' })
  await rm(join(dir, 'oversize.temp'))

  for (const [mode, status, error] of [
    ['unavailable', 503, 'FFMPEG_UNAVAILABLE'], ['failure', 422, 'VIDEO_EXTRACTION_FAILED'],
    ['garbage', 422, 'VIDEO_EXTRACTION_FAILED'], ['picture', 422, 'VIDEO_EXTRACTION_FAILED'],
    ['oversize', 413, 'VIDEO_AUDIO_TOO_LARGE'],
    ['timeout', 504, 'VIDEO_EXTRACTION_TIMEOUT'],
  ]) {
    ffmpegMode = mode
    await code(await sameUpload(), status, error)
    assert.deepEqual(await readdir(join(dir, VIDEO_IMPORT_SCRATCH)), [])
    assert.equal((await mediaCache.stats()).songs, 0)
  }
  ffmpegMode = 'success'
  audioSeconds = 45
  await code(await sameUpload(), 422, 'VIDEO_DURATION_MISMATCH')
  audioSeconds = 2
  const imported = await (await sameUpload()).json()
  assert.equal(imported.ok, true, JSON.stringify(imported))
  assert.match(imported.track.path, /^bilibili-import:[0-9a-f]{32}$/)
  assert.equal(imported.track.title, 'Video · Second')
  assert.equal(imported.track.artist, 'Uploader')
  assert.ok(imported.track.durationSec >= 2 && imported.track.durationSec < 3)
  const runs = ffmpegRuns
  assert.deepEqual(await (await sameUpload()).json(), imported)
  assert.equal(ffmpegRuns, runs, 'identical uploads reuse the existing cached audio')
  assert.equal((await mediaCache.stats()).songs, 1)
  const trackStream = '/music/stream?path=' + encodeURIComponent(imported.track.path)
  const range = await fetch(origin + trackStream, { headers: { range: 'bytes=3-9' } })
  assert.equal(range.status, 206)
  assert.equal(range.headers.get('content-type'), 'audio/mpeg')
  assert.equal(range.headers.get('content-range'), `bytes 3-9/${mp3.length}`)
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), mp3.subarray(3, 10))
  const head = await fetch(origin + trackStream, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(Number(head.headers.get('content-length')), mp3.length)
  await code(await fetch(origin + '/music/stream?path=bilibili-import%3A..%2Fsecrets'), 404, 'NOT_FOUND')
  await jsonPost('/music/state', { queue: [imported.track], index: 0 })
  const restored = (await (await fetch(origin + '/music/state')).json()).state.queue[0]
  assert.equal(restored.path, imported.track.path)
  assert.equal(restored.durationSec, imported.track.durationSec)
  assert.ok((await inspectData(dir)).categories.some((item) => item.id === 'cache' && item.bytes >= mp3.length))

  ffmpegMode = 'wait'
  stopExtraction = new Promise((resolve) => { extractionStarted = resolve })
  const racing = sameUpload(Buffer.concat([binary, Buffer.from([0])]))
  await stopExtraction
  await code(await sameUpload(), 409, 'VIDEO_IMPORT_BUSY')
  const cleared = await (await jsonPost('/music/data/clear', { confirm: 'clear-all' })).json()
  assert.equal(cleared.ok, true)
  assert.ok(cleared.removed.includes(VIDEO_IMPORT_SCRATCH))
  await code(await racing, 409, 'VIDEO_IMPORT_CLEARED')
  await code(await fetch(origin + trackStream), 404, 'NOT_FOUND')
  assert.equal((await mediaCache.entries(VIDEO_IMPORT_PROVIDER)).length, 0)
  assert.equal((await (await fetch(origin + '/music/state')).json()).state, null)

  ffmpegMode = 'success'
  metadataMode = 'fallback'
  const fallbackImport = await sameUpload()
  assert.equal(fallbackImport.status, 200)
  assert.equal((await fallbackImport.json()).track.path, imported.track.path, 'fallback retains the same audio identity')
  assert.equal((await jsonPost('/music/online/cache', { category: 'audio' })).status, 200)
  await code(await fetch(origin + trackStream), 404, 'NOT_FOUND')
  assert.equal((await sameUpload()).status, 200)
  const category = await (await jsonPost('/music/data/clear', { category: 'cache' })).json()
  assert.ok(category.removed.includes('cache') && category.removed.includes(VIDEO_IMPORT_SCRATCH))
  await code(await fetch(origin + trackStream), 404, 'NOT_FOUND')

  metadataMode = 'success'
  const dashPath = importPath.replace('/import', '/dash')
  const dash = (path = dashPath, opts = {}) => fetch(origin + path, { method: 'POST', headers: { 'x-music-video-authorized': '1' }, ...opts })
  const beforeDash = fetches
  await code(await dash(dashPath, { headers: {} }), 403, 'VIDEO_AUTH_REQUIRED')
  await code(await dash(dashPath, { headers: { 'x-music-video-authorized': '1', origin: 'http://example.org' } }), 403, 'BAD_ORIGIN')
  await code(await dash(dashPath, { body: 'unexpected body' }), 400, 'VIDEO_UPLOAD_INVALID')
  await code(await dash(dashPath + '&cid=9001'), 400, 'BAD_CID')
  await code(await dash(dashPath.replace(bvid, 'invalid')), 400, 'BAD_BVID')
  assert.equal(fetches, beforeDash)
  await code(await dash(dashPath.replace('9002', '9003')), 400, 'BAD_CID')
  assert.equal(dashRequests.length, 0, 'never request playurl for an unvalidated CID')

  const beforeUnsafe = ffmpegRuns
  for (const mode of [
    'api-redirect', 'refusal', 'preview', 'no-audio', 'metadata-limit',
    'https://127.0.0.1/private', 'https://[::1]/private', `http://${dashHost}/a.m4s`, `https://${dashHost}.example.org/a.m4s`,
    `https://user@${dashHost}/a.m4s`, `https://${dashHost}:443/a.m4s`, `https://${dashHost}/a.m4s#fragment`,
    'https://unobserved.bilivideo.com/a.m4s',
  ]) {
    dashMode = mode
    const before = dashRequests.length
    await code(await dash(), 502, 'VIDEO_DASH_UNAVAILABLE')
    assert.equal(dashRequests.length, before + 1, `never request media for ${mode}`)
  }
  for (const mode of ['cdn-redirect', 'partial', 'range-200', 'declared-limit', 'wrong-type', 'encoded', 'truncation', 'broken-box', 'video-box', 'stream-limit']) {
    dashMode = mode
    await code(await dash(), 502, 'VIDEO_DASH_DOWNLOAD_FAILED')
    assert.deepEqual(await readdir(join(dir, VIDEO_IMPORT_SCRATCH)), [])
  }
  dashMode = 'cdn-refusal'
  await code(await dash(), 502, 'VIDEO_DASH_UNAVAILABLE')
  assert.equal(ffmpegRuns, beforeUnsafe, 'invalid inputs never reach FFmpeg')
  assert.ok(dashRequests.every(({ url, headers }) => url !== '/never' && headers.cookie === undefined && headers.authorization === undefined && headers.range === undefined))
  assert.ok(dashRequests.filter(({ url }) => url.startsWith('/high.m4s')).every(({ headers }) => headers.referer === 'https://www.bilibili.com/'))

  dashMode = 'success'
  ffmpegMode = 'failure'
  await code(await dash(), 502, 'VIDEO_DASH_DOWNLOAD_FAILED')
  assert.deepEqual(await readdir(join(dir, VIDEO_IMPORT_SCRATCH)), [])
  ffmpegMode = 'unavailable'
  await code(await dash(), 503, 'FFMPEG_UNAVAILABLE')
  ffmpegMode = 'success'
  dashMode = 'backup'
  const dashResponse = await dash()
  assert.equal(dashResponse.status, 200)
  const dashTrack = await dashResponse.json()
  assert.equal(dashTrack.ok, true)
  assert.equal(dashTrack.track.cid, '9002')
  const dashRuns = ffmpegRuns
  assert.deepEqual(await (await sameUpload(audio)).json(), dashTrack, 'same bytes/CID share local import identity across both paths')
  assert.equal(ffmpegRuns, dashRuns)
  assert.equal((await mediaCache.stats()).songs, 1)
  const dashStream = '/music/stream?path=' + encodeURIComponent(dashTrack.track.path)
  const dashRange = await fetch(origin + dashStream, { headers: { range: 'bytes=3-9' } })
  assert.equal(dashRange.status, 206)
  assert.deepEqual(Buffer.from(await dashRange.arrayBuffer()), mp3.subarray(3, 10))

  dashMode = 'wait'
  const started = new Promise((resolve) => { upstreamOpened = resolve })
  const aborted = new Promise((resolve) => { upstreamClosed = resolve })
  const downloading = dash()
  await started
  await code(await sameUpload(), 409, 'VIDEO_IMPORT_BUSY')
  await code(await dash(), 409, 'VIDEO_IMPORT_BUSY')
  const dashClear = await (await jsonPost('/music/data/clear', { category: 'cache' })).json()
  await code(await downloading, 409, 'VIDEO_IMPORT_CLEARED')
  await aborted
  assert.ok(dashClear.removed.includes(VIDEO_IMPORT_SCRATCH) && dashClear.removed.includes('cache'))
  await code(await fetch(origin + dashStream), 404, 'NOT_FOUND')
} finally {
  await new Promise((resolve) => server.close(resolve))
  await new Promise((resolve) => upstream.close(resolve))
  await rm(dir, { force: true, recursive: true })
}
