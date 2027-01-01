import { Router } from 'express'
import { Readable } from 'node:stream'
import { db } from '../db/client.js'
import { broadcast } from '../sse.js'
import { uploadMedia, deleteImage } from '../cloudinary.js'

const router = Router()

function normalizeIds(value) {
    if (!Array.isArray(value) || value.length === 0) return null
    const ids = value
        .map(id => Number(id))
        .filter(id => Number.isInteger(id) && id > 0)
    return ids.length ? ids : null
}

function storedUrls(row) {
    const urls = []
    try {
        const parsed = JSON.parse(row?.thumbnail_urls || '[]')
        if (Array.isArray(parsed)) parsed.forEach(url => {
            if (typeof url === 'string' && url) urls.push(url)
        })
    } catch {}
    if (!urls.length && row?.media_url) urls.push(row.media_url)
    return urls
}

export function publicRow(row) {
    const { thumbnail_urls: thumbnailUrls, ...rest } = row
    const urls = storedUrls(row)
    return {
        ...rest,
        media_url: row.media_url ? `/api/media/${row.id}/file` : null,
        thumbnails: urls.map((_, index) => `/api/media/${row.id}/frames/${index}/file`),
    }
}

async function streamMedia(url, res) {
    let upstream
    try {
        upstream = await fetch(url)
    } catch {
        return res.status(502).json({ error: 'Upstream media error' })
    }
    if (!upstream.ok || !upstream.body) {
        return res.status(502).json({ error: 'Upstream media error' })
    }
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'image/jpeg')
    res.setHeader('Cache-Control', 'private, max-age=86400')
    const length = upstream.headers.get('content-length')
    if (length) res.setHeader('Content-Length', length)
    Readable.fromWeb(upstream.body).pipe(res)
}

