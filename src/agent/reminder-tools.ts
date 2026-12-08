import { and, asc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '../db/client.js'
import { reminders } from '../db/schema.js'
import type { SandboxToolContext } from './sandbox-tools.js'
import { defineTool, durable } from './tool.js'

const body = z.string().trim().min(1).max(500)
const due = z.iso.datetime({ offset: true }).describe('Future ISO timestamp including UTC offset.')
const id = z.string().min(1).describe('Exact reminder ID returned by list_reminders.')

const repeat = z.object({
  frequency: z.enum(['daily', 'weekly']),
  timeZone: z.string().min(1).describe('IANA time zone, e.g. Africa/Nairobi.'),
}).describe('Repeat at the local time (and for weekly, weekday) of dueAt.')

async function scheduleError(dueAt: Date, platform: string, recurrence?: z.infer<typeof repeat> | null) {
  const delay = dueAt.getTime() - Date.now()
  if (delay <= 0) return 'Error: choose a future time.'
  if (platform === 'whatsapp' && (recurrence || delay >= 24 * 3600_000) && !process.env.WHATSAPP_REMINDER_TEMPLATE)
    return 'Error: longer or repeating WhatsApp reminders need an approved template. Offer Telegram instead.'
  if (recurrence) {
    const zone = await query(db.execute(sql`select 1 from pg_timezone_names where name = ${recurrence.timeZone}`))
    if (!zone.rows.length) return 'Error: choose a valid IANA time zone.'
  }
}

// Drizzle errors can contain SQL parameters, including the reminder text and phone.
async function query<T>(work: PromiseLike<T>): Promise<T> {
  try { return await work } catch { throw new Error('Reminder storage is unavailable.') }
}

export function reminderTools(ctx: SandboxToolContext) {
  const pending = and(eq(reminders.clerkUserId, ctx.userId), eq(reminders.status, 'pending'))
  const fields = { id: reminders.id, text: reminders.body, dueAt: reminders.dueAt, platform: reminders.platform, recurrence: reminders.recurrence }
  return [
    defineTool({
      name: 'create_reminder', description: 'Schedule a one-time or repeating personal reminder in this chat. Write the message as it should appear when due.',
      parameters: z.object({ text: body, dueAt: due, recurrence: repeat.optional() }),
      handler: ({ text, dueAt, recurrence }, { step, callId }) => durable(step, 'create_reminder', async () => {
        const date = new Date(dueAt)
        const error = await scheduleError(date, ctx.channel.platform, recurrence)
        if (error) return error
        await query(db.insert(reminders).values({ id: callId, clerkUserId: ctx.userId, platform: ctx.channel.platform,
          target: ctx.target, body: text, dueAt: date, recurrence: recurrence && { ...recurrence, anchor: dueAt } }).onConflictDoNothing())
        return JSON.stringify({ id: callId, text, dueAt, recurrence })
      }),
    }),
    defineTool({
      name: 'list_reminders', description: 'List pending reminders across this user’s linked chats.',
      parameters: z.object({}),
      handler: (_, { step }) => durable(step, 'list_reminders', async () =>
        JSON.stringify(await query(db.select(fields).from(reminders).where(pending).orderBy(asc(reminders.dueAt))))),
    }),
    defineTool({
      name: 'edit_reminder', description: 'Change a pending reminder or its entire series. Supply dueAt to move the series. Set recurrence to null to make it one-time. Keep its original delivery channel.',
      parameters: z.object({ id, text: body.optional(), dueAt: due.optional(), recurrence: repeat.nullable().optional() }),
      handler: ({ id, text, dueAt, recurrence }, { step }) => durable(step, 'edit_reminder', async () => {
        if (!text && !dueAt && recurrence === undefined) return 'Error: specify the change.'
        const where = and(pending, eq(reminders.id, id))
        const [row] = await query(db.select(fields).from(reminders).where(where))
        if (!row) return 'Error: pending reminder not found.'
        const date = dueAt ? new Date(dueAt) : undefined
        const rule = recurrence === undefined ? row.recurrence : recurrence
        const changingSchedule = !!date || recurrence !== undefined
        const first = date ?? row.dueAt
        const error = changingSchedule && await scheduleError(first, row.platform, rule)
        if (error) return error
        const [updated] = await query(db.update(reminders).set({ body: text, dueAt: date, attempts: 0,
          recurrence: changingSchedule ? rule && { ...rule, anchor: first.toISOString() } : undefined,
        }).where(and(where, eq(reminders.dueAt, row.dueAt))).returning(fields))
        return updated ? JSON.stringify(updated) : 'Error: reminder changed. List reminders again.'
      }),
    }),
    defineTool({
      name: 'cancel_reminder', description: 'Cancel a pending personal reminder and all its future occurrences.',
      parameters: z.object({ id }),
      handler: ({ id }, { step }) => durable(step, 'cancel_reminder', async () => {
        const rows = await query(db.update(reminders).set({ status: 'cancelled' })
          .where(and(pending, eq(reminders.id, id))).returning({ id: reminders.id }))
        return rows.length ? 'Cancelled.' : 'Error: pending reminder not found.'
      }),
    }),
  ]
}
