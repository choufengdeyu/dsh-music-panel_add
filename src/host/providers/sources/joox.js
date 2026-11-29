/**
 * JOOX source, reached through the public GD aggregation gateway.
 *
 * AlgerMusicPlayer's gdmusic.ts lists joox | tidal | netease through
 * `music-api.gdstudio.xyz/api.php`. Runtime probes on 2026-11-29 (this Host's
 * Node/fetch, ASCII and Chinese queries):
 *   - joox: search/url/lyric/pic all answered 200 with the browser UA and a
 *     `https://music.gdstudio.xyz/` Referer; the CDN returned a Range 206 with
 *     a full-length Content-Range (not a preview clip).
 *   - netease: 403 Cloudflare challenge; tidal: 400 "source not supported".
 * So only joox is wired here. The gateway is intermittently challenged (first
 * request often 403), hence a bounded retry. Every request is anonymous: no
 * cookies, no redirects, short timeouts, and audio URLs are pinned to the JOOX
 * CDN host before the route is allowed to fetch them.
 *
 * This is a self-authored source, not a Folia mirror — AlgerMusicPlayer is not
 * an upstream of this plugin's `folia/` tree.
 *
 * @module dsh-music-panel/sources/joox
 */

import { capabilities } from '../../services/core/contract.js'
import { MusicError } from '../../services/core/errors.js'
import { isOnlineFreeAudioType, sniffOnlineFreeAudio } from './online-free.js'

export const JOOX_ID = 'joox'

const GD_API = 'https://music-api.gdstudio.xyz/api.php'
const GD_HEADERS = {
  Accept: 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
  Referer: 'https://music.gdstudio.xyz/',
}
const GD_TIMEOUT_MS = 6000
const GD_RETRIES = 4
const GD_BACKOFF_MS = 350
const SEARCH_LIMIT = 30

// GD/JOOX ids are base64-like opaque strings, not the numeric NetEase ids used
// by online-free.js. Keep them verbatim (they are only used as query values on
// the fixed GD endpoint, never interpolated into an arbitrary URL host).
const ID_PATTERN = /^[\w+/=-]{1,128}$/

/** Audio CDN host only — not JOOX's general web domain. */
const JOOX_AUDIO_HOST = /^hk\.stream\.music\.joox\.com$/

export function isAllowedJooxAudioUrl(raw) {
  if (typeof raw !== 'string' || !/^https:\/\//i.test(raw) || /[\s\\]/.test(raw)) return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false
    return JOOX_AUDIO_HOST.test(url.hostname)
  } catch {
    return false
  }
}

const text = (value) => typeof value === 'string' ? value : ''

function jooxId(value) {
  if (typeof value !== 'string') return ''
  return ID_PATTERN.test(value) ? value : ''
}

function requireJooxId(value) {
  const id = jooxId(value)
  if (id === '') throw new MusicError('Joox: invalid song ID', { code: 'invalid-response' })
  return id
}

function mapSong(row) {
  const id = jooxId(row?.id ?? row?.url_id)
  const title = text(row?.name).trim()
  if (!id || !title) return null
  const artistsDetail = (Array.isArray(row.artist) ? row.artist : []).flatMap((artist) => {
    const name = text(artist).trim()
    // GD artist names have no stable catalog id; `ref:false` stops detail links.
    return name ? [{ id: '', name, ref: false }] : []
  })
  const album = text(row.album).trim()
  const durationMs = Number.isSafeInteger(row.duration) && row.duration > 0 ? row.duration : 0
  return {
    provider: JOOX_ID,
    id,
    title,
    artist: artistsDetail.map(({ name }) => name).join(' / '),
    artistsDetail,
    album,
    albumId: '',
    // image.joox.com is outside the plugin's cover proxy allowlist; don't ship
    // a URL the client cannot fetch.
    coverUrl: '',
    albumDetail: { id: '', name: album, coverUrl: '', ref: false },
    durationMs,
    durationSec: Math.round(durationMs / 1000),
    qualityHint: '',
    availableQualities: [],
  }
}

