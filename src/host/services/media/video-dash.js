import { lookup } from 'node:dns'
import { open } from 'node:fs/promises'
import { get } from 'node:https'
import { BlockList } from 'node:net'
import { Readable } from 'node:stream'
import { saveVideoUpload, VideoImportError, VIDEO_UPLOAD_LIMIT } from './video-link.js'

// Exact HTTPS hostnames observed in public Bilibili playurl metadata. Unknown
// edges (including peer delivery domains) fail closed; never follow redirects.
const CDN_HOSTS = new Set([
  'cn-sh-fx-01-01.bilivideo.com', 'cn-sh-fx-01-02.bilivideo.com',
  'upos-sz-estgoss.bilivideo.com', 'upos-sz-mirrorhw.bilivideo.com',
  'upos-sz-mirrorcoso1.bilivideo.com', 'upos-sz-mirrorcos.bilivideo.com',
])
const MAX_PLAYURL_BYTES = 512 * 1024
const unavailable = () => new VideoImportError(502, 'VIDEO_DASH_UNAVAILABLE', 'Bilibili 未提供可用的独立音轨')
const failed = () => new VideoImportError(502, 'VIDEO_DASH_DOWNLOAD_FAILED', 'Bilibili 音轨未能完整下载或验证')

function cdnUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 8192 || /[\s\\\x00-\x1f\x7f]/.test(raw)) return null
  const match = /^https:\/\/([a-z0-9.-]+)\/[^#]+$/.exec(raw)
  return match && CDN_HOSTS.has(match[1]) ? new URL(raw) : null
}

// Filter the actual addresses returned to the TLS connection, not a separate
// DNS preflight that could resolve differently before the socket is opened.
const blocked = new BlockList()
for (const [network, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
  blocked.addSubnet(network, bits, 'ipv4')
}
blocked.addSubnet('2001:db8::', 32, 'ipv6')
blocked.addSubnet('2002::', 16, 'ipv6')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function publicLookup(host, options, done) {
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return done(error)
    if (!addresses.length || addresses.some(({ address, family }) => family === 4
      ? blocked.check(address, 'ipv4')
      : !globalV6.check(address, 'ipv6') || blocked.check(address, 'ipv6'))) {
      return done(new Error('Non-public Bilibili CDN address'))
    }
    if (options.all) return done(null, addresses)
    done(null, addresses[0].address, addresses[0].family)
  })
}

function getCdn(url, { headers, signal }) {
  // TLS retains the original hostname for certificate verification and SNI.
  // A fresh socket ensures the public-address lookup applies to this request.
  return new Promise((resolve, reject) => {
    get(url, { agent: false, lookup: publicLookup, headers, signal }, (res) => {
      try {
        resolve({ status: res.statusCode, headers: new Headers(res.headersDistinct), body: Readable.toWeb(res) })
      } catch (error) {
        res.destroy()
        reject(error)
      }
    }).once('error', reject)
  })
}

async function findAudio(bvid, cid, fetcher, signal) {
  const url = new URL('https://api.bilibili.com/x/player/playurl')
  url.search = new URLSearchParams({ bvid, cid, fnval: '16' })
  try {
    const response = await fetcher(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', headers: { accept: 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    })
    if (response.status !== 200 || response.redirected || !response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel()
      throw unavailable()
    }
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > MAX_PLAYURL_BYTES) throw unavailable()
      chunks.push(chunk)
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const audio = result?.data?.dash?.audio
    if (result?.code !== 0 || result.data?.is_preview || !Array.isArray(audio)) throw unavailable()
    let selected
    for (const entry of audio) {
      if ((entry?.mimeType ?? entry?.mime_type) !== 'audio/mp4' || !Number.isSafeInteger(entry.bandwidth) || entry.bandwidth <= 0) continue
      if (!selected || entry.bandwidth > selected.bandwidth) selected = entry
    }
    if (!selected) throw unavailable()
    const backups = selected.backupUrl ?? selected.backup_url
    for (const raw of [selected.baseUrl ?? selected.base_url, ...(Array.isArray(backups) ? backups : [])]) {
      const candidate = cdnUrl(raw)
      if (candidate) return candidate
    }
    throw unavailable()
  } catch {
    if (signal.aborted) throw signal.reason
    throw unavailable()
  }
}

