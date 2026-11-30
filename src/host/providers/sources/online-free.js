import { capabilities } from '../../services/core/contract.js'
import { MusicError } from '../../services/core/errors.js'

const NETEASE = 'https://music.163.com'

export const ONLINE_FREE_ID = 'onlineFree'

const HOT_SEARCH_LIMIT = 10
const HOT_SEARCH_WORD_LIMIT = 40

// AlgerMusicPlayer's search landing page shows a public hot-word list. Probe on
// 2026-11-29: /api/search/hot?type=1 is the only anonymous JSON form that works;
// /search/hot and /api/search/hot/detail are HTML/404. Keep it read-only: no
// cookies, no redirects, short timeout, and only the word text is consumed.
export async function hotSearchWords({ fetchFn = (...args) => globalThis.fetch(...args) } = {}) {
  const url = new URL('https://music.163.com/api/search/hot')
  url.searchParams.set('type', '1')
  const response = await fetchFn(url.href, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(5000),
    credentials: 'omit',
    redirect: 'error',
  })
  if (!response.ok) {
    if (response.body !== null) void response.body.cancel().catch(() => {})
    throw new MusicError('Online Free: hot search returned HTTP ' + response.status, { status: response.status })
  }
  const body = await response.json()
  if (body?.code !== 200 || !Array.isArray(body.result?.hots)) {
    throw new MusicError('Online Free: invalid hot search response', { code: 'invalid-response' })
  }
  const words = []
  const seen = new Set()
  for (const row of body.result.hots) {
    const word = String(row?.first ?? '').trim().slice(0, HOT_SEARCH_WORD_LIMIT)
    if (word === '' || seen.has(word)) continue
    seen.add(word)
    words.push({ word })
    if (words.length === HOT_SEARCH_LIMIT) break
  }
  return words
}

const GD_API = 'https://music-api.gdstudio.xyz/api.php'
// AlgerMusicPlayer @ fa56d0a1a22408e3ac635f451f3c0bea71171a1e: src/renderer/api/gdmusic.ts
const GD_SOURCES = ['joox', 'tidal', 'netease']
const SEARCH_LIMIT = 30
const HOT_CHART_ID = '3778678'
const HOT_CHART_LIMIT = 30
const DISCOVER_SONG_LIMIT = 12
const DISCOVER_PLAYLIST_LIMIT = 6
const PLAYLIST_PAGE_LIMIT = 100
export const ONLINE_FREE_BATCH_COUNT = 4

const audioHosts = {
  netease: /^m(?:\d{1,3}c?)?\.music\.126\.net$/,
  joox: /^hk\.stream\.music\.joox\.com$/,
  tidal: /^(?:sp-ad-cf|sp-pr-fa|amz-pr-fa)\.audio\.tidal\.com$/,
}

/** These are audio CDN hosts only, not the providers' general domains. */
export function isAllowedOnlineFreeAudioUrl(raw, source) {
  if (typeof raw !== 'string' || !/^https:\/\//i.test(raw) || /[\s\\]/.test(raw)) return false
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false
    const patterns = source === undefined ? Object.values(audioHosts) : [audioHosts[source]]
    return patterns.some((pattern) => pattern?.test(url.hostname) === true)
  } catch {
    return false
  }
}

export function isOnlineFreeAudioType(value) {
  const mime = (value ?? '').split(';', 1)[0].trim().toLowerCase()
  return mime === '' || mime === 'application/octet-stream' || mime.startsWith('audio/')
}

export function sniffOnlineFreeAudio(bytes) {
  const head = Buffer.from(bytes ?? []).subarray(0, 16)
  const tag = head.toString('ascii', 0, 4)
  if (tag === 'fLaC') return 'audio/flac'
  if (tag === 'OggS') return 'audio/ogg'
  if (tag === 'RIFF' && head.toString('ascii', 8, 12) === 'WAVE') return 'audio/wav'
  if (head.toString('ascii', 0, 3) === 'ID3') return 'audio/mpeg'
  if (head.toString('ascii', 4, 8) === 'ftyp') return 'audio/mp4'
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'audio/mpeg'
  return null
}

function songId(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return ''
  const id = String(value)
  return /^[1-9]\d{0,19}$/.test(id) ? id : ''
}

