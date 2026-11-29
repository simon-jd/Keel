import { z } from 'zod';

export const taskStatusSchema = z.enum(['working', 'input_required', 'completed', 'failed', 'cancelled']);

export const taskHandleSchema = z.object({
  taskId: z.uuid(),
  status: taskStatusSchema,
  ttlMs: z.number().int().nonnegative(),
  pollIntervalMs: z.number().int().nonnegative(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  statusMessage: z.string().optional(),
  inputRequests: z.record(z.string(), z.unknown()).optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.string(), message: z.string().optional() }).strict().optional(),
}).strict();

export const updateTaskParamsSchema = z.object({
  taskId: z.string().min(1),
  inputResponses: z.record(z.string(), z.unknown()),
}).strict();

export const cancelTaskParamsSchema = z.object({
  taskId: z.string().min(1),
}).strict();

export const emptyResultSchema = z.object({}).strict();

export type TaskHandle = z.infer<typeof taskHandleSchema>;
export type TaskStatus = z.infer<typeof taskStatusSchema>;
