import { Router } from 'express'
import { db } from '../db/client.js'

const router = Router()

// DELETE /api/history — soft-delete everything into the archive.
// Rows and Cloudinary media are kept; only the dashboard's archive view changes.
// Requires an explicit confirmation string so an accidental request cannot hide data.
router.delete('/', async (req, res) => {
    if (req.body?.confirm !== 'DELETE ALL') {
        return res.status(400).json({ error: 'confirmation required' })
    }

    let client
    try {
        client = await db.connect()
        await client.query('BEGIN')
        const notifications = await client.query('UPDATE notifications SET is_archived = TRUE')
        const typedText = await client.query('UPDATE typed_text SET is_archived = TRUE')
        const media = await client.query('UPDATE media_captures SET is_archived = TRUE')
        await client.query('DELETE FROM favorites')
        await client.query('COMMIT')
        return res.json({
            archived: true,
            notifications: notifications.rowCount,
            typedText: typedText.rowCount,
            media: media.rowCount,
        })
    } catch (err) {
        await client?.query('ROLLBACK').catch(() => {})
        console.error('DELETE /api/history error:', err.message)
        return res.status(500).json({ error: 'Internal server error' })
    } finally {
        client?.release()
    }
})

export default router
