import { Router } from 'express'
import { db } from '../db/client.js'

const router = Router()

const CREATED_LIKE = "('created', 'ok')"

// GET /api/ingest/stats?days=7 — received-vs-stored overview for the watcher.
router.get('/stats', async (req, res) => {
    const days = Math.min(90, Math.max(1, parseInt(req.query.days ?? '7') || 7))
    try {
        const [byOutcome, daily, stored, dupWithVariants, variantHashes, dropped] = await Promise.all([
            db.query(
                `SELECT endpoint, outcome, status_code, count(*)::int AS count
                   FROM ingest_log
                  WHERE received_at >= NOW() - make_interval(days => $1)
                  GROUP BY 1, 2, 3
                  ORDER BY 1, 4 DESC`,
                [days]
            ),
            db.query(
                `SELECT date_trunc('day', received_at)::date AS day, endpoint, outcome, count(*)::int AS count
                   FROM ingest_log
                  WHERE received_at >= NOW() - make_interval(days => $1)
                  GROUP BY 1, 2, 3
                  ORDER BY 1, 2, 3`,
                [days]
            ),
            db.query(
                `(SELECT 'notifications' AS endpoint, count(*)::int AS stored FROM notifications WHERE received_at >= NOW() - make_interval(days => $1))
                 UNION ALL
                 (SELECT 'typed-text', count(*)::int FROM typed_text WHERE received_at >= NOW() - make_interval(days => $1))
                 UNION ALL
                 (SELECT 'media', count(*)::int FROM media_captures WHERE received_at >= NOW() - make_interval(days => $1))`,
                [days]
            ),
            // Same dedup_hash arrived with DIFFERENT content → the second
            // arrival was rejected by uq_device_dedup even though it differed.
            db.query(
                `SELECT dedup_hash, endpoint, device_id,
                        count(*)::int AS attempts,
                        count(DISTINCT content_fingerprint)::int AS content_variants,
                        min(received_at) AS first_seen,
                        max(received_at) AS last_seen
                   FROM ingest_log
                  WHERE received_at >= NOW() - make_interval(days => $1)
                    AND dedup_hash IS NOT NULL AND content_fingerprint IS NOT NULL
                  GROUP BY 1, 2, 3
                 HAVING count(DISTINCT content_fingerprint) > 1
                  ORDER BY last_seen DESC
                  LIMIT 100`,
                [days]
            ),
            // Same content arrived with DIFFERENT dedup_hash → stored multiple
            // times (shows the phone changed its hash for identical content).
            db.query(
                `SELECT content_fingerprint, endpoint, device_id,
                        count(*)::int AS arrivals,
                        count(DISTINCT dedup_hash)::int AS hash_variants,
                        max(received_at) AS last_seen
                   FROM ingest_log
                  WHERE received_at >= NOW() - make_interval(days => $1)
                    AND dedup_hash IS NOT NULL AND content_fingerprint IS NOT NULL
                  GROUP BY 1, 2, 3
                 HAVING count(DISTINCT dedup_hash) > 1
                  ORDER BY last_seen DESC
                  LIMIT 100`,
                [days]
            ),
            db.query(
                `SELECT id, received_at, endpoint, status_code, outcome, package_name,
                        dedup_hash, content_fingerprint, error, payload
                   FROM ingest_log
                  WHERE received_at >= NOW() - make_interval(days => $1)
                    AND outcome IS DISTINCT FROM 'created'
                    AND outcome IS DISTINCT FROM 'ok'
                  ORDER BY received_at DESC
                  LIMIT 100`,
                [days]
            ),
        ])

        const received = byOutcome.rows.reduce((sum, r) => sum + r.count, 0)
        const storedMap = Object.fromEntries(stored.rows.map(r => [r.endpoint, r.stored]))
        const createdMap = {}
        for (const r of byOutcome.rows) {
            if (r.outcome === 'created' || r.outcome === 'ok') {
                createdMap[r.endpoint] = (createdMap[r.endpoint] ?? 0) + r.count
            }
        }
        const gaps = Object.keys(storedMap).map(ep => ({
            endpoint: ep,
            created: createdMap[ep] ?? 0,
            stored: storedMap[ep] ?? 0,
            stored_minus_created: (storedMap[ep] ?? 0) - (createdMap[ep] ?? 0),
        }))

        res.json({
            days,
            generated_at: new Date().toISOString(),
            received_total: received,
            by_endpoint_outcome: byOutcome.rows,
            daily: daily.rows,
            stored_vs_created: gaps,
            // dropped = everything the server refused to store
            dropped_total: byOutcome.rows
                .filter(r => r.outcome !== 'created' && r.outcome !== 'ok')
                .reduce((s, r) => s + r.count, 0),
            dropped_samples: dropped.rows,
            // suspicious: same hash different content (content silently lost)
            same_hash_different_content: dupWithVariants.rows,
            // suspicious: same content different hash (duplicate storage)
            same_content_different_hash: variantHashes.rows,
        })
    } catch (err) {
        console.error('GET /api/ingest/stats error:', err.message)
        res.status(500).json({ error: 'Internal server error' })
    }
})

// GET /api/ingest/logs?endpoint=&outcome=&dedupHash=&fingerprint=&since=&limit=
router.get('/logs', async (req, res) => {
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit ?? '100') || 100))
    const conditions = []
    const params = []
    const add = (sql, value) => { params.push(value); conditions.push(sql.replace('?', `$${params.length}`)) }

    if (req.query.endpoint) add('endpoint = ?', String(req.query.endpoint))
    if (req.query.outcome) add('outcome = ?', String(req.query.outcome))
    if (req.query.dedupHash) add('dedup_hash = ?', String(req.query.dedupHash))
    if (req.query.fingerprint) add('content_fingerprint = ?', String(req.query.fingerprint))
    if (req.query.device) add('device_id = ?', String(req.query.device))
    if (req.query.since) add('received_at >= ?::timestamptz', String(req.query.since))
    if (req.query.until) add('received_at < ?::timestamptz', String(req.query.until))

    try {
        const result = await db.query(
            `SELECT id, received_at, endpoint, status_code, outcome, device_id, package_name,
                    dedup_hash, event_at, content_fingerprint, payload_sha1, payload, error
               FROM ingest_log
              ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
              ORDER BY received_at DESC, id DESC
              LIMIT ${limit}`,
            params
        )
        res.json({ count: result.rows.length, data: result.rows })
    } catch (err) {
        console.error('GET /api/ingest/logs error:', err.message)
        res.status(500).json({ error: 'Internal server error' })
    }
})

export default router
