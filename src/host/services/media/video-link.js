/** Public Bilibili metadata and extraction from an explicitly supplied local file. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseFile } from 'music-metadata'

export const VIDEO_UPLOAD_LIMIT = 128 * 1024 * 1024
export const VIDEO_AUDIO_LIMIT = 32 * 1024 * 1024
export const VIDEO_IMPORT_SCRATCH = 'video-import-tmp'
export const VIDEO_IMPORT_PROVIDER = 'bilibili-import'
const MAX_METADATA = 512 * 1024
const UPLOAD_TIMEOUT = 180_000
const EXTRACTION_TIMEOUT = 120_000
const MAX_AUDIO_SEC = 3600

export class VideoImportError extends Error {
  constructor(status, code, message, extra) {
    super(message)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

export function validBvid(value) {
  return typeof value === 'string' && /^BV[0-9A-Za-z]{10}$/.test(value)
}

export function validCid(value) {
  return typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value))
}

export function parseVideoLink(raw) {
  const bad = () => new VideoImportError(400, 'BAD_VIDEO_URL', '仅支持 Bilibili 的 HTTPS BV 视频链接')
  if (typeof raw !== 'string' || raw.length > 4096) throw bad()
  // Match the literal authority/path before URL normalization can remove dot segments,
  // infer a slash from a backslash, or hide explicit ports/credentials.
  const match = /^https:\/\/(?:www\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]{10})\/?(?:\?[^#\s]*)?(?:#[^\s]*)?$/.exec(raw)
  if (match === null || /[\s\\\x00-\x1f\x7f]/.test(raw)) throw bad()
  const pages = new URL(raw).searchParams.getAll('p')
  if (pages.length > 1 || (pages.length === 1 && !/^[1-9][0-9]{0,5}$/.test(pages[0]))) throw bad()
  return { bvid: match[1], page: pages.length === 1 ? Number(pages[0]) : null }
}

const textOf = (value) => typeof value === 'string' ? value.trim().slice(0, 500) : ''

export async function fetchVideoMetadata(bvid, { fetcher = globalThis.fetch, signal } = {}) {
  if (!validBvid(bvid)) throw new VideoImportError(400, 'BAD_BVID', 'BV 号无效')
  const timeout = AbortSignal.timeout(8000)
  const options = {
    method: 'GET', credentials: 'omit', redirect: 'error',
    headers: { accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }
  const oversized = Symbol('oversized metadata')
  async function readMetadata(path) {
    const api = new URL(path, 'https://api.bilibili.com')
    api.searchParams.set('bvid', bvid)
    const response = await fetcher(api, options)
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error('metadata unavailable')
    }
    let size = 0
    const chunks = []
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > MAX_METADATA) return oversized
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
  try {
    const view = await readMetadata('/x/web-interface/view')
    let rows, title, artist
    if (view === oversized) {
      // Full details may contain large unrelated fields. Keep the decoded-byte
      // limit and use the dedicated, BV-scoped public parts endpoint instead.
      const list = await readMetadata('/x/player/pagelist')
      if (list?.code !== 0) throw new Error('invalid parts response')
      rows = list.data
    } else {
      if (view?.code !== 0 || view.data?.bvid !== bvid) throw new Error('invalid video metadata')
      rows = view.data.pages
      title = textOf(view.data.title)
      artist = textOf(view.data.owner?.name)
    }
    if (!Array.isArray(rows) || !rows.length) throw new Error('missing video parts')
    const parts = []
    const cids = new Set()
    const pages = new Set()
    for (const part of rows) {
      const cid = typeof part?.cid === 'string' || typeof part?.cid === 'number' ? String(part.cid) : ''
      const page = part?.page
      const durationSec = part?.duration
      if (!validCid(cid) || !Number.isSafeInteger(page) || page < 1 || !Number.isFinite(durationSec)
        || durationSec < 0 || cids.has(cid) || pages.has(page)) throw new Error('invalid video part')
      parts.push({ cid, page, title: textOf(part.part) || `P${page}`, durationSec })
      cids.add(cid)
      pages.add(page)
    }
    parts.sort((a, b) => a.page - b.page)
    return { bvid, title: title || (parts.length === 1 ? parts[0].title : bvid), artist: artist || '', parts }
  } catch {
    if (signal?.aborted) throw signal.reason
    throw new VideoImportError(502, 'VIDEO_METADATA_FAILED', '无法读取 Bilibili 公开视频信息')
  }
}

export async function saveVideoUpload(req, file, signal) {
  const timeout = AbortSignal.timeout(UPLOAD_TIMEOUT)
  let bytes = 0
  const hash = createHash('sha256')
  const limiter = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length
      if (bytes > VIDEO_UPLOAD_LIMIT) {
        done(new VideoImportError(413, 'VIDEO_UPLOAD_TOO_LARGE', '视频文件不能超过 128 MiB', { limitBytes: VIDEO_UPLOAD_LIMIT }))
      } else {
        hash.update(chunk)
        done(null, chunk)
      }
    },
  })
  // Do not put IncomingMessage into pipeline: a limit error would kill the
  // socket before we can return a structured 413 to the browser.
  const onError = (error) => limiter.destroy(error)
  req.on('error', onError)
  try {
    const saving = pipeline(limiter, createWriteStream(file, { flags: 'wx', mode: 0o600 }), {
      signal: AbortSignal.any([signal, timeout]),
    })
    req.pipe(limiter)
    await saving
  } catch (error) {
    if (error instanceof VideoImportError) throw error
    if (signal.aborted) throw signal.reason
    if (timeout.aborted) throw new VideoImportError(408, 'VIDEO_UPLOAD_TIMEOUT', '上传视频超时')
    throw new VideoImportError(400, 'VIDEO_UPLOAD_INVALID', '未能读完视频文件')
  } finally {
    req.unpipe(limiter)
    req.off('error', onError)
  }
  // Raw HTTP uploads carry no trusted filename or extension. Require a plausible
  // ISO BMFF / QuickTime first atom before handing anything to the forced MOV demuxer.
  const handle = await open(file, 'r')
  try {
    const head = Buffer.alloc(16)
    const { bytesRead } = await handle.read(head, 0, head.length, 0)
    const type = head.toString('ascii', 4, 8)
    const size = head.readUInt32BE(0)
    const atomSize = size === 1 ? head.readBigUInt64BE(8) : BigInt(size)
    if (bytesRead < 16 || !['ftyp', 'wide', 'free', 'skip', 'mdat', 'moov'].includes(type)
      || (atomSize !== 0n && (atomSize < (size === 1 ? 16n : 8n) || atomSize > BigInt(bytes)))) {
      throw new VideoImportError(400, 'VIDEO_UPLOAD_INVALID', '只接受 MP4、M4V 或 MOV 文件')
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

export async function extractVideoAudio(input, output, { signal, spawnFfmpeg = spawn, extractTimeout = EXTRACTION_TIMEOUT } = {}) {
  const timeout = AbortSignal.timeout(extractTimeout)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  const args = [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-xerror', '-max_alloc', '67108864',
    '-protocol_whitelist', 'file', '-enable_drefs', '0', '-use_absolute_path', '0',
    '-threads', '1', '-probesize', '8388608', '-analyzeduration', '10000000',
    '-f', 'mov', '-i', input, '-map', '0:a:0', '-vn', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-t', String(MAX_AUDIO_SEC + 1), '-threads', '1', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-id3v2_version', '0', '-write_xing', '0', '-f', 'mp3', 'pipe:1',
  ]
  let child
  let size = 0
  let exit
  try {
    if (stop.aborted) throw stop.reason
    child = spawnFfmpeg('ffmpeg', args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    let spawnError
    child.once('error', (error) => { spawnError = error })
    exit = new Promise((resolve) => child.once('close', (code) => resolve({ code, spawnError })))
    const limiter = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length
        if (size > VIDEO_AUDIO_LIMIT) {
          done(new VideoImportError(413, 'VIDEO_AUDIO_TOO_LARGE', '提取的音频超过 32 MiB', { limitBytes: VIDEO_AUDIO_LIMIT }))
        } else done(null, chunk)
      },
    })
    const kill = () => child.kill('SIGKILL')
    stop.addEventListener('abort', kill, { once: true })
    try {
      await pipeline(child.stdout, limiter, createWriteStream(output, { flags: 'wx', mode: 0o600 }), { signal: stop })
      const result = await exit
      if (result.spawnError) throw result.spawnError
      if (result.code !== 0) throw new Error('ffmpeg failed')
      if (stop.aborted) throw stop.reason
    } finally {
      stop.removeEventListener('abort', kill)
    }
  } catch (error) {
    if (child && exit) {
      child.kill('SIGKILL')
      // ENOENT can race pipeline termination; classify from the spawn event too.
      const failure = (await exit).spawnError ?? error
      if (failure?.code === 'ENOENT') throw new VideoImportError(503, 'FFMPEG_UNAVAILABLE', '未找到 FFmpeg，请确认宿主的 PATH 已包含 FFmpeg')
    }
    if (signal?.aborted) throw signal.reason
    if (timeout.aborted) throw new VideoImportError(504, 'VIDEO_EXTRACTION_TIMEOUT', 'FFmpeg 音频提取超时')
    if (error?.code === 'ENOENT' && child === undefined) throw new VideoImportError(503, 'FFMPEG_UNAVAILABLE', '未找到 FFmpeg，请确认宿主的 PATH 已包含 FFmpeg')
    if (error instanceof VideoImportError) throw error
    throw new VideoImportError(422, 'VIDEO_EXTRACTION_FAILED', '无法提取音频：请确认文件未损坏且包含可读取的音轨')
  }
  const info = await stat(output)
  const meta = await parseFile(output, { duration: true }).catch(() => null)
  const format = meta?.format
  if (!info.isFile() || info.size !== size || size === 0 || format?.container !== 'MPEG'
    || format.hasAudio !== true || format.hasVideo !== false || !format.codec?.endsWith('Layer 3')
    || meta.common?.picture?.length
    || !Number.isFinite(format.duration) || format.duration <= 0 || format.duration > MAX_AUDIO_SEC) {
    throw new VideoImportError(422, 'VIDEO_EXTRACTION_FAILED', '无法验证提取的纯音频')
  }
  return format.duration
}
