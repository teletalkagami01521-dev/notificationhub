import { Router } from 'express'
import { db } from '../db/client.js'

const router = Router()

router.get('/', async (req, res) => {
    const device = req.query.device || null
    const archived = req.query.archived === 'true'

    try {
        const result = await db.query(
            `WITH all_items AS (
                SELECT device_id, package_name, app_label, is_read, is_archived
                  FROM notifications
                 WHERE nullif(package_name, '') IS NOT NULL
                UNION ALL
                SELECT device_id,
                       COALESCE(nullif(resolved_package, ''), package_name) AS package_name,
                       COALESCE(nullif(resolved_app_label, ''), app_label) AS app_label,
                       FALSE AS is_read, is_archived
                  FROM typed_text
                 WHERE nullif(COALESCE(nullif(resolved_package, ''), package_name), '') IS NOT NULL
                UNION ALL
                SELECT device_id, package_name, app_label, FALSE AS is_read, is_archived
                  FROM media_captures
                 WHERE nullif(package_name, '') IS NOT NULL
             )
             SELECT package_name,
                    MAX(app_label) AS app_label,
                    COUNT(*)::int AS total,
                    COUNT(*) FILTER (WHERE is_read = FALSE)::int AS unread
               FROM all_items
              WHERE is_archived = $2::boolean
                AND ($1::text IS NULL OR device_id = $1)
              GROUP BY package_name
              ORDER BY total DESC, package_name ASC`,
            [device, archived]
        )

        return res.json({ data: result.rows })
    } catch (err) {
        console.error('GET /api/apps error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    }
})

export default router
