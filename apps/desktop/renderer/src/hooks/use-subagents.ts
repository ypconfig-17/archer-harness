/**
 * 子 Agent 关联与实时事件订阅钩子。
 *
 * 复用 ArcherClient（list / events / watch）与 useAgentStreamStore，
 * 按确定性 requestId（`${effectId}:${index}` 或旧日志 `effectId`）精确关联并发子任务，
 * 并严格控制迟到关联轮询上限与 SSE 生命周期释放。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AgentEvent, AgentSummary, Snapshot } from '@archer/contracts';
import { useAgentStreamStore } from '../store/agent-stream';
import type { EffectEntry, TimelineEvent } from '../lib/conversation';
import { delegateResult, delegateTasks, isDelegateEntry } from '../lib/subagent';

export interface SubagentLink {
  readonly childId?: string;
  readonly turnId?: string;
  readonly summary?: Snapshot<AgentSummary>;
  readonly events: readonly TimelineEvent[];
}

export interface SubagentClientLike {
  list(input: {
    parent: { agentId: string; turnId: string };
  }): Promise<readonly Snapshot<AgentSummary>[]>;
  events(
    agentId: string,
    options?: { afterSeq?: number; limit?: number; signal?: AbortSignal },
  ): Promise<readonly Snapshot<AgentEvent>[]>;
  watch(
    agentId: string,
    options: { afterSeq: number; signal?: AbortSignal },
  ): AsyncIterable<Snapshot<AgentEvent>>;
}

const EMPTY_EVENTS: readonly TimelineEvent[] = [];
const TERMINAL_TURN_TYPES = new Set(['turn.completed', 'turn.failed', 'turn.cancelled']);
const DISCOVERY_DELAYS_MS = [400, 800, 1200, 1500] as const;
const MAX_DISCOVERY_ATTEMPTS = 12;

function hasTerminalTurnEvent(events: readonly TimelineEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const fact = events[i]!.fact;
    if (fact.scope === 'turn' && TERMINAL_TURN_TYPES.has(fact.event.type)) {
      return true;
    }
  }
  return false;
}

export function useSubagentTasks({
  agentId,
  entries,
  client,
}: {
  agentId?: string;
  entries: readonly EffectEntry[];
  client?: SubagentClientLike;
}): ReadonlyMap<string, SubagentLink> {
  const resolveClient = async (): Promise<SubagentClientLike | null> => {
    if (client) return client;
    if (typeof window === 'undefined') return null;
    const mod = await import('../lib/api');
    return mod.client;
  };
  const delegateEntries = useMemo(() => entries.filter(isDelegateEntry), [entries]);
  const eventsByAgent = useAgentStreamStore((state) => state.eventsByAgent);
  const appendEvents = useAgentStreamStore((state) => state.appendEvents);

  const [summariesByParentTurn, setSummariesByParentTurn] = useState<
    Record<string, readonly Snapshot<AgentSummary>[]>
  >({});
  const summariesRef = useRef(summariesByParentTurn);
  summariesRef.current = summariesByParentTurn;

  const loadedHistoryRef = useRef<Set<string>>(new Set());
  const subscriptionsRef = useRef<Map<string, AbortController>>(new Map());
  const discoveryAttemptsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    setSummariesByParentTurn({});
    discoveryAttemptsRef.current.clear();
    return () => {
      for (const controller of subscriptionsRef.current.values()) {
        controller.abort();
      }
      subscriptionsRef.current.clear();
    };
  }, [agentId]);

  const parentTurnIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of delegateEntries) ids.add(entry.turnId);
    return [...ids];
  }, [delegateEntries]);

  // 为每个子任务（requestId = `${effectId}:${index}` 或旧 `effectId`）匹配真实 childId / summary。
  const matched = useMemo(() => {
    const result = new Map<
      string,
      { entry: EffectEntry; index: number; childId?: string; summary?: Snapshot<AgentSummary> }
    >();
    for (const entry of delegateEntries) {
      const summaries = summariesByParentTurn[entry.turnId] ?? [];
      for (const task of delegateTasks(entry)) {
        const fromEnd = delegateResult(entry, task.index).agentId;
        const byRequest = summaries.find((item) => item.owner?.requestId === task.requestId);
        const byEndId = fromEnd ? summaries.find((item) => item.id === fromEnd) : undefined;
        const summary = byRequest ?? byEndId;
        const childId = summary?.id ?? fromEnd;
        result.set(task.requestId, { entry, index: task.index, childId, summary });
      }
    }
    return result;
  }, [delegateEntries, summariesByParentTurn]);

  // 1. 关联父子任务：按需调用 client.list({ parent })，对尚未创建完成的活跃子任务做有界重查。
  useEffect(() => {
    if (!agentId || parentTurnIds.length === 0) return;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const getUnresolvedActiveTurns = () => {
      const currentSummaries = summariesRef.current;
      const unresolved = new Set<string>();
      for (const entry of delegateEntries) {
        if (entry.end) continue;
        const list = currentSummaries[entry.turnId] ?? [];
        for (const task of delegateTasks(entry)) {
          const fromEnd = delegateResult(entry, task.index).agentId;
          const matchedTask =
            list.some((item) => item.owner?.requestId === task.requestId) || Boolean(fromEnd);
          if (!matchedTask) {
            unresolved.add(entry.turnId);
            break;
          }
        }
      }
      return unresolved;
    };

    const unresolvedInitial = getUnresolvedActiveTurns();
    const turnsToFetch = parentTurnIds.filter((turnId) => {
      if (!summariesRef.current[turnId]) return true;
      return unresolvedInitial.has(turnId);
    });

    const fetchTurnSummaries = async (turnIds: readonly string[]) => {
      const api = await resolveClient();
      if (!api || cancelled) return;
      await Promise.all(
        turnIds.map(async (turnId) => {
          try {
            const list = await api.list({ parent: { agentId, turnId } });
            if (cancelled) return;
            setSummariesByParentTurn((prev) => {
              const existing = prev[turnId];
              if (
                existing &&
                existing.length === list.length &&
                existing.every((item, i) => item.id === list[i]?.id && item.seq === list[i]?.seq)
              ) {
                return prev;
              }
              return { ...prev, [turnId]: list };
            });
          } catch {
            // 关联查询失败不阻断父时间线展示，后续有界重试或等待终态事件补全。
          }
        }),
      );
    };

    const scheduleRetry = () => {
      const unresolved = getUnresolvedActiveTurns();
      if (cancelled || unresolved.size === 0) return;
      const pendingTurns = [...unresolved].filter(
        (turnId) => (discoveryAttemptsRef.current.get(turnId) ?? 0) < MAX_DISCOVERY_ATTEMPTS,
      );
      if (pendingTurns.length === 0) return;
      const minAttempt = Math.min(
        ...pendingTurns.map((turnId) => discoveryAttemptsRef.current.get(turnId) ?? 0),
      );
      const delay =
        DISCOVERY_DELAYS_MS[Math.min(minAttempt, DISCOVERY_DELAYS_MS.length - 1)] ?? 1500;
      retryTimer = setTimeout(async () => {
        if (cancelled) return;
        for (const turnId of pendingTurns) {
          discoveryAttemptsRef.current.set(
            turnId,
            (discoveryAttemptsRef.current.get(turnId) ?? 0) + 1,
          );
        }
        await fetchTurnSummaries(pendingTurns);
        scheduleRetry();
      }, delay);
    };

    if (turnsToFetch.length > 0) {
      void fetchTurnSummaries(turnsToFetch).then(() => {
        if (!cancelled) scheduleRetry();
      });
    } else {
      scheduleRetry();
    }

    return () => {
      cancelled = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [agentId, client, delegateEntries, parentTurnIds]);

  // 2. 并发拉取/订阅全部已关联子 Agent，终态后停止 SSE 并保留历史。
  useEffect(() => {
    if (!agentId || delegateEntries.length === 0) return;

    const activeChildIds = new Set<string>();
    for (const info of matched.values()) {
      const childId = info.childId;
      if (!childId) continue;

      const cached = useAgentStreamStore.getState().eventsByAgent[childId] ?? EMPTY_EVENTS;
      const childTerminal = hasTerminalTurnEvent(cached);
      const taskResult = delegateResult(info.entry, info.index);
      const childSettled =
        Boolean(info.entry.end) || Boolean(taskResult.status && taskResult.status !== 'running');
      const childActive = !childSettled && !childTerminal;
      if (childActive) activeChildIds.add(childId);

      if (!childActive && !loadedHistoryRef.current.has(childId) && cached.length === 0) {
        loadedHistoryRef.current.add(childId);
        void resolveClient()
          .then((api) => (api ? api.events(childId, { limit: 500 }) : []))
          .then((page) => {
            if (page.length > 0) appendEvents(childId, page);
          })
          .catch(() => {
            loadedHistoryRef.current.delete(childId);
          });
      }

      if (childActive && !subscriptionsRef.current.has(childId)) {
        const controller = new AbortController();
        subscriptionsRef.current.set(childId, controller);

        void (async () => {
          try {
            const api = await resolveClient();
            if (!api || controller.signal.aborted) return;
            if (!loadedHistoryRef.current.has(childId) && cached.length === 0) {
              loadedHistoryRef.current.add(childId);
              const initial = await api.events(childId, {
                limit: 500,
                signal: controller.signal,
              });
              if (controller.signal.aborted) return;
              if (initial.length > 0) appendEvents(childId, initial);
            }

            let cursor = useAgentStreamStore.getState().eventsByAgent[childId]?.at(-1)?.seq ?? 0;

            for await (const event of api.watch(childId, {
              afterSeq: cursor,
              signal: controller.signal,
            })) {
              if (controller.signal.aborted) break;
              appendEvents(childId, [event]);
              cursor = Math.max(cursor, event.seq);
              const isTerminalTurn =
                event.fact.scope === 'turn' && TERMINAL_TURN_TYPES.has(event.fact.event.type);
              const isRemoved =
                event.fact.scope === 'agent' && event.fact.event.type === 'agent.removed';
              if (isTerminalTurn || isRemoved) {
                break;
              }
            }

            if (!controller.signal.aborted) {
              const latest =
                useAgentStreamStore.getState().eventsByAgent[childId]?.at(-1)?.seq ?? cursor;
              const tail = await api.events(childId, {
                afterSeq: latest,
                limit: 500,
                signal: controller.signal,
              });
              if (!controller.signal.aborted && tail.length > 0) {
                appendEvents(childId, tail);
              }
            }
          } catch {
            // 订阅中止或网络异常时静默收尾；若父调用仍在运行，下次事件刷新仍可重建。
          } finally {
            if (subscriptionsRef.current.get(childId) === controller) {
              subscriptionsRef.current.delete(childId);
            }
          }
        })();
      }
    }

    for (const [childId, controller] of subscriptionsRef.current.entries()) {
      if (!activeChildIds.has(childId)) {
        controller.abort();
        subscriptionsRef.current.delete(childId);
      }
    }
  }, [agentId, appendEvents, client, delegateEntries, matched]);

  return useMemo(() => {
    const links = new Map<string, SubagentLink>();
    for (const [requestId, info] of matched.entries()) {
      const childId = info.childId;
      const result = delegateResult(info.entry, info.index);
      links.set(requestId, {
        ...(childId ? { childId } : {}),
        ...(result.turnId ? { turnId: result.turnId } : {}),
        ...(info.summary ? { summary: info.summary } : {}),
        events: childId ? (eventsByAgent[childId] ?? EMPTY_EVENTS) : EMPTY_EVENTS,
      });
    }
    return links;
  }, [eventsByAgent, matched]);
}