router.post('/', async (req, res) => {
    const {
        deviceId,
        source,
        packageName,
        appLabel,
        mediaType,
        displayName,
        mimeType,
        originalMimeType,
        sizeBytes,
        width,
        height,
        durationMs,
        capturedAt,
        dedupHash,
        imageData,
        thumbnailData,
        relatedNotificationHash,
        action,
    } = req.body ?? {}

    const cleanAction = action == null ? null : String(action).trim().slice(0, 64)
    if (!deviceId || !source || !mediaType || !capturedAt || !dedupHash || (!imageData && !cleanAction)) {
        return res.status(400).json({
            error: 'Missing required fields: deviceId, source, mediaType, capturedAt, dedupHash, imageData or action',
        })
    }

    const frames = imageData
        ? (Array.isArray(thumbnailData) && thumbnailData.length ? thumbnailData : [imageData])
        : []
    const uploaded = []
    try {
        for (const data of frames) {
            if (typeof data !== 'string' || !data) continue
            const url = await uploadMedia(data)
            if (!url) {
                uploaded.forEach(deleteImage)
                return res.status(503).json({ error: 'Media storage is not configured' })
            }
            uploaded.push(url)
        }
        if (!uploaded.length && !cleanAction) {
            return res.status(400).json({ error: 'No media frames supplied' })
        }

        const result = await db.query(
            `INSERT INTO media_captures
                (device_id, source, package_name, app_label, media_type, display_name,
                 mime_type, original_mime_type, size_bytes, width, height, duration_ms,
                   captured_at, dedup_hash, media_url, thumbnail_urls, related_notification_hash, action)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
              RETURNING id, device_id, source, package_name, app_label, media_type,
                         display_name, mime_type, original_mime_type, size_bytes, width,
                           height, duration_ms, captured_at, received_at, dedup_hash, media_url, thumbnail_urls, related_notification_hash, action`,


            [
                deviceId,
                source,
                packageName ?? '',
                appLabel ?? '',
                mediaType,
                displayName ?? null,
                mimeType ?? null,
                originalMimeType ?? null,
                Number(sizeBytes) || 0,
                width == null ? null : Number(width),
                height == null ? null : Number(height),
                durationMs == null ? null : Number(durationMs),
                capturedAt,
                dedupHash,
                uploaded[0] ?? null,
                JSON.stringify(uploaded),
                relatedNotificationHash == null ? null : String(relatedNotificationHash).trim().slice(0, 64),
                cleanAction,
            ]
        )

        uploaded.length = 0
        const row = result.rows[0]
        broadcast('media', publicRow(row))
        return res.status(201).json({ id: row.id, status: 'created' })
    } catch (err) {
        uploaded.forEach(deleteImage)
        if (err.code === '23505') {
            return res.status(409).json({ status: 'duplicate' })
        }
        console.error('POST /api/media error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

router.get('/', async (req, res) => {
    const page = Math.max(1, parseInt(req.query.page ?? '1'))
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit ?? '50')))
    const before = req.query.before || null
    const beforeId = req.query.beforeId || '0'
    const offset = before ? 0 : (page - 1) * limit
    const device = req.query.device || null
    const pkg = req.query.package || null
    const type = req.query.type || null
    const source = req.query.source || null
    const search = req.query.search || null
    const relatedHash = req.query.relatedHash || null
    const archived = req.query.archived === 'true'

    const conditions = [archived ? 'is_archived = TRUE' : 'is_archived = FALSE']
    const params = []

    if (before) {
        params.push(before, beforeId)
        conditions.push(`(captured_at, id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`)
    }

    if (device) {
        params.push(device)
        conditions.push(`device_id = $${params.length}`)
    }
    if (pkg) {
        params.push(pkg)
        conditions.push(`package_name = $${params.length}`)
    }
    if (type) {
        params.push(type)
        conditions.push(`media_type = $${params.length}`)
    }
    if (source) {
        params.push(source)
        conditions.push(`source = $${params.length}`)
    }
    if (search) {
        params.push(`%${search}%`)
        conditions.push(`(display_name ILIKE $${params.length} OR app_label ILIKE $${params.length} OR package_name ILIKE $${params.length})`)
    }
    if (relatedHash) {
        params.push(relatedHash)
        conditions.push(`related_notification_hash = $${params.length}`)
    }

    const where = `WHERE ${conditions.join(' AND ')}`

    try {
        const [dataResult, countResult] = await Promise.all([
            db.query(
                `SELECT id, device_id, source, package_name, app_label, media_type,
                        display_name, mime_type, original_mime_type, size_bytes, width,
                         height, duration_ms, captured_at, received_at, dedup_hash, media_url, thumbnail_urls, related_notification_hash, action, is_archived

                 FROM media_captures
                 ${where}
                 ORDER BY captured_at DESC, id DESC
                 LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
                [...params, limit, offset]
            ),
            db.query(`SELECT COUNT(*) FROM media_captures ${where}`, params),
        ])

        const total = parseInt(countResult.rows[0].count)
        return res.json({
            data: dataResult.rows.map(publicRow),
            pagination: { page, limit, total, hasMore: offset + limit < total },
        })
    } catch (err) {
        console.error('GET /api/media error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

// PATCH /api/media/archive — bulk soft-delete / move to archive
router.patch('/archive', async (req, res) => {
    const ids = normalizeIds(req.body?.ids)
    if (!ids) return res.status(400).json({ error: 'ids array required' })
    try {
        const result = await db.query('UPDATE media_captures SET is_archived = TRUE WHERE id = ANY($1::bigint[])', [ids])
        broadcast('media:archived', { ids })
        return res.json({ status: 'ok', updated: result.rowCount })
    } catch (err) {
        console.error('PATCH /api/media/archive error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

// PATCH /api/media/restore — bulk restore from archive
router.patch('/restore', async (req, res) => {
    const ids = normalizeIds(req.body?.ids)
    if (!ids) return res.status(400).json({ error: 'ids array required' })
    try {
        const result = await db.query('UPDATE media_captures SET is_archived = FALSE WHERE id = ANY($1::bigint[])', [ids])
        broadcast('media:restored', { ids })
        return res.json({ status: 'ok', updated: result.rowCount })
    } catch (err) {
        console.error('PATCH /api/media/restore error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

router.get('/:id/frames/:index/file', async (req, res) => {
    const index = parseInt(req.params.index)
    if (!Number.isInteger(index) || index < 0) {
        return res.status(400).json({ error: 'Invalid frame index' })
    }
    try {
        const result = await db.query(
            'SELECT media_url, thumbnail_urls FROM media_captures WHERE id = $1',
            [req.params.id]
        )
        const url = storedUrls(result.rows[0])[index]
        if (!url) return res.status(404).json({ error: 'No media frame' })
        return await streamMedia(url, res)
    } catch (err) {
        console.error('GET /api/media/:id/frames/:index/file error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

router.get('/:id/file', async (req, res) => {
    try {
        const result = await db.query('SELECT media_url FROM media_captures WHERE id = $1', [req.params.id])
        const url = result.rows[0]?.media_url
        if (!url) return res.status(404).json({ error: 'No media' })
        return await streamMedia(url, res)
    } catch (err) {
        console.error('GET /api/media/:id/file error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

router.delete('/', async (req, res) => {
    const { ids } = req.body ?? {}
    if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({ error: 'ids array required' })
    }
    try {
        const media = await db.query(
            'SELECT media_url, thumbnail_urls FROM media_captures WHERE id = ANY($1::bigint[])',
            [ids]
        )
        const result = await db.query('DELETE FROM media_captures WHERE id = ANY($1::bigint[])', [ids])
        await db.query("DELETE FROM favorites WHERE item_key = 'm' AND item_id = ANY($1::bigint[])", [ids])
        media.rows.forEach(row => storedUrls(row).forEach(deleteImage))
        broadcast('media:deleted', { ids })
        return res.json({ deleted: result.rowCount })
    } catch (err) {
        console.error('DELETE /api/media error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

router.delete('/:id', async (req, res) => {
    try {
        const result = await db.query(
            'SELECT media_url, thumbnail_urls FROM media_captures WHERE id = $1',
            [req.params.id]
        )
        const del = await db.query('DELETE FROM media_captures WHERE id = $1', [req.params.id])
        await db.query("DELETE FROM favorites WHERE item_key = 'm' AND item_id = $1", [req.params.id])
        storedUrls(result.rows[0]).forEach(deleteImage)
        broadcast('media:deleted', { ids: [req.params.id] })
        return res.json({ deleted: del.rowCount })
    } catch (err) {
        console.error('DELETE /api/media/:id error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

export default router
