import { Router } from 'express'
import { db } from '../db/client.js'
import { publicRow as notifPublicRow } from './notifications.js'
import { publicRow as mediaPublicRow } from './media.js'

const router = Router()

// Merged timeline across notifications + typed text + media.
//
// The dashboard renders one chronological feed out of three tables whose
// densities differ by orders of magnitude (≈50 notification groups per hour,
// a few media captures per day, typed text spanning weeks). Paginating each
// table on its own with a fixed row limit gives every stream a different time
// depth, so the merged list is full of holes — e.g. media from 04:05 sitting
// directly above a notification from 18:53 with nothing in between.
//
// Every page here is a true k-way merge instead: we pull the newest `limit+1`
// rows of each stream (all three filtered by the same global cursor), merge
// them and keep the first `limit`. Any row inside the global top `limit` is
// necessarily within the top `limit` of its own stream, so the merge is exact
// and each page is contiguous with the previous one. One cursor drives all
// three tables.

// Global display order: ts DESC, then kind DESC ('t' > 'n' > 'm'), then id DESC.
// Expressed as an ascending row comparison so a single predicate can be reused
// per stream with the stream's own kind inlined.
function pushCursor(params, before, beforeId, beforeKind, kind, col) {
    if (!before) return ''
    params.push(before)
    const t = params.length
    if (beforeKind) {
        params.push(beforeKind, beforeId)
        return `(${col}, '${kind}'::text, id) < ($${t}::timestamptz, $${t + 1}::text, $${t + 2}::bigint)`
    }
    params.push(beforeId)
    return `(${col}, id) < ($${t}::timestamptz, $${t + 1}::bigint)`
}