function requireSongId(value) {
  const id = songId(value)
  if (id === '') throw new MusicError('Online Free: invalid NetEase song ID', { code: 'invalid-response' })
  return id
}

const text = (value) => typeof value === 'string' ? value : ''

function mapSong(row) {
  const id = songId(row?.id)
  const title = text(row?.name).trim()
  if (!id || !title) return null
  const artistsDetail = (Array.isArray(row.artists) ? row.artists : []).flatMap((artist) => {
    const name = text(artist?.name).trim()
    // These identities cannot be used as catalog links under onlineFree.
    return name ? [{ id: songId(artist?.id), name, ref: false }] : []
  })
  const album = text(row.album?.name)
  const albumId = songId(row.album?.id)
  // Public search doesn't reliably supply artwork; don't proxy a catalog URL.
  const coverUrl = ''
  const durationMs = Number.isSafeInteger(row.duration) && row.duration > 0 ? row.duration : 0
  return {
    provider: ONLINE_FREE_ID, id, title, artist: artistsDetail.map(({ name }) => name).join(' / '),
    artistsDetail, album, albumId, coverUrl, albumDetail: { id: albumId, name: album, coverUrl, ref: false },
    durationMs, durationSec: Math.round(durationMs / 1000), qualityHint: '', availableQualities: [],
  }
}

// Preserve parenthesized version labels (live, cover, remix etc.). Unlike the
// upstream fuzzy matcher, neither missing artists nor partial names count.
const normalize = (value) => text(value).normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

function artistKeys(value) {
  const artists = (Array.isArray(value) ? value : [value]).map((artist) => normalize(artist?.name ?? artist))
  return artists.length > 0 && artists.every(Boolean) ? artists.sort() : []
}

