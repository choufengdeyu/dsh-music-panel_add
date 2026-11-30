import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fail, sendJson } from '../http.js'
import { saveDashAudio } from '../../services/media/video-dash.js'
import {
  extractVideoAudio, fetchVideoMetadata, parseVideoLink, saveVideoUpload,
  validBvid, validCid, VideoImportError, VIDEO_IMPORT_PROVIDER, VIDEO_IMPORT_SCRATCH, VIDEO_UPLOAD_LIMIT,
} from '../../services/media/video-link.js'

export const VIDEO_IMPORT_PREFIX = `${VIDEO_IMPORT_PROVIDER}:`
const VIDEO_IMPORT_CACHE_LIMIT = 256 * 1024 * 1024
const cacheChanged = () => new VideoImportError(409, 'VIDEO_IMPORT_CLEARED', '缓存已清空或移动，请重新导入')

export function createVideoLinkRoutes({ settings, mediaCache, fetcher, spawnFfmpeg, extractTimeout }) {
  let active = null
  let clearing = 0

  // Block new imports before draining the current job. A job already committing
  // may finish writing, but the clear waits for it before removing the data.
  async function aroundClear(task) {
    clearing += 1
    try {
      const current = active
      if (current) {
        current.controller.abort(cacheChanged())
        await current.done
      }
      return await task()
    } finally {
      clearing -= 1
    }
  }

  async function lookup(path) {
    if (clearing || !mediaCache || !/^bilibili-import:[0-9a-f]{32}$/.test(path)) return null
    const cached = await mediaCache.lookup(VIDEO_IMPORT_PROVIDER, path.slice(VIDEO_IMPORT_PREFIX.length))
    return clearing ? null : cached
  }

  async function importTrack(req, res, params, dash) {
    if (req.headers['x-music-video-authorized'] !== '1') {
      throw new VideoImportError(403, 'VIDEO_AUTH_REQUIRED', dash ? '请确认有权提取并缓存该视频的音轨' : '请确认有权使用该本地视频文件')
    }
    const length = req.headers['content-length']
    if (dash) {
      if ((length !== undefined && length !== '0') || req.headers['transfer-encoding'] !== undefined) {
        throw new VideoImportError(400, 'VIDEO_UPLOAD_INVALID', '音轨导入请求不能包含正文')
      }
    } else {
      if (req.headers['content-type']?.toLowerCase() !== 'application/octet-stream' || req.headers['content-encoding'] !== undefined) {
        throw new VideoImportError(415, 'VIDEO_UPLOAD_TYPE', '请以原始二进制方式上传视频文件')
      }
      if (length !== undefined && Number(length) > VIDEO_UPLOAD_LIMIT) {
        throw new VideoImportError(413, 'VIDEO_UPLOAD_TOO_LARGE', '视频文件不能超过 128 MiB', { limitBytes: VIDEO_UPLOAD_LIMIT })
      }
    }
    const bvid = params.get('bvid')
    const cid = params.get('cid')
    if (params.getAll('bvid').length !== 1 || !validBvid(bvid)) throw new VideoImportError(400, 'BAD_BVID', 'BV 号无效')
    if (params.getAll('cid').length !== 1 || !validCid(cid)) throw new VideoImportError(400, 'BAD_CID', '视频分集无效')
    if (!settings.dir || typeof mediaCache?.store !== 'function') throw new VideoImportError(503, 'VIDEO_CACHE_FAILED', '音频缓存不可用')
    if (clearing) throw cacheChanged()
    if (active) throw new VideoImportError(409, 'VIDEO_IMPORT_BUSY', '已有一个视频正在导入')

    const controller = new AbortController()
    let finish
    const job = { controller, done: new Promise((resolve) => { finish = resolve }) }
    active = job
    const disconnected = () => {
      if (!res.writableEnded) controller.abort(new VideoImportError(400, dash ? 'VIDEO_DASH_DOWNLOAD_FAILED' : 'VIDEO_UPLOAD_INVALID', dash ? '音轨导入已断开' : '上传已断开'))
    }
    res.on('close', disconnected)
    req.on('aborted', disconnected)
    req.on('error', disconnected)
    let temp
    let stored
    const signal = controller.signal
    try {
      const cacheDir = mediaCache.dir()
      const video = await fetchVideoMetadata(bvid, { fetcher, signal })
      const part = video.parts.find((item) => item.cid === cid)
      if (!part) throw new VideoImportError(400, 'BAD_CID', '该分集不属于此 BV 视频')
      const scratch = join(settings.dir, VIDEO_IMPORT_SCRATCH)
      await mkdir(scratch, { recursive: true, mode: 0o700 })
      // Recover scratch dirs left by a prior crash; live jobs never run this long.
      for (const entry of await readdir(scratch, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^work-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
        const old = join(scratch, entry.name)
        const info = await stat(old).catch(() => null)
        if (info && Date.now() - info.mtimeMs > 3600_000) await rm(old, { recursive: true, force: true }).catch(() => {})
      }
      temp = await mkdtemp(join(scratch, 'work-'))
      const input = join(temp, 'video.mp4')
      const output = join(temp, 'audio.mp3')
      const digest = dash ? await saveDashAudio(bvid, cid, input, { fetcher, signal }) : await saveVideoUpload(req, input, signal)
      signal.throwIfAborted()
      if (mediaCache.dir() !== cacheDir) throw cacheChanged()
      const id = createHash('sha256').update(`${bvid}:${cid}:${digest}`).digest('hex').slice(0, 32)
      const existing = await mediaCache.lookup(VIDEO_IMPORT_PROVIDER, id)
      let duration = existing?.durationSec
      if (duration === undefined || duration === null) {
        try {
          duration = await extractVideoAudio(input, output, { signal, spawnFfmpeg, extractTimeout })
        } catch (error) {
          if (dash && error.code === 'VIDEO_EXTRACTION_FAILED') {
            throw new VideoImportError(502, 'VIDEO_DASH_DOWNLOAD_FAILED', 'Bilibili 音轨无法解码')
          }
          throw error
        }
      }
      // Duration rejects obvious wrong parts/truncation; it cannot prove identity or rights.
      if (part.durationSec > 0 && Math.abs(duration - part.durationSec) > Math.max(3, Math.min(10, part.durationSec * 0.03))) {
        throw new VideoImportError(422, 'VIDEO_DURATION_MISMATCH', '文件的音轨时长与所选分集不符')
      }
      signal.throwIfAborted()
      if (mediaCache.dir() !== cacheDir) throw cacheChanged()
      if (!existing) {
        await mediaCache.pruneProvider(VIDEO_IMPORT_PROVIDER, VIDEO_IMPORT_CACHE_LIMIT - (await stat(output)).size)
        signal.throwIfAborted()
        stored = await mediaCache.store({ provider: VIDEO_IMPORT_PROVIDER, id, sourceFile: output, mime: 'audio/mpeg', durationSec: duration, expectedDir: cacheDir })
        if (mediaCache.dir() !== cacheDir) throw cacheChanged()
        if (stored === null) throw new VideoImportError(500, 'VIDEO_CACHE_FAILED', '无法保存提取的音频')
      }
      await rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      temp = undefined
      signal.throwIfAborted()
      if (mediaCache.dir() !== cacheDir) throw cacheChanged()
      return { path: VIDEO_IMPORT_PREFIX + id, title: video.parts.length > 1 ? `${video.title} · ${part.title}` : video.title,
        artist: video.artist, album: video.title, duration, durationSec: duration, hasCover: false, bvid, cid }
    } catch (error) {
      if (stored) await mediaCache.remove(VIDEO_IMPORT_PROVIDER, stored.id).catch(() => {})
      if (error instanceof VideoImportError) throw error
      throw new VideoImportError(500, 'VIDEO_CACHE_FAILED', '无法保存视频导入结果')
    } finally {
      res.off('close', disconnected)
      req.off('aborted', disconnected)
      req.off('error', disconnected)
      if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
      active = null
      finish()
    }
  }

  async function handle(req, res, { pathname, method, params }) {
    try {
      if (pathname === '/video-link/resolve' && method === 'GET') {
        const { bvid, page } = parseVideoLink(params.get('url'))
        const controller = new AbortController()
        const disconnected = () => controller.abort()
        res.once?.('close', disconnected)
        let video
        try {
          video = await fetchVideoMetadata(bvid, { fetcher, signal: controller.signal })
        } finally {
          res.off?.('close', disconnected)
        }
        const { title, parts } = video
        const selected = page === null ? parts[0] : parts.find((part) => part.page === page)
        if (!selected) throw new VideoImportError(400, 'BAD_CID', '链接中的分集不存在')
        return sendJson(res, 200, { ok: true, video: { bvid, title, parts, selectedCid: selected.cid } })
      }
      if ((pathname === '/video-link/import' || pathname === '/video-link/dash') && method === 'POST') {
        const track = await importTrack(req, res, params, pathname === '/video-link/dash')
        return sendJson(res, 200, { ok: true, track })
      }
      return fail(res, 404, 'NOT_FOUND', '接口不存在')
    } catch (error) {
      // For an early rejection, do not drain arbitrarily large binary bodies to
      // keep the HTTP connection reusable. Send the error and close the connection.
      if (method === 'POST' && !req.complete) res.shouldKeepAlive = false
      if (error instanceof VideoImportError) return fail(res, error.status, error.code, error.message, error.extra)
      return fail(res, 500, 'VIDEO_CACHE_FAILED', '视频导入服务不可用')
    }
  }

  return { handle, lookup, aroundClear }
}
