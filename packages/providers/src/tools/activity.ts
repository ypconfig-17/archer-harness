/** 活动声明从本轮已提交历史推导活动边界与版本，不在 Provider 内维护可变状态。 */
import {
  ActivityDeclarationSchema,
  OperationRejected,
  TaskActivitySchema,
  type JsonObject,
  type OperationContext,
  type TaskActivity,
} from '@archer/contracts';
import { isRecord } from './input.js';
import { TOOL_ACTIVITY_INVALID } from './prompt.js';

/**
 * 依据本轮已提交的活动历史确定当前声明属于已有活动更新还是开启新活动：
 * 1. 首次声明总是开启首个活动；
 * 2. 显式传入 newActivity=true、切换了 activityId，或未指定 activityId 且主要目标 name 变化时，开启新活动；
 * 3. 其余情况视为对当前活动的原地状态更新，保持 activityId 稳定并递增 revision。
 */
export function activityResult(input: unknown, previous: readonly TaskActivity[] = []): JsonObject {
  const parsed = ActivityDeclarationSchema.safeParse(input);
  if (!parsed.success) throw new OperationRejected(TOOL_ACTIVITY_INVALID);
  const declaration = parsed.data;
  const latest = previous.at(-1);

  let activityId: string;
  let revision: number;
  let isNew: boolean;

  if (!latest) {
    activityId = declaration.activityId ?? 'act-1';
    revision = 1;
    isNew = true;
  } else {
    const requestedId = declaration.activityId;
    const switchedByName = requestedId === undefined && declaration.name !== latest.name;

    if (requestedId !== undefined && requestedId !== latest.activityId) {
      activityId = requestedId;
      const existing = [...previous].reverse().find((item) => item.activityId === activityId);
      revision = existing ? existing.revision + 1 : 1;
      isNew = !existing;
    } else if (declaration.newActivity === true || switchedByName) {
      // 显式身份可占用自动编号，分配时跳过已用编号，避免新目标合并到旧活动。
      const distinctIds = new Set(previous.map((item) => item.activityId));
      let next = distinctIds.size + 1;
      while (distinctIds.has(`act-${next}`)) next += 1;
      activityId = `act-${next}`;
      revision = 1;
      isNew = true;
    } else {
      activityId = latest.activityId;
      revision = latest.revision + 1;
      isNew = false;
    }
  }

  const activity = TaskActivitySchema.parse({
    activityId,
    name: declaration.name,
    status: declaration.status,
    ...(declaration.summary ? { summary: declaration.summary } : {}),
    revision,
    isNew,
  });

  return {
    output: activity.isNew
      ? `Activity "${activity.name}" started (${activity.activityId}).`
      : `Activity "${activity.name}" updated (${activity.activityId} r${activity.revision}).`,
    metadata: { activity },
  };
}

/** 只读取固定能力来源的成功结果；失败、未知及其他 Turn 不推进活动历史。 */
export function committedActivities(context: OperationContext): TaskActivity[] {
  if (!context.history || !context.call) {
    throw new OperationRejected(
      'Activity updates require committed turn history.',
      'PERMISSION_DENIED',
    );
  }
  const activities: TaskActivity[] = [];
  let offset: number | undefined;
  do {
    const page = context.history.list({
      turnId: context.call.turnId,
      target: context.call.target,
      offset,
    });
    for (const call of page.calls) {
      if (call.isError) continue;
      let content = '';
      let readOffset: number | undefined;
      do {
        const result = context.history.read({
          turnId: context.call.turnId,
          callId: call.callId,
          offset: readOffset,
          limit: 8192,
        });
        content += result.content;
        readOffset = result.nextOffset;
        if (content.length > 131072) {
          throw new OperationRejected('Committed activity exceeds the size limit.', 'CONFLICT');
        }
      } while (readOffset !== undefined);
      const value: unknown = JSON.parse(content);
      const metadata = isRecord(value) ? value.metadata : undefined;
      const parsed = TaskActivitySchema.safeParse(
        isRecord(metadata) ? metadata.activity : undefined,
      );
      if (!parsed.success) {
        throw new OperationRejected('Committed activity format is invalid.', 'CONFLICT');
      }
      activities.push(parsed.data);
    }
    offset = page.nextOffset;
  } while (offset !== undefined);
  return activities;
}
