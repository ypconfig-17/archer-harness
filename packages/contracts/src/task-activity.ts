/** 活动是模型声明的工作目标与进展语义；只用于展示分段，不控制调度或证明外部成果。 */
import { z } from 'zod';

export const ActivityDeclarationSchema = z
  .object({
    activityId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,80}$/)
      .optional(),
    name: z.string().trim().min(1).max(120),
    status: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(500).optional(),
    newActivity: z.boolean().optional(),
  })
  .strict();

export const TaskActivitySchema = z
  .object({
    activityId: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
    name: z.string().trim().min(1).max(120),
    status: z.string().trim().min(1).max(200),
    summary: z.string().trim().max(500).optional(),
    revision: z.number().int().positive().safe(),
    isNew: z.boolean(),
  })
  .strict();

export type ActivityDeclaration = z.infer<typeof ActivityDeclarationSchema>;
export type TaskActivity = z.infer<typeof TaskActivitySchema>;
