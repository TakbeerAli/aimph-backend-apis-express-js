import { z } from 'zod';

/** The conversation so far, oldest first; the last message is the new question. */
export const chatBody = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(1500),
      }),
    )
    .min(1)
    .max(30)
    .refine((list) => list[list.length - 1]?.role === 'user', {
      message: 'The last message must be the question.',
    }),
});
export type ChatInput = z.infer<typeof chatBody>;