// Grouped (repeat-collapsed) notification query — mirrors GET /api/notifications.
// The cursor is evaluated against the group's MAX(posted_at) and representative
// id, exactly like the paginated endpoint. The pre-group filter is capped at the
// cursor's minute so the grouping only walks rows that can still be returned;
// groups never straddle a minute boundary, so it can never split a group.
function notifQuery({ before, beforeId, beforeKind, device, pkg, search, unread, archived, limit }) {
    const conditions = [archived ? 'n.is_archived = TRUE' : 'n.is_archived = FALSE']
    const params = []

    if (device) { params.push(device); conditions.push(`n.device_id = $${params.length}`) }
    if (pkg) { params.push(pkg); conditions.push(`n.package_name = $${params.length}`) }
    if (search) {
        params.push(`%${search}%`)
        conditions.push(`(n.title ILIKE $${params.length} OR n.text_body ILIKE $${params.length} OR n.big_text ILIKE $${params.length} OR n.sub_text ILIKE $${params.length} OR n.sender_name ILIKE $${params.length} OR n.chat_body ILIKE $${params.length} OR n.app_label ILIKE $${params.length} OR n.package_name ILIKE $${params.length})`)
    }
    if (unread) conditions.push('n.is_read = FALSE')

    let cursorWhere = ''
    if (before) {
        params.push(before)
        const t = params.length
        conditions.push(`n.posted_at < date_trunc('minute', $${t}::timestamptz) + interval '1 minute'`)
        if (beforeKind) {
            params.push(beforeKind, beforeId)
            cursorWhere = `(r.posted_at, 'n'::text, r.id) < ($${t}::timestamptz, $${t + 1}::text, $${t + 2}::bigint)`
        } else {
            params.push(beforeId)
            cursorWhere = `(r.posted_at, r.id) < ($${t}::timestamptz, $${t + 1}::bigint)`
        }
    }

    const groupExpressions = `date_trunc('minute', f.posted_at), f.device_id, f.package_name,
        COALESCE(f.app_label, ''), COALESCE(f.title, ''), COALESCE(f.text_body, ''),
        COALESCE(f.big_text, ''), COALESCE(f.sub_text, ''), COALESCE(f.sender_name, ''),
        COALESCE(f.chat_body, ''), COALESCE(f.image_source, ''), f.photo_intent,
        (f.image_url IS NOT NULL), COALESCE(f.conversation_title, '')`
    const groupColumns = `date_trunc('minute', f.posted_at) AS group_minute,
        f.device_id AS device_id, f.package_name AS package_name,
        COALESCE(f.app_label, '') AS app_label, COALESCE(f.title, '') AS title,
        COALESCE(f.text_body, '') AS text_body, COALESCE(f.big_text, '') AS big_text,
        COALESCE(f.sub_text, '') AS sub_text, COALESCE(f.sender_name, '') AS sender_name,
        COALESCE(f.chat_body, '') AS chat_body, COALESCE(f.image_source, '') AS image_source,
        f.photo_intent AS photo_intent, (f.image_url IS NOT NULL) AS has_image,
        COALESCE(f.conversation_title, '') AS conversation_title`

    params.push(limit)
    const lim = params.length

    const sql = `WITH filtered AS (
                     SELECT n.* FROM notifications n WHERE ${conditions.join(' AND ')}
                   ), groups AS (
                     SELECT ${groupColumns},
                            (ARRAY_AGG(id ORDER BY posted_at DESC, received_at DESC, id DESC))[1] AS id,
                            ARRAY_AGG(id ORDER BY posted_at DESC, received_at DESC, id DESC) AS repeat_ids,
                            ARRAY_AGG(dedup_hash ORDER BY posted_at DESC, received_at DESC, id DESC) AS repeat_hashes,
                            JSON_AGG(JSON_BUILD_OBJECT(
                                'id', id, 'posted_at', posted_at, 'received_at', received_at,
                                'is_read', is_read, 'dedup_hash', dedup_hash, 'image_url', image_url,
                                'title', title, 'text_body', text_body, 'sender_name', sender_name,
                                'chat_body', chat_body, 'big_text', big_text, 'sub_text', sub_text,
                                'notification_key', notification_key
                            ) ORDER BY posted_at DESC, received_at DESC, id DESC) AS repeat_items,
                            COUNT(*)::int AS repeat_count,
                            COUNT(*) FILTER (WHERE is_read = FALSE)::int AS repeat_unread_count,
                            MAX(posted_at) AS posted_at,
                            MAX(received_at) AS received_at,
                            (ARRAY_AGG(image_url ORDER BY (image_url IS NOT NULL) DESC, posted_at DESC, id DESC))[1] AS image_url
                     FROM filtered f
                     GROUP BY ${groupExpressions}
                   ), representative AS (
                     SELECT g.id, g.device_id, g.package_name, g.app_label, g.title, g.text_body, g.big_text, g.sub_text, g.sender_name, g.chat_body, g.posted_at, g.received_at, n.dedup_hash, (g.repeat_unread_count = 0) AS is_read, g.image_url, g.image_source, g.photo_intent, n.related_notification_hash, n.notification_key, n.channel_id, n.category, n.group_key, n.sort_key, n.conversation_title, n.flags, n.extras_json, g.repeat_ids, g.repeat_hashes, g.repeat_items, g.repeat_count, g.repeat_unread_count
                     FROM groups g
                     JOIN notifications n ON n.id = g.id
                   )
                   SELECT r.*, rm.id AS related_media_id, rm.media_url AS related_media_url,
                          (SELECT mt.thumbnail_urls FROM media_captures mt WHERE mt.id = rm.id) AS related_media_thumbnails
                   FROM representative r
                   LEFT JOIN LATERAL (
                       SELECT id, media_url FROM media_captures
                       WHERE related_notification_hash = ANY(r.repeat_hashes)
                       ORDER BY captured_at ASC, id ASC LIMIT 1
                   ) rm ON TRUE
                   ${cursorWhere ? `WHERE ${cursorWhere}` : ''}
                   ORDER BY r.posted_at DESC, r.id DESC
                   LIMIT $${lim}`

    return { sql, params }
}

function textQuery({ before, beforeId, beforeKind, device, pkg, search, archived, limit }) {
    const conditions = [archived ? 'is_archived = TRUE' : 'is_archived = FALSE']
    const params = []
    const cursor = pushCursor(params, before, beforeId, beforeKind, 't', 'captured_at')
    if (cursor) conditions.push(cursor)
    if (device) { params.push(device); conditions.push(`device_id = $${params.length}`) }
    if (pkg) { params.push(pkg); conditions.push(`package_name = $${params.length}`) }
    if (search) {
        params.push(`%${search}%`)
        conditions.push(`(text ILIKE $${params.length} OR target_name ILIKE $${params.length} OR app_label ILIKE $${params.length} OR package_name ILIKE $${params.length} OR raw_app_label ILIKE $${params.length} OR resolved_app_label ILIKE $${params.length})`)
    }
    params.push(limit)
    const lim = params.length
    const sql = `SELECT id, device_id, package_name, app_label, target_name, raw_package, raw_app_label,
                        resolved_package, resolved_app_label, attribution_source, attribution_confidence,
                        target_source, class_name, view_id, hint_text, content_description,
                        input_type, event_type, text, captured_at, received_at, is_archived
                 FROM typed_text
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY captured_at DESC, id DESC
                 LIMIT $${lim}`
    return { sql, params }
}