function delay(ms, deadline) {
  return new Promise((resolve) => {
    if (deadline?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    if (deadline !== undefined && !deadline.aborted) {
      deadline.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    }
  })
}

export function createJooxSource({ fetchFn = (...args) => globalThis.fetch(...args) } = {}) {
  /** Anonymous, redirect-free JSON call to the fixed GD endpoint, with retry. */
  async function gd(params, deadline) {
    const url = new URL(GD_API)
    url.search = new URLSearchParams(params).toString()
    let lastError = null
    for (let attempt = 0; attempt < GD_RETRIES; attempt += 1) {
      if (deadline?.aborted) break
      const signal = deadline === undefined
        ? AbortSignal.timeout(GD_TIMEOUT_MS)
        : AbortSignal.any([AbortSignal.timeout(GD_TIMEOUT_MS), deadline])
      let response
      try {
        response = await fetchFn(url.href, {
          headers: GD_HEADERS,
          signal,
          credentials: 'omit',
          redirect: 'error',
        })
      } catch (error) {
        lastError = error
        await delay(GD_BACKOFF_MS * (attempt + 1), deadline)
        continue
      }
      if (!response.ok) {
        if (response.body !== null) void response.body.cancel().catch(() => {})
        lastError = new MusicError(`Joox: GD gateway returned HTTP ${response.status}`, { status: response.status })
        await delay(GD_BACKOFF_MS * (attempt + 1), deadline)
        continue
      }
      let body
      try {
        body = await response.text()
      } catch (error) {
        lastError = error
        await delay(GD_BACKOFF_MS * (attempt + 1), deadline)
        continue
      }
      // Cloudflare serves a challenge HTML with a 200 status; it is not JSON.
      if (/Just a moment|cf-challenge|Checking your browser/i.test(body)) {
        lastError = new MusicError('Joox: GD gateway challenge', { status: 403, code: 'invalid-response' })
        await delay(GD_BACKOFF_MS * (attempt + 1), deadline)
        continue
      }
      try {
        return JSON.parse(body)
      } catch {
        lastError = new MusicError('Joox: invalid GD gateway response', { code: 'invalid-response' })
        await delay(GD_BACKOFF_MS * (attempt + 1), deadline)
      }
    }
    throw lastError ?? new MusicError('Joox: GD gateway failed', { code: 'invalid-response' })
  }

  /** Read the first bytes only. A signature is not evidence of full duration. */
  async function probeAudio(url, deadline) {
    if (!isAllowedJooxAudioUrl(url)) return null
    const probe = await fetchFn(url, {
      headers: { Range: 'bytes=0-31' },
      signal: AbortSignal.any([AbortSignal.timeout(5000), deadline]),
      credentials: 'omit',
      redirect: 'error',
    })
    if ((probe.status !== 200 && probe.status !== 206) || probe.redirected ||
        !isOnlineFreeAudioType(probe.headers.get('content-type')) || probe.body === null) {
      if (probe.body !== null) void probe.body.cancel().catch(() => {})
      return null
    }
    const reader = probe.body.getReader()
    try {
      const head = Buffer.alloc(16)
      let size = 0
      while (size < head.length) {
        const { done, value } = await reader.read()
        if (done) break
        const piece = value.subarray(0, head.length - size)
        head.set(piece, size)
        size += piece.length
      }
      const mime = sniffOnlineFreeAudio(head.subarray(0, size))
      return mime ? { url, mime } : null
    } finally {
      void reader.cancel().catch(() => {})
    }
  }

  async function searchPage(query, _ctx, page = 1) {
    const pageNumber = Math.max(1, Math.min(10000, Math.floor(Number(page) || 1)))
    const rows = await gd({ types: 'search', source: 'joox', name: query, count: SEARCH_LIMIT, pages: pageNumber })
    const list = Array.isArray(rows) ? rows : []
    const results = list.map(mapSong).filter(Boolean)
    return {
      results,
      total: results.length,
      page: pageNumber,
      hasMore: list.length === SEARCH_LIMIT,
    }
  }

  async function stream(rawId) {
    const id = requireJooxId(rawId)
    const deadline = AbortSignal.timeout(15000)
    const result = await gd({ types: 'url', source: 'joox', id, br: '320' }, deadline)
    if (typeof result?.url !== 'string' || result.url === '') {
      throw new MusicError('Joox: no audio link was found', { code: 'not-playable' })
    }
    const probe = await probeAudio(result.url, deadline)
    if (probe === null) throw new MusicError('Joox: audio link was rejected', { code: 'not-playable' })
    // The CDN's Content-Range reported the full file, so this is a complete
    // stream, not a preview fragment.
    return { ...probe, preview: false, clipStartMs: 0 }
  }

  async function lyric(rawId) {
    const id = requireJooxId(rawId)
    const result = await gd({ types: 'lyric', source: 'joox', id })
    return { lrc: text(result?.lyric), translation: '', romaji: '' }
  }

  return {
    id: JOOX_ID,
    kind: 'online',
    displayName: 'JOOX (GD)',
    capabilities: capabilities({ search: true, playback: true, lyrics: true }),
    requiresAccount: false,
    loginMethods: [],
    qualityLevels: [],
    searchPage,
    async search(query, page, ctx) {
      const { results, ...paging } = await searchPage(query, ctx, page)
      return { songs: results, ...paging }
    },
    stream,
    lyric,
  }
}
