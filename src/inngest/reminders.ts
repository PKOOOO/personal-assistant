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

export async function deliverReminder(id: string, scheduledTime: string) {
  // Serialize edits, cancellations and duplicate deliveries at the point of send.
  return db.transaction(async tx => {
    const [row] = await tx.select().from(reminders).where(and(eq(reminders.id, id), eq(reminders.dueAt, new Date(scheduledTime)), due)).for('update')
    if (!row) return 'skipped'
    let delivered = true
    try {
      if (row.platform === 'whatsapp') await sendWhatsAppReminder(row.target, row.body)
      else await getChannel(row.platform).sendText(row.target, row.body, { requireDeliveryAcceptance: true })
    } catch {
      const attempts = row.attempts + 1
      if (attempts < 5 || !row.recurrence) {
        const status = attempts >= 5 ? 'failed' : 'pending'
        await tx.update(reminders).set({ attempts, status }).where(eq(reminders.id, id))
        return status
      }
      delivered = false
    }

    if (row.recurrence) {
      const { frequency, timeZone, anchor } = row.recurrence
      // Build dates on the local calendar. Keep the original wall time even
      // after a DST gap, and advance past any backlog in a single update.
      const next = sql`(
        with local_times as (
          select (${anchor}::timestamptz at time zone ${timeZone}) as anchor,
                 (now() at time zone ${timeZone})::date as today
        )
        select min(candidate) from local_times
        cross join generate_series(0, 7) as days(n)
        cross join lateral (select (today + n + anchor::time) at time zone ${timeZone} as candidate) t
        where candidate > now()
          and today + n > (${row.dueAt.toISOString()}::timestamptz at time zone ${timeZone})::date
          and (${frequency} = 'daily' or extract(isodow from today + n) = extract(isodow from anchor))
      )`
      await tx.update(reminders).set({ dueAt: next, attempts: 0 }).where(eq(reminders.id, id))
    } else {
      await tx.update(reminders).set({ status: 'sent' }).where(eq(reminders.id, id))
    }
    return delivered ? 'sent' : 'failed'
  })
}

export const sendReminder = inngest.createFunction(
  { id: 'send-reminder', triggers: [{ event: 'reminder/due' }] },
  async ({ event, step }) => {
    await step.sleepUntil('scheduled-time', new Date(event.data.dueAt))
    return step.run('deliver', () => deliverReminder(event.data.id, event.data.dueAt))
  },
)