function mediaQuery({ before, beforeId, beforeKind, device, pkg, search, archived, limit }) {
    const conditions = [archived ? 'is_archived = TRUE' : 'is_archived = FALSE']
    const params = []
    const cursor = pushCursor(params, before, beforeId, beforeKind, 'm', 'captured_at')
    if (cursor) conditions.push(cursor)
    if (device) { params.push(device); conditions.push(`device_id = $${params.length}`) }
    if (pkg) { params.push(pkg); conditions.push(`package_name = $${params.length}`) }
    if (search) {
        params.push(`%${search}%`)
        conditions.push(`(display_name ILIKE $${params.length} OR app_label ILIKE $${params.length} OR package_name ILIKE $${params.length})`)
    }
    params.push(limit)
    const lim = params.length
    const sql = `SELECT id, device_id, source, package_name, app_label, media_type,
                        display_name, mime_type, original_mime_type, size_bytes, width,
                        height, duration_ms, captured_at, received_at, dedup_hash, media_url, thumbnail_urls, related_notification_hash, action, is_archived
                 FROM media_captures
                 WHERE ${conditions.join(' AND ')}
                 ORDER BY captured_at DESC, id DESC
                 LIMIT $${lim}`
    return { sql, params }
}

function tsMs(v) {
    if (v instanceof Date) return v.getTime()
    const t = new Date(v).getTime()
    return Number.isNaN(t) ? 0 : t
}

// Newest first: ts DESC, kind DESC, id DESC.
function byGlobalOrder(a, b) {
    const ta = tsMs(a.ts), tb = tsMs(b.ts)
    if (ta !== tb) return tb - ta
    if (a.kind !== b.kind) return a.kind < b.kind ? 1 : -1
    return Number(b.id) - Number(a.id)
}

router.get('/', async (req, res) => {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit ?? '50')))
    const before = req.query.before || null
    const beforeId = req.query.beforeId || '0'
    const beforeKind = req.query.beforeKind || null
    const device = req.query.device || null
    const pkg = req.query.package || null
    const search = req.query.search || null
    const archived = req.query.archived === 'true'
    const unread = req.query.unread === 'true'

    const opts = { before, beforeId, beforeKind, device, pkg, search, archived, unread, limit: limit + 1 }

    try {
        const nq = notifQuery(opts)
        // Unread only exists for notifications — skip the other two streams.
        const tq = textQuery(opts)
        const mq = mediaQuery(opts)
        const [nRes, tRes, mRes] = await Promise.all([
            db.query(nq.sql, nq.params),
            unread ? Promise.resolve({ rows: [] }) : db.query(tq.sql, tq.params),
            unread ? Promise.resolve({ rows: [] }) : db.query(mq.sql, mq.params),
        ])

        const items = []
        for (const row of nRes.rows) items.push({ kind: 'n', ts: row.posted_at, id: row.id, row })
        for (const row of tRes.rows) items.push({ kind: 't', ts: row.captured_at, id: row.id, row })
        for (const row of mRes.rows) items.push({ kind: 'm', ts: row.captured_at, id: row.id, row })
        items.sort(byGlobalOrder)

        // Each stream was asked for limit+1 rows: if the merged list still has
        // more than `limit` entries, at least one item beyond the page exists.
        const hasMore = items.length > limit
        const page = items.slice(0, limit)
        const last = page[page.length - 1]
        const cursor = last
            ? { ts: new Date(tsMs(last.ts)).toISOString(), id: String(last.id), kind: last.kind }
            : null

        // Every row carries the sort key the merge actually used, so the
        // ordering is verifiable from the payload alone.
        const data = page.map(it => {
            const base = it.kind === 'n' ? notifPublicRow(it.row)
                : it.kind === 'm' ? mediaPublicRow(it.row)
                : it.row
            return { ...base, kind: it.kind, ts: new Date(tsMs(it.ts)).toISOString() }
        })

        return res.json({ data, pagination: { limit, hasMore, cursor } })
    } catch (err) {
        console.error('GET /api/feed error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

export default router