export function createOnlineFreeSource({ fetchFn = (...args) => globalThis.fetch(...args) } = {}) {
  async function json(endpoint, params, deadline) {
    const url = new URL(endpoint)
    url.search = new URLSearchParams(params).toString()
    const timeout = AbortSignal.timeout(5000)
    const response = await fetchFn(url, {
      headers: { Accept: 'application/json' },
      signal: deadline === undefined ? timeout : AbortSignal.any([timeout, deadline]),
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      if (response.body !== null) void response.body.cancel().catch(() => {})
      throw new MusicError('Online Free: upstream returned HTTP ' + response.status, { status: response.status })
    }
    return response.json()
  }

  async function netease(path, params, deadline) {
    const result = await json(NETEASE + path, params, deadline)
    if (result?.code !== 200) throw new MusicError('Online Free: NetEase request failed', { code: 'invalid-response' })
    return result
  }

  async function probeAudio(url, source, deadline) {
    if (!isAllowedOnlineFreeAudioUrl(url, source)) return null
    // Probe only the beginning and cancel even when the CDN ignores Range. An
    // audio signature is not evidence of full duration or delivered quality.
    const probe = await fetchFn(url, {
      headers: { Range: 'bytes=0-31' },
      signal: AbortSignal.any([AbortSignal.timeout(5000), deadline]),
      credentials: 'omit',
      redirect: 'error',
    })
    if ((probe.status !== 200 && probe.status !== 206) || probe.redirected ||
        !isOnlineFreeAudioType(probe.headers.get('content-type')) || probe.body === null ||
        (probe.status === 206 && !/^bytes 0-\d+\/\d+$/i.test(probe.headers.get('content-range') ?? ''))) {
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

  async function gdUrl(source, id, br, deadline) {
    const result = await json(GD_API, { types: 'url', source, id, br }, deadline)
    const bitrate = Number(result?.br)
    if (!Number.isFinite(bitrate) || bitrate <= 0) return null
    return probeAudio(result.url, source, deadline)
  }

  async function neteaseGuestUrl(id, deadline) {
    const { data } = await netease('/api/song/enhance/player/url', { ids: `[${id}]`, br: 128000 }, deadline)
    const row = Array.isArray(data) ? data.find((item) => songId(item?.id) === id) : null
    if (row?.code !== 200 || row.freeTrialInfo || typeof row.url !== 'string') return null
    // This public endpoint still issues HTTP links for some CDNs. Only use the
    // HTTPS equivalent, and only if it passes the same NetEase CDN checks.
    return probeAudio(row.url.replace(/^http:\/\//i, 'https://'), 'netease', deadline)
  }

  async function searchPage(query, _ctx, page = 1) {
    const pageNumber = Math.max(1, Math.min(10000, Math.floor(Number(page) || 1)))
    const offset = (pageNumber - 1) * SEARCH_LIMIT
    const { result } = await netease('/api/search/get/web', { s: query, type: 1, limit: SEARCH_LIMIT, offset })
    const rows = Array.isArray(result?.songs) ? result.songs : []
    const total = Number.isSafeInteger(result?.songCount) && result.songCount >= 0 ? result.songCount : rows.length
    return { results: rows.map(mapSong).filter(Boolean), total, page: pageNumber, hasMore: rows.length > 0 && offset + rows.length < total }
  }

  async function stream(rawId) {
    const id = requireSongId(rawId)
    const deadline = AbortSignal.timeout(15000)
    // Reserve time for anonymous direct playback if third-party sources stall.
    const alternatives = AbortSignal.any([deadline, AbortSignal.timeout(10000)])
    // UnblockNeteaseMusic/server enhanced src/provider/pyncmd.js: same song ID,
    // same fixed GD endpoint, no need to run the interception proxy.
    const direct = await gdUrl('netease', id, 320, alternatives).catch(() => null)
    if (direct !== null) return direct

    // The stable ID is enough even after a restart: recover matching metadata
    // anonymously from NetEase, not from the client or a persistent sidecar.
    const detail = await netease('/api/song/detail/', { ids: `[${id}]` }, alternatives).catch(() => null)
    const expected = Array.isArray(detail?.songs) ? detail.songs.find((row) => songId(row?.id) === id) : null
    const expectedTitle = normalize(expected?.name)
    const expectedArtists = Array.isArray(expected?.artists) ? artistKeys(expected.artists) : []
    if (expectedTitle && expectedArtists.length > 0) {
      const query = [expected.name, ...expected.artists.map((artist) => artist.name)].join(' ').trim()
      for (const source of GD_SOURCES) {
        if (alternatives.aborted) break
        try {
          const rows = await json(GD_API, { types: 'search', source, name: query, count: 5, pages: 1 }, alternatives)
          if (!Array.isArray(rows)) continue
          const match = rows.find((row) => {
            if (normalize(row?.name) !== expectedTitle || (row.source && row.source !== source)) return false
            const artists = artistKeys(row.artist)
            return artists.length === expectedArtists.length && artists.every((name, i) => name === expectedArtists[i])
          })
          if (!match) continue
          const matchId = String(match.url_id ?? match.id ?? '')
          if (!/^[\w+/=-]{1,128}$/.test(matchId)) continue
          const result = await gdUrl(source, matchId, 999, alternatives)
          if (result !== null) return result
        } catch {
          // A bad/unsupported source response must not stop the next source.
        }
      }
    }
    const directGuest = await neteaseGuestUrl(id, deadline).catch(() => null)
    if (directGuest !== null) return directGuest
    if (deadline.aborted) throw new MusicError('Online Free: playback lookup timed out', { code: 'timeout' })
    throw new MusicError('Online Free: no audio link was found', { code: 'not-playable' })
  }

  return {
    id: ONLINE_FREE_ID,
    kind: 'online',
    displayName: 'Online Free',
    capabilities: capabilities({ search: true, playback: true, lyrics: true, recommendations: true, playlistSongs: true }),
    requiresAccount: false,
    loginMethods: [],
    qualityLevels: [],
    searchPage,
    async dailySongs(_ctx, batch = 0) {
      // The anonymous feed ignores offset and can move songs when limit changes.
      // Read the same bounded window for every batch before slicing unique IDs.
      const limit = DISCOVER_SONG_LIMIT * ONLINE_FREE_BATCH_COUNT
      const start = batch * DISCOVER_SONG_LIMIT
      const body = await netease('/api/personalized/newsong', { limit })
      if (!Array.isArray(body.result)) {
        throw new MusicError('Online Free: invalid new-song response', { code: 'invalid-response' })
      }
      const songs = new Map()
      for (const entry of body.result.slice(0, limit)) {
        const song = entry?.song && mapSong(entry.song)
        if (song && !songs.has(song.id)) songs.set(song.id, song)
      }
      return [...songs.values()].slice(start, start + DISCOVER_SONG_LIMIT)
    },
    async recommendedCollections(_ctx, size = DISCOVER_PLAYLIST_LIMIT, batch = 0) {
      const limit = Number.isSafeInteger(size) ? Math.max(1, Math.min(DISCOVER_PLAYLIST_LIMIT, size)) : DISCOVER_PLAYLIST_LIMIT
      const { playlists } = await netease('/api/playlist/list', { cat: '全部', order: 'hot', limit, offset: batch * limit })
      if (!Array.isArray(playlists)) {
        throw new MusicError('Online Free: invalid playlist list response', { code: 'invalid-response' })
      }
      const collections = new Map()
      for (const row of playlists) {
        const id = songId(row?.id)
        const name = text(row?.name).trim()
        if (!id || !name || row.privacy !== 0 || !Number.isSafeInteger(row.trackCount) || row.trackCount < 1 || collections.has(id)) continue
        const playCount = Number.isSafeInteger(row.playCount) && row.playCount >= 0 ? row.playCount : 0
        collections.set(id, { provider: ONLINE_FREE_ID, id, name, coverUrl: '', trackCount: row.trackCount, playCount, addable: false })
        if (collections.size === limit) break
      }
      return [...collections.values()]
    },
    async playlistSongsPage(rawId, _ctx, page) {
      // List cards and detail both use the native NetEase playlist ID.
      const id = songId(rawId)
      if (!id) throw new MusicError('Online Free: invalid playlist ID', { code: 'invalid-response' })
      const limit = Number.isSafeInteger(page?.limit) ? Math.max(1, Math.min(PLAYLIST_PAGE_LIMIT, page.limit)) : PLAYLIST_PAGE_LIMIT
      const offset = Number.isSafeInteger(page?.offset) ? Math.max(0, page.offset) : 0
      // v6 exposes ordered track IDs even when it expands only the first 10 song rows.
      const { playlist } = await netease('/api/v6/playlist/detail', { id, n: 1000, s: 0 })
      if (songId(playlist?.id) !== id || playlist.privacy !== 0 || !Array.isArray(playlist.trackIds)) {
        throw new MusicError('Online Free: invalid public playlist response', { code: 'invalid-response' })
      }
      const positions = playlist.trackIds.slice(offset, offset + limit)
      const ids = [...new Set(positions.map((row) => songId(row?.id)).filter(Boolean))]
      const nextOffset = offset + positions.length
      const songs = []
      if (ids.length > 0) {
        const body = await netease('/api/song/detail/', { ids: `[${ids.join(',')}]` })
        if (!Array.isArray(body.songs)) {
          throw new MusicError('Online Free: invalid playlist song response', { code: 'invalid-response' })
        }
        const rows = new Map(body.songs.map(mapSong).filter(Boolean).map((song) => [song.id, song]))
        for (const songId of ids) if (rows.has(songId)) songs.push(rows.get(songId))
      }
      return {
        name: text(playlist.name).trim(), cover: '', trackCount: playlist.trackIds.length, songs,
        hasMore: positions.length > 0 && nextOffset < playlist.trackIds.length, nextOffset,
      }
    },
    async songs(_ctx, size) {
      const limit = Number.isFinite(size) ? Math.max(1, Math.min(HOT_CHART_LIMIT, Math.trunc(size))) : HOT_CHART_LIMIT
      // Use the public chart's metadata only. IDs still belong to Online Free,
      // and the normal playback resolver decides whether a track is available.
      const body = await netease('/api/playlist/detail', { id: HOT_CHART_ID })
      if (!Array.isArray(body.result?.tracks)) {
        throw new MusicError('Online Free: invalid hot chart response', { code: 'invalid-response' })
      }
      const songs = new Map()
      for (const row of body.result.tracks) {
        const song = row && mapSong(row)
        if (song && !songs.has(song.id)) songs.set(song.id, song)
        if (songs.size === limit) break
      }
      return [...songs.values()]
    },
    async search(query, page, ctx) {
      const { results, ...paging } = await searchPage(query, ctx, page)
      return { songs: results, ...paging }
    },
    stream,
    async lyric(rawId) {
      const id = requireSongId(rawId)
      const lyric = await netease('/api/song/lyric', { id, lv: -1, tv: -1, rv: -1 })
      return { lrc: text(lyric.lrc?.lyric), translation: text(lyric.tlyric?.lyric), romaji: text(lyric.romalrc?.lyric) }
    },
  }
}
