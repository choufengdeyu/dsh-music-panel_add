import { parseBuffer } from 'music-metadata'
import { assertPublicHttpUrl } from '../../http/url-safety.js'

// Only the registered, built-in platform play APIs. Never send an origin account's
// credentials or the user's query to an anonymous web index / unrelated server.
const PLATFORMS = ['kugouLite', 'netease', 'qq', 'bodian', 'qishui']
const MAX_BYTES = 24 * 1024 * 1024
const BUDGET_MS = 6500

function text(value) {
  return typeof value === 'string' ? value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase() : ''
}

function identity(song) {
  const title = text(song?.title)
  const artist = text(song?.artist)
  const album = text(song?.album)
  const durationSec = Number(song?.durationMs) / 1000 || Number(song?.durationSec)
  if (!title || !artist || !album || title.length > 200 || artist.length > 200 || album.length > 200 ||
      !Number.isFinite(durationSec) || durationSec <= 0) return null
  return { title, artist, album, durationSec }
}

function sameVersion(a, b) {
  return b !== null && a.title === b.title && a.artist === b.artist && a.album === b.album &&
    Math.abs(a.durationSec - b.durationSec) <= 2
}

// Play the exact bytes verified here, not a later re-resolution of the same candidate ID.
// Missing duration, an incomplete download, unsupported codecs or a tagged preview all fail closed.
async function completeAudio(stream, durationSec, headers, signal) {
  if (!stream?.url || stream.preview === true || Number(stream.clipStartMs) > 0) return null
  const url = await assertPublicHttpUrl(stream.url)
  const response = await fetch(url.href, {
    headers,
    signal,
    redirect: 'error',
    credentials: 'omit',
  })
  const length = Number(response.headers.get('content-length'))
  if (response.status !== 200 || response.body === null || length > MAX_BYTES) {
    if (response.body) void response.body.cancel().catch(() => {})
    return null
  }
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BYTES) return null
      chunks.push(value)
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  if (size === 0 || (length > 0 && length !== size)) return null
  const bytes = Buffer.concat(chunks, size)
  // The parser can trust a WAV header's advertised sample count; don't accept a truncated RIFF.
  if (bytes.length >= 8 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) + 8 > size) return null
  const { format } = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true })
  const tolerance = Math.min(2, Math.max(0.75, durationSec * 0.02))
  if (!Number.isFinite(format.duration) || Math.abs(format.duration - durationSec) > tolerance ||
      !Number.isFinite(format.bitrate) || format.bitrate <= 0) return null
  const container = format.container
  const mime = container === 'MPEG' ? 'audio/mpeg'
    : container === 'FLAC' ? 'audio/flac'
    : container === 'WAVE' ? 'audio/wav'
    : container === 'Ogg' ? 'audio/ogg'
    : container?.includes('M4A') || container?.includes('isom') || container?.includes('mp42') ? 'audio/mp4'
    : null
  return mime === null ? null : { bytes, mime }
}

export async function findPreviewReplacement({ provider, song, quality, omni, contextFor, headersFor, signal }) {
  const original = identity(song)
  if (original === null || !PLATFORMS.includes(provider)) return null
  const candidates = omni.summaries().filter((entry) => entry.kind === 'online' && entry.id !== provider &&
    PLATFORMS.includes(entry.id) && entry.capabilities?.search === true && entry.capabilities?.playback === true)
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  const timer = setTimeout(abort, BUDGET_MS)
  try {
    return await new Promise((resolve) => {
      const deadline = () => resolve(null)
      if (controller.signal.aborted || candidates.length === 0) return deadline()
      controller.signal.addEventListener('abort', deadline, { once: true })
      let pending = candidates.length
      // Search concurrently; at most one bounded media download per replacement request.
      let verify = Promise.resolve()
      let found = false
      for (const source of candidates) {
        void (async () => {
          const ctx = await contextFor(source.id)
          if (controller.signal.aborted) return
          const page = await omni.searchPage(source.id, `${song.title.trim()} ${song.artist.trim()}`, ctx, 1)
          const matches = new Set((page?.results ?? []).filter((hit) => hit?.id && hit.isVideo !== true && !hit.variant &&
            sameVersion(original, identity(hit))).map((hit) => hit.id))
          if (matches.size !== 1) return
          const stream = await omni.stream(source.id, matches.values().next().value, ctx, quality)
          if (controller.signal.aborted || found) return
          verify = verify.then(async () => {
            if (found || controller.signal.aborted) return
            const audio = await completeAudio(stream, original.durationSec, headersFor(source.id), controller.signal)
            if (audio !== null && !controller.signal.aborted) {
              found = true
              resolve(audio)
            }
          }).catch(() => {})
          await verify
        })().catch(() => {}).finally(() => {
          if (--pending === 0) deadline()
        })
      }
    })
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    abort()
  }
}