// Verify complete top-level box framing and audio-only movie tracks before
// conversion. FFmpeg separately decodes the audio and checks packet integrity.
async function validateAudioMp4(file, expectedLength, signal) {
  const handle = await open(file, 'r')
  try {
    const { size } = await handle.stat()
    if (expectedLength !== null && size !== expectedLength) throw failed()
    const header = Buffer.alloc(16)
    let boxes = 0
    async function scan(start, end, visit) {
      for (let pos = start; pos < end;) {
        signal.throwIfAborted()
        if (++boxes > 32768 || end - pos < 8) throw failed()
        const { bytesRead } = await handle.read(header, 0, Math.min(header.length, end - pos), pos)
        if (bytesRead < 8) throw failed()
        const narrow = header.readUInt32BE(0)
        const width = narrow === 1 ? 16 : 8
        if (bytesRead < width) throw failed()
        const length = narrow === 1 ? header.readBigUInt64BE(8) : BigInt(narrow)
        if (length < BigInt(width) || length > BigInt(end - pos)) throw failed()
        const next = pos + Number(length)
        await visit(header.toString('latin1', 4, 8), pos + width, next, pos)
        pos = next
      }
    }
    let foundTracks = false
    let foundMedia = false
    await scan(0, size, async (type, start, end, pos) => {
      if (pos === 0 && type !== 'ftyp') throw failed()
      if (type === 'mdat' && end > start) foundMedia = true
      if (type !== 'moov') return
      if (foundTracks) throw failed()
      await scan(start, end, async (box, from, to) => {
        if (box !== 'trak') return
        let hasHandler = false
        await scan(from, to, async (child, mediaStart, mediaEnd) => {
          if (child !== 'mdia') return
          await scan(mediaStart, mediaEnd, async (field, payload, fieldEnd) => {
            if (field !== 'hdlr') return
            if (hasHandler || fieldEnd - payload < 12) throw failed()
            const { bytesRead } = await handle.read(header, 0, 4, payload + 8)
            if (bytesRead !== 4 || header.toString('latin1', 0, 4) !== 'soun') throw failed()
            hasHandler = true
          })
        })
        if (!hasHandler) throw failed()
        foundTracks = true
      })
      if (!foundTracks) throw failed()
    })
    if (!foundTracks || !foundMedia) throw failed()
  } finally {
    await handle.close()
  }
}

export async function saveDashAudio(bvid, cid, file, { fetcher, signal }) {
  const url = await findAudio(bvid, cid, fetcher ?? globalThis.fetch, signal)
  const stop = AbortSignal.any([signal, AbortSignal.timeout(60_000)])
  let source
  try {
    const response = await (fetcher ?? getCdn)(url, {
      method: 'GET', credentials: 'omit', redirect: 'error', signal: stop,
      headers: { accept: 'audio/mp4, application/octet-stream', 'accept-encoding': 'identity', referer: 'https://www.bilibili.com/' },
    })
    const headers = response.headers
    const declared = headers.get('content-length')
    const length = declared === null ? null : Number(declared)
    const type = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
    const encoding = headers.get('content-encoding')?.trim().toLowerCase()
    if ([401, 403, 412, 429, 451].includes(response.status)) {
      await response.body?.cancel()
      throw unavailable()
    }
    if (response.status !== 200 || response.redirected || !response.body || headers.has('content-range')
      || !['audio/mp4', 'application/octet-stream'].includes(type) || (encoding !== undefined && encoding !== 'identity')
      || (declared !== null && (!/^\d+$/.test(declared) || length <= 0 || length > VIDEO_UPLOAD_LIMIT))) {
      await response.body?.cancel()
      throw failed()
    }
    source = Readable.fromWeb(response.body)
    const digest = await saveVideoUpload(source, file, stop)
    await validateAudioMp4(file, length, stop)
    stop.throwIfAborted()
    return digest
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (error?.code === 'VIDEO_DASH_UNAVAILABLE') throw error
    throw failed()
  } finally {
    source?.destroy()
  }
}
