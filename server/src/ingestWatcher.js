import crypto from 'crypto'
import { db } from './db/client.js'

// Ingest watcher — logs every POST the phone sends (before any server-side
// filtering) plus the final outcome, so we can later prove nothing was
// silently dropped (blocked list, throttle, dedup collision, upload failure).
// Rows land in ingest_log on the live Render database; read them via
// GET /api/ingest/stats and GET /api/ingest/logs.

const MAX_PAYLOAD_CHARS = 16000
const PRUNE_AFTER_DAYS = 45
const STRIP_KEYS = new Set(['imageData', 'thumbnailData'])

let initPromise = null

export function initIngestLog() {
    if (!initPromise) {
        initPromise = (async () => {
            await db.query(`
                CREATE TABLE IF NOT EXISTS ingest_log (
                    id                 BIGSERIAL PRIMARY KEY,
                    received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    endpoint           TEXT NOT NULL,
                    status_code        INTEGER,
                    outcome            TEXT,
                    device_id          TEXT,
                    package_name       TEXT,
                    dedup_hash         TEXT,
                    event_at           TIMESTAMPTZ,
                    content_fingerprint TEXT,
                    payload_sha1       TEXT,
                    payload            JSONB,
                    error              TEXT
                )
            `)
            await db.query(`CREATE INDEX IF NOT EXISTS idx_ingest_received ON ingest_log (received_at DESC)`)
            await db.query(`CREATE INDEX IF NOT EXISTS idx_ingest_endpoint  ON ingest_log (endpoint, received_at DESC)`)
            await db.query(`CREATE INDEX IF NOT EXISTS idx_ingest_outcome   ON ingest_log (outcome, received_at DESC)`)
            await db.query(`CREATE INDEX IF NOT EXISTS idx_ingest_dedup     ON ingest_log (dedup_hash) WHERE dedup_hash IS NOT NULL`)
            await db.query(`CREATE INDEX IF NOT EXISTS idx_ingest_fprint    ON ingest_log (content_fingerprint) WHERE content_fingerprint IS NOT NULL`)
            const timer = setInterval(pruneIngestLog, 24 * 60 * 60 * 1000)
            if (timer.unref) timer.unref()
            console.log('[ingestLog] table ready (retention %d days)', PRUNE_AFTER_DAYS)
        })().catch(err => {
            initPromise = null
            throw err
        })
    }
    return initPromise
}

async function pruneIngestLog() {
    try {
        const result = await db.query(
            `DELETE FROM ingest_log WHERE received_at < NOW() - make_interval(days => $1)`,
            [PRUNE_AFTER_DAYS]
        )
        if (result.rowCount) console.log('[ingestLog] pruned %d rows', result.rowCount)
    } catch (err) {
        console.error('[ingestLog] prune failed:', err.message)
    }
}

const sha1 = v => crypto.createHash('sha1').update(String(v)).digest('hex')
const norm = v => String(v ?? '').trim().toLowerCase()

function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value)
    if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

// Content-only fingerprint (no timestamps): two payloads with the same
// fingerprint are the "same event" even if the phone changed dedup_hash.
export function contentFingerprint(endpoint, body) {
    if (!body || typeof body !== 'object') return null
    if (endpoint === 'notifications') {
        return sha1([body.packageName, body.title, body.textBody, body.bigText, body.subText, body.senderName, body.chatBody]
            .map(norm).join('\u0001'))
    }
    if (endpoint === 'typed-text') {
        return sha1([body.packageName, norm(body.text)].join('\u0001'))
    }
    if (endpoint === 'media') {
        return sha1([body.source, body.packageName, body.mediaType, body.displayName,
            body.sizeBytes, body.width, body.height, body.durationMs, body.action]
            .map(norm).join('\u0001'))
    }
    return sha1(stableStringify(body))
}

function summarizePayload(body) {
    if (!body || typeof body !== 'object') return null
    const clean = {}
    for (const [k, v] of Object.entries(body)) {
        if (STRIP_KEYS.has(k)) continue
        clean[k] = v
    }
    let text = JSON.stringify(clean)
    if (text.length > MAX_PAYLOAD_CHARS) {
        return { truncated: true, preview: text.slice(0, MAX_PAYLOAD_CHARS) }
    }
    return clean
}

function outcomeOf(statusCode, body) {
    if (body && typeof body === 'object') {
        if (typeof body.status === 'string') return body.status
        if (typeof body.error === 'string') return body.error
    }
    if (statusCode >= 200 && statusCode < 300) return 'ok'
    if (statusCode === 400 && body === undefined) return 'json_parse_error'
    return `http_${statusCode}`
}

function buildRow(endpoint, req, res, capturedBody) {
    const body = req.body && typeof req.body === 'object' ? req.body : null
    const statusCode = res.statusCode
    const rawSha = body ? sha1(stableStringify(body)) : null
    const eventAt = body ? (body.postedAt ?? body.capturedAt ?? body.lastSeen ?? null) : null
    let eventTs = null
    if (eventAt) {
        const d = new Date(eventAt)
        if (!Number.isNaN(d.getTime())) eventTs = d.toISOString()
    }
    return {
        endpoint,
        status_code: statusCode,
        outcome: outcomeOf(statusCode, capturedBody),
        device_id: body?.deviceId ?? null,
        package_name: body?.packageName ?? null,
        dedup_hash: body?.dedupHash ?? null,
        event_at: eventTs,
        content_fingerprint: body ? contentFingerprint(endpoint, body) : null,
        payload_sha1: rawSha,
        payload: body ? summarizePayload(body) : null,
        error: typeof capturedBody?.error === 'string' ? capturedBody.error.slice(0, 500) : null,
    }
}

async function writeLog(row) {
    try {
        await db.query(
            `INSERT INTO ingest_log
                (endpoint, status_code, outcome, device_id, package_name, dedup_hash,
                 event_at, content_fingerprint, payload_sha1, payload, error)
             VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10::jsonb,$11)`,
            [row.endpoint, row.status_code, row.outcome, row.device_id, row.package_name,
             row.dedup_hash, row.event_at, row.content_fingerprint, row.payload_sha1,
             row.payload ? JSON.stringify(row.payload) : null, row.error]
        )
    } catch (err) {
        console.error('[ingestLog] insert failed:', err.message)
    }
}

// Express middleware: mount on an ingest route BEFORE the router.
// Captures the response body/status, then writes the log row after the
// response is sent (never blocks or alters the response itself).
export function ingestWatch(endpoint) {
    return (req, res, next) => {
        if (req.method !== 'POST') return next()
        let captured
        const originalJson = res.json.bind(res)
        res.json = body => {
            captured = body
            return originalJson(body)
        }
        res.on('finish', () => {
            writeLog(buildRow(endpoint, req, res, captured))
        })
        next()
    }
}
