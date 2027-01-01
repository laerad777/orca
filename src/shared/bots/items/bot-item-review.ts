import * as z from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

/** One waiting question event at one item version, on the host that owns the item. */
export type BotItemReviewTarget = { botId: string; uid: string; version: number; askId: string }

/** Everything the owner reads before answering, read in one snapshot. */
export type BotItemReview = {
  target: BotItemReviewTarget
  /** SHA-256 of the rest of this review; the answer's transaction works it out again. */
  digest: string
  number: number
  title: string
  description: string | null
  doneMeans: string | null
  answerChatId: string
  questionText: string
  questions: readonly {
    prompt: string
    options: readonly { label: string; detail?: string }[]
    multi: boolean
    open: boolean
  }[]
}

/** `runtimeId`: the host process that read it, the only one that takes an answer to it. */
export type HostedBotItemReview = BotItemReview & { botName: string; runtimeId: string }

export const HostedBotItemReviewSchema: z.ZodType<HostedBotItemReview, unknown> = lazyZodSchema(
  () =>
    z.object({
      target: z.object({
        botId: z.string().min(1),
        uid: z.string().min(1),
        version: z.int().nonnegative(),
        askId: z.string().min(1)
      }),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      number: z.int().positive(),
      title: z.string(),
      description: z.string().nullable(),
      doneMeans: z.string().nullable(),
      answerChatId: z.string().min(1),
      questionText: z.string(),
      questions: z
        .array(
          z.object({
            prompt: z.string(),
            options: z.array(z.object({ label: z.string(), detail: z.string().exactOptional() })),
            multi: z.boolean(),
            open: z.boolean()
          })
        )
        .min(1),
      botName: z.string(),
      runtimeId: z.string().min(1)
    })
)
