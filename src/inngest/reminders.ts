import { and, asc, eq, lte, sql } from 'drizzle-orm'
import { db } from '../db/client.js'
import { reminders } from '../db/schema.js'
import { getChannel } from '../channels/index.js'
import { sendWhatsAppReminder } from '../whatsapp/channel.js'
import { inngest } from './client.js'

const pending = eq(reminders.status, 'pending')
const due = and(pending, lte(reminders.dueAt, sql`now()`))

// The database schedule survives restarts and edits without a second write to a queue.
export const dispatchReminders = inngest.createFunction(
  { id: 'dispatch-reminders', triggers: [{ cron: '* * * * *' }] },
  async ({ step }) => {
    const rows = await step.run('due', () => db.select({ id: reminders.id, dueAt: reminders.dueAt }).from(reminders)
      .where(and(pending, lte(reminders.dueAt, sql`now() + interval '1 minute'`))).orderBy(asc(reminders.dueAt)).limit(200))
    if (rows.length) await step.sendEvent('dispatch', rows.map(({ id, dueAt }) => ({ name: 'reminder/due', data: { id, dueAt } })))
  },
)

export async function deliverReminder(id: string) {
  // Serialize edits, cancellations and duplicate deliveries at the point of send.
  return db.transaction(async tx => {
    const [row] = await tx.select().from(reminders).where(and(eq(reminders.id, id), due)).for('update')
    if (!row) return 'skipped'
    try {
      if (row.platform === 'whatsapp') await sendWhatsAppReminder(row.target, row.body)
      else await getChannel(row.platform).sendText(row.target, row.body, { requireDeliveryAcceptance: true })
    } catch {
      const attempts = row.attempts + 1
      const status = attempts >= 5 ? 'failed' : 'pending'
      await tx.update(reminders).set({ attempts, status }).where(eq(reminders.id, id))
      return status
    }
    await tx.update(reminders).set({ status: 'sent' }).where(eq(reminders.id, id))
    return 'sent'
  })
}

export const sendReminder = inngest.createFunction(
  { id: 'send-reminder', triggers: [{ event: 'reminder/due' }] },
  async ({ event, step }) => {
    await step.sleepUntil('scheduled-time', new Date(event.data.dueAt))
    return step.run('deliver', () => deliverReminder(event.data.id))
  },
)
