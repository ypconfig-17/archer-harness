/**
 * Archer Harness — 单个 Agent 的串行提交与执行
 *
 * 所有事实先经纯决策生成草稿，开始事实提交成功后才调用能力。
 * 每个 Agent 一把提交锁；Effect 执行在锁外进行，结果回到锁内收束。
 */

import { channel } from 'node:diagnostics_channel';
import { SKILL, TOOL } from '@archer/camp';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type {
  AbortOptions,
  AgentEvent,
  AgentExecution,
  AgentInput,
  AgentJournal,
  AgentSnapshot,
  AgentSummary,
  Camp,
  CapabilityRef,
  ErrorData,
  EventReadInput,
  FollowUpOptions,
  HumanReply,
  HumanTarget,
  HumanToken,
  InferenceChunk,
  InferenceProgress,
  PromptOptions,
  ReadOptions,
  ReconcileInput,
  Snapshot,
  SteerOptions,
  SubmitOptions,
  TurnEvent,
  TurnLimits,
  TurnRef,
  TurnSnapshot,
  WaitOptions,
  WatchOptions,
} from '@archer/contracts';
import {
  AgentInputSchema,
  ArcherError,
  InferConfigSchema,
  InferenceChunkSchema,
  InputSourceSchema,
  ExecutionPolicySchema,
  TurnLimitsSchema,
  canonicalJson,
  freezeSnapshot,
  isTerminalTurnStatus,
} from '@archer/contracts';
import type {
  AcceptedInput,
  PromptFrame,
  SessionAgentPolicy,
  SessionContext,
  SessionDecision,
  SessionEffect,
  SessionState,
  SessionTurn,
} from '@archer/agent';
import {
  abortDecision,
  acceptInputDecision,
  activeTurnOf,
  agentSnapshot,
  buildAgentComputation,
  canConsumeQueuedInput,
  clearQueueDecision,
  compose,
  configureExecutionDecision,
  consumeQueuedDecision,
  DraftBuilder,
  ExecutionSuspended,
  humanReplyDecision,
  pendingEffectsOf,
  projectTurnOutcome,
  previewInputAcceptance,
  reconcileDecision,
  recoverDecision,
  removeDecision,
  renameDecision,
  resumeQueueDecision,
  runAgent,
  settleTurnCancellation,
  steerDecision,
  suspendEffectDecision,
  turnSnapshot,
  unapplySteering,
  type Handler,
  type TurnResult,
} from '@archer/agent';
import {
  createBaseHandler,
  withAdmission,
  withAudit,
  withAuthorization,
  withDurability,
  withHumanInteraction,
  withModelAccounting,
  withProgress,
  withResource,
  type HandlerContext,
  type SessionStore,
  type SessionTransaction,
} from '@archer/handler';
import { workspaceFiles } from '@archer/providers';
import { withPreparedPrompt, type PromptCoordinatorHost } from './session-prompt.js';
import {
  STALE_PROMPT,
  SUSPEND_TTL_MS,
  TERMINAL_TURN_FACTS,
  eventWindow,
  mapError,
  turnFailure,
  type PromptPreparation,
  type SessionRuntimeOptions,
  type Waiter,
} from './session-runtime-types.js';

export type { SessionRuntimeOptions } from './session-runtime-types.js';

const MAX_GROUP_COMMIT_BATCH = 64;

interface PendingTransaction<T> {
  readonly run: (
    state: SessionState,
    ctx: { readonly now: number; readonly decisionContext: SessionContext },
  ) => SessionTransaction<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

export class SessionRuntime {
  private state: SessionState;
  private readonly eventsLog: AgentEvent[];
  private readonly turnEvents = new Map<string, TurnEvent[]>();
  private readonly executionPolicy: import('@archer/contracts').ExecutionPolicy;
  private readonly options: SessionRuntimeOptions;
  private readonly journal: AgentJournal;
  private readonly inference: () => CapabilityRef;
  private readonly camp: Camp;
  private readonly preparations: readonly CapabilityRef[];
  private readonly lifecycle = new AbortController();
  private readonly clock: () => number;
  private readonly onError: (error: ArcherError) => void;
  private readonly agentHandler: Handler<HandlerContext>;

  private faultData: ErrorData | null = null;
  private admitted = false;
  private stopping = false;
  private lock: Promise<unknown> = Promise.resolve();
  private readonly promptPreparations = new Set<PromptPreparation>();
  private readonly preparationTasks = new Set<Promise<PromptFrame>>();
  private readonly inFlightControllers = new Set<AbortController>();
  private readonly blocked = new Set<string>();
  private readonly recoveredTurnIds = new Set<string>();
  private pendingBatch: PendingTransaction<unknown>[] | null = null;
  private readonly executions = new Set<Promise<void>>();
  private driving: Promise<void> | null = null;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly wakeups = new Set<() => void>();
  private readonly waiters = new Set<Waiter>();
  private latestProgress: Snapshot<InferenceProgress> | null = null;
  private readonly progressListeners = new Set<
    (progress: Snapshot<InferenceProgress> | null) => void
  >();

  private readonly agentPolicy?: SessionAgentPolicy;

  private get decisionContext(): SessionContext {
    return { now: this.clock(), agentPolicy: this.agentPolicy };
  }

  private readonly promptHost: PromptCoordinatorHost = {
    withLock: (task) => this.withLock(task),
    getState: () => this.state,
    getCamp: () => this.camp,
    getInference: () => this.inference(),
    getPreparations: () => this.preparations,
    getLifecycleSignal: () => this.lifecycle.signal,
    getPromptPreparations: () => this.promptPreparations,
    getPreparationTasks: () => this.preparationTasks,
  };

  constructor(options: SessionRuntimeOptions) {
    this.options = options;
    this.executionPolicy = options.execution ?? ExecutionPolicySchema.parse({});
    this.agentPolicy = options.agentPolicy;
    if ((options.agentPolicy?.id ?? 'function-call') !== options.state.policyId) {
      throw new ArcherError('CONFLICT', 'Agent 策略与持久化声明不一致');
    }
    this.state = options.state;
    this.eventsLog = [...options.events];
    this.indexEvents(options.events);
    this.journal = options.journal;
    this.inference = options.inference;
    this.camp = options.camp;
    this.preparations = options.preparations;
    this.clock = options.clock;
    this.onError = options.onError;
    // 最外层先确认开始事实、授权与借用，内层才开放物理 I/O。批次子项复用可选装饰器。
    const audit = options.onEffectExecuted
      ? [withAudit(options.onEffectExecuted, { agentId: this.id, now: this.clock })]
      : [];
    const store: SessionStore = {
      snapshot: () =>
        this.withLock(async () => ({
          state: this.state,
          admitted: this.admitted,
          stopping: this.stopping,
          fault: this.faultData,
        })),
      transact: (run) => this.enqueueTransaction(run),
    };
    // 生产装配保持执行与观测职责，领域调用参数只由已准入意图确定。
    const base = createBaseHandler(audit);
    this.agentHandler = compose(base, [
      withDurability(store),
      withResource(this.camp, {
        openFiles: workspaceFiles,
        delegate: options.delegate,
        resolveSandbox: options.resolveSandbox,
        clock: this.clock,
        isStopping: () => this.stopping,
        registerInFlight: (controller) => {
          this.inFlightControllers.add(controller);
          return () => {
            this.inFlightControllers.delete(controller);
          };
        },
        markBlocked: (turnId) => {
          this.blocked.add(turnId);
        },
        clearBlocked: (turnId) => {
          this.blocked.delete(turnId);
        },
      }),
      withModelAccounting(store, {
        admitRequest: options.admitRequest,
        clock: this.clock,
        isStopping: () => this.stopping,
      }),
      withHumanInteraction(store, this.clock),
      withAdmission(store, options.authorize),
      withAuthorization(),
      ...audit,
      withProgress((turnId, effectId, chunk, phase, signal) => {
        this.publishProgress(turnId, effectId, chunk, phase, signal);
      }),
    ]);
  }

  get id(): string {
    return this.state.agentId;
  }

  get createKey(): string {
    return this.state.createKey;
  }

  get removed(): boolean {
    return this.state.removed;
  }

  get fault(): ErrorData | null {
    return this.faultData;
  }

  get currentExecution(): AgentExecution {
    if (this.faultData) return 'isolated';
    if (this.blocked.size > 0) return 'blocked';
    return 'ready';
  }

  /** 最近一条已提交事实的时间；取自事件信封，回放后仍可重建，不依赖运行时时钟。 */
  private get lastCommittedAt(): number {
    return this.eventsLog.at(-1)?.ts ?? this.state.createdAt;
  }

  summary(): AgentSummary {
    return {
      id: this.state.agentId,
      createdAt: this.state.createdAt,
      updatedAt: this.lastCommittedAt,
      ...(this.state.title ? { title: this.state.title } : {}),
      seq: this.state.seq,
      activeTurnId: this.state.activeTurnId,
      ...(this.state.allocation ? { owner: this.state.allocation } : {}),
      queuePaused: this.state.queuePaused,
    };
  }

  /** 开放普通准入；容器在恢复前调用，恢复事实同样走串行边界 */
  activate(): void {
    this.admitted = true;
    this.retryBlocked();
  }

  deactivate(): void {
    this.admitted = false;
    for (const listener of this.progressListeners) {
      listener(null);
    }
  }

  // ─────────────────────────────────────────────
  // 串行边界
  // ─────────────────────────────────────────────

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    // 任意直接锁操作（abort / steer / snapshot / shutdown）封口当前尾批，确保严格 FIFO 顺序。
    this.pendingBatch = null;
    const next = this.lock.then(task, task);
    this.lock = next.catch(() => undefined);
    return next;
  }

  private enqueueTransaction<T>(
    run: (
      state: SessionState,
      ctx: { readonly now: number; readonly decisionContext: SessionContext },
    ) => SessionTransaction<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const entry: PendingTransaction<unknown> = {
        run: run as PendingTransaction<unknown>['run'],
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (this.pendingBatch && this.pendingBatch.length < MAX_GROUP_COMMIT_BATCH) {
        this.pendingBatch.push(entry);
        return;
      }
      const batch: PendingTransaction<unknown>[] = [entry];
      // 同步挂入 this.lock 队尾，既不持锁等待他方，又保证不与后续 abort/steer/snapshot 乱序。
      const next = this.lock.then(
        () => this.flushBatch(batch),
        () => this.flushBatch(batch),
      );
      this.lock = next.catch(() => undefined);
      this.pendingBatch = batch;
    });
  }

  private async flushBatch(batch: PendingTransaction<unknown>[]): Promise<void> {
    if (this.pendingBatch === batch) {
      this.pendingBatch = null;
    }

    if (this.faultData) {
      const error = new ArcherError('CONFLICT', '会话已隔离，不能继续提交事务');
      for (const item of batch) item.reject(error);
      return;
    }

    // 事务独立计算并按到达顺序串行演进临时状态，确保后者看到前者的未落盘变更。
    let tempState = this.state;
    const allDrafts: import('@archer/contracts').AgentDraft[] = [];
    const settled: Array<{
      readonly item: PendingTransaction<unknown>;
      readonly result: unknown;
    }> = [];
    let preparationAbortReason: unknown = STALE_PROMPT;
    let hasPreparationAbortReason = false;

    for (const item of batch) {
      try {
        const decisionContext = this.decisionContext;
        const outcome = item.run(tempState, {
          now: decisionContext.now,
          decisionContext,
        });
        if (outcome.kind === 'commit' && outcome.decision.drafts.length > 0) {
          tempState = outcome.decision.state;
          allDrafts.push(...outcome.decision.drafts);
          if (outcome.preparationAbortReason !== undefined && !hasPreparationAbortReason) {
            preparationAbortReason = outcome.preparationAbortReason;
            hasPreparationAbortReason = true;
          }
        }
        settled.push({ item, result: outcome.result });
      } catch (error) {
        item.reject(error);
      }
    }

    if (settled.length === 0) return;

    if (allDrafts.length > 0) {
      try {
        await this.commit(
          { state: tempState, drafts: allDrafts },
          hasPreparationAbortReason ? preparationAbortReason : STALE_PROMPT,
        );
      } catch (error) {
        // 物理提交失败时不发布临时 State，并向所有依赖本次提交结果的事务返回失败。
        for (const entry of settled) entry.item.reject(error);
        return;
      }
    }

    for (const entry of settled) {
      entry.item.resolve(entry.result);
    }
  }

  private requireOpen(): void {
    if (!this.admitted) {
      throw new ArcherError('ARCHER_NOT_RUNNING', 'Archer 未处于运行状态', {
        agentId: this.state.agentId,
      });
    }
  }

  private requireWritable(): void {
    if (this.state.removed) {
      throw new ArcherError('NOT_FOUND', `Agent 不存在：${this.state.agentId}`);
    }
    if (this.faultData) {
      throw this.isolatedError();
    }
  }

  private isolatedError(): ArcherError {
    const fault = this.faultData;
    return new ArcherError(
      'AGENT_ISOLATED',
      fault?.message ?? `Agent 已隔离：${this.state.agentId}`,
      {
        agentId: this.state.agentId,
        ...(fault ? { faultCode: fault.code } : {}),
      },
    );
  }

  private isolate(error: unknown): void {
    if (this.faultData) return;
    const data = mapError(error);
    this.faultData = data;
    for (const preparation of this.promptPreparations) {
      preparation.controller.abort(this.isolatedError());
    }
    const reported =
      error instanceof ArcherError
        ? error
        : new ArcherError('INTERNAL', data.message, { agentId: this.state.agentId });
    try {
      this.onError(reported);
    } catch {
      // 宿主错误回调不能反向破坏 Agent 状态
    }
    for (const controller of this.inFlightControllers) controller.abort();
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.reject(this.isolatedError());
    }
    for (const wake of [...this.wakeups]) {
      this.wakeups.delete(wake);
      wake();
    }
  }

  private async commit(
    decision: SessionDecision,
    preparationAbortReason: unknown = STALE_PROMPT,
  ): Promise<AgentEvent[]> {
    if (decision.drafts.length === 0) return [];
    let committed: readonly AgentEvent[];
    try {
      committed = await this.journal.append({
        agentId: this.state.agentId,
        expectedSeq: this.state.seq,
        drafts: decision.drafts,
      });
    } catch (error: unknown) {
      if (
        error instanceof ArcherError &&
        (error.code === 'COMMIT_UNKNOWN' || error.code === 'EVENT_LOG_CORRUPT')
      ) {
        this.isolate(error);
      }
      throw error;
    }
    const last = committed.at(-1);
    if (!last || last.seq !== this.state.seq + decision.drafts.length) {
      const error = new ArcherError('INTERNAL', 'Agent 日志提交结果与决策不一致', {
        agentId: this.state.agentId,
      });
      this.isolate(error);
      throw error;
    }
    this.state = decision.state;
    this.state.seq = last.seq;
    for (const preparation of this.promptPreparations) {
      preparation.controller.abort(preparationAbortReason);
    }
    this.eventsLog.push(...committed);
    this.indexEvents(committed);
    if (this.state.removed) for (const listener of this.progressListeners) listener(null);
    if (this.latestProgress?.phase === 'generating') {
      const effect = this.locateEffect(this.latestProgress.effectId)?.effect;
      if (effect && ['completed', 'failed', 'cancelled', 'unknown'].includes(effect.status)) {
        this.latestProgress = freezeSnapshot({
          ...this.latestProgress,
          phase: effect.status === 'completed' ? 'settled' : 'interrupted',
        });
        for (const listener of this.progressListeners) listener(this.latestProgress);
      }
    }
    this.publish(committed);
    this.options.onCommitted?.(this, committed);
    return [...committed];
  }

  private publish(committed: readonly AgentEvent[]): void {
    for (const event of committed) {
      const snapshot = freezeSnapshot(event);
      for (const listener of [...this.listeners]) {
        try {
          listener(snapshot as AgentEvent);
        } catch {
          // 监听器异常彼此隔离
        }
      }
      if (event.fact.scope === 'turn' && TERMINAL_TURN_FACTS.has(event.fact.event.type)) {
        const turnId = event.fact.turnId;
        this.resolveWaiters(turnId);
      }
    }
    for (const wake of [...this.wakeups]) {
      this.wakeups.delete(wake);
      wake();
    }
  }

  private resolveWaiters(turnId: string): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.turnId !== turnId) continue;
      this.waiters.delete(waiter);
      waiter.resolve();
    }
  }

  // ─────────────────────────────────────────────
  // 输入与 Turn
  // ─────────────────────────────────────────────

  private parseInput(input: AgentInput): AgentInput {
    const parsed = AgentInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ArcherError('INVALID_ARGUMENT', '输入不符合 AgentInput 协议');
    }
    return parsed.data;
  }

  private parseLimits(limits: TurnLimits | undefined): TurnLimits | undefined {
    const parsed = TurnLimitsSchema.safeParse({ ...this.executionPolicy.defaultLimits, ...limits });
    if (!parsed.success) {
      throw new ArcherError('INVALID_ARGUMENT', 'TurnLimits 必须为正整数');
    }
    return parsed.data;
  }

  private async submit(
    command: 'prompt' | 'send' | 'followUp',
    input: AgentInput,
    options: SubmitOptions,
  ): Promise<{ turnId: string | null }> {
    const parsedInput = this.parseInput(input);
    const requestId = options.requestId ?? randomUUID();
    const acceptedRequest = this.state.requests.get(requestId);
    const limits = this.state.allocation
      ? TurnLimitsSchema.parse(options.limits ?? {})
      : acceptedRequest && options.limits === undefined
        ? acceptedRequest.limits
        : this.parseLimits(options.limits);
    const inference =
      options.inference === undefined ? undefined : InferConfigSchema.safeParse(options.inference);
    if (inference && !inference.success) {
      throw new ArcherError('INVALID_ARGUMENT', '推理配置不合法');
    }
    const source =
      options.source === undefined ? undefined : InputSourceSchema.safeParse(options.source);
    if (source && !source.success) {
      throw new ArcherError('INVALID_ARGUMENT', '输入来源不合法');
    }
    const allowShell = options.allowShell === true;
    const commandMode = options.commandMode ?? 'ask';
    if (!['ask', 'auto', 'full'].includes(commandMode)) {
      throw new ArcherError('INVALID_ARGUMENT', '命令模式不合法');
    }
    const allocation = this.state.allocation;
    if (
      allocation &&
      (command !== 'send' ||
        options.requestId !== allocation.requestId ||
        canonicalJson(parsedInput) !== canonicalJson(allocation.input) ||
        canonicalJson(options.source ?? null) !== canonicalJson(allocation.source) ||
        canonicalJson(limits ?? null) !== canonicalJson(allocation.limits) ||
        allowShell !== allocation.allowShell ||
        commandMode !== allocation.commandMode ||
        options.inference !== undefined)
    ) {
      throw new ArcherError('PERMISSION_DENIED', '受委托 Agent 只接受已分配的原始请求');
    }
    const base: Omit<AcceptedInput, 'promptFrame'> = {
      command,
      requestId,
      input: parsedInput,
      ...(source?.success ? { source: source.data } : {}),
      allowShell,
      commandMode,
      ...(limits ? { limits } : {}),
      ...(inference?.success ? { inference: inference.data } : {}),
    };
    // 接受事实单独提交。提示词仍在锁外准备，准备完由队列消费创建 Turn。
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const preview = previewInputAcceptance(this.state, base);
      if (!preview.ok) throw preview.error;
      if (preview.value.kind === 'duplicate') return;
      const decision = acceptInputDecision(this.state, base, this.decisionContext, true);
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value.decision);
    });
    await this.maybeConsumeQueue();
    return { turnId: this.state.requests.get(requestId)?.turnId ?? null };
  }

  async send(input: AgentInput, options: SubmitOptions = {}): Promise<TurnRef> {
    const { turnId } = await this.submit('send', input, options);
    if (!turnId) {
      throw new ArcherError('INTERNAL', 'send 未创建 Turn', { agentId: this.state.agentId });
    }
    return { agentId: this.state.agentId, turnId };
  }

  async prompt(input: AgentInput, options: PromptOptions = {}): Promise<void> {
    if (options.signal?.aborted) {
      throw new ArcherError('ABORTED', '等待已取消');
    }
    const { turnId } = await this.submit('prompt', input, options);
    if (!turnId) {
      throw new ArcherError('INTERNAL', 'prompt 未创建 Turn', { agentId: this.state.agentId });
    }
    await this.wait(turnId, options.signal ? { signal: options.signal } : {});
  }

  async followUp(input: AgentInput, options: FollowUpOptions = {}): Promise<void> {
    await this.submit('followUp', input, options);
  }

  async steer(input: AgentInput, options: SteerOptions = {}): Promise<void> {
    if (this.state.allocation)
      throw new ArcherError('PERMISSION_DENIED', '一次性委托不接受额外输入');
    const parsedInput = this.parseInput(input);
    const source =
      options.source === undefined ? undefined : InputSourceSchema.safeParse(options.source);
    if (source && !source.success) {
      throw new ArcherError('INVALID_ARGUMENT', '输入来源不合法');
    }
    const requestId = options.requestId ?? randomUUID();
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = steerDecision(
        this.state,
        parsedInput,
        {
          requestId,
          ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
          ...(source?.success ? { source: source.data } : {}),
        },
        this.decisionContext,
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
      const active = activeTurnOf(this.state);
      if (active) this.blocked.delete(active.turnId);
    });
    this.driveTurn();
  }

  async abort(options: AbortOptions = {}): Promise<void> {
    const requestId = options.requestId ?? randomUUID();
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = abortDecision(
        this.state,
        {
          requestId,
          ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
        },
        this.decisionContext,
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value, new ArcherError('ABORTED', '输入准备已取消'));
      for (const controller of this.inFlightControllers) controller.abort();
    });
    this.driveTurn();
  }

  async wait(turnId: string, options: WaitOptions = {}): Promise<void> {
    const signal = options.signal;
    while (true) {
      const turn = this.state.turns.get(turnId);
      if (!turn) {
        throw new ArcherError('NOT_FOUND', `Turn 不存在：${turnId}`, { turnId });
      }
      if (isTerminalTurnStatus(turn.status)) {
        const failure = turnFailure(turn);
        if (failure) throw failure;
        return;
      }
      if (this.faultData) throw this.isolatedError();
      if (signal?.aborted) throw new ArcherError('ABORTED', '等待已取消');
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = { turnId, resolve, reject };
        const onAbort = (): void => {
          this.waiters.delete(waiter);
          reject(new ArcherError('ABORTED', '等待已取消'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        const settle = (): void => {
          signal?.removeEventListener('abort', onAbort);
        };
        const originalResolve = waiter.resolve;
        const originalReject = waiter.reject;
        waiter.resolve = (): void => {
          settle();
          originalResolve();
        };
        waiter.reject = (error: unknown): void => {
          settle();
          originalReject(error);
        };
        this.waiters.add(waiter);
      });
    }
  }

  /** 观察与执行分离；失败只认终态事实，中断只代表观察停止。 */
  async observe(
    turnId: string,
    options: import('@archer/contracts').ObserveOptions = {},
  ): Promise<Snapshot<import('@archer/contracts').TurnOutcome>> {
    const timeoutMs = options.timeoutMs ?? this.executionPolicy.observationTimeoutMs;
    const cancellationTimeoutMs =
      options.cancellationTimeoutMs ?? this.executionPolicy.cancellationTimeoutMs;
    if (
      timeoutMs !== undefined &&
      (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    ) {
      throw new ArcherError('INVALID_ARGUMENT', '观察期限必须为正有限整数');
    }
    if (
      !Number.isSafeInteger(cancellationTimeoutMs) ||
      cancellationTimeoutMs <= 0 ||
      cancellationTimeoutMs > 2_147_483_647
    ) {
      throw new ArcherError('INVALID_ARGUMENT', '观察期限必须为正有限整数');
    }
    const known = await this.turns.result(turnId);
    if (known) return known;
    if (!this.state.turns.has(turnId)) {
      throw new ArcherError('NOT_FOUND', `Turn 不存在：${turnId}`, { turnId });
    }
    const waiting = new AbortController();
    const unsubscribe = this.subscribe((event) => {
      if (event.fact.scope !== 'turn' || event.fact.turnId !== turnId) return;
      const fact = event.fact.event;
      if (
        options.stopOnWaiting &&
        (fact.type === 'effect.suspended' ||
          fact.type === 'effect.unknown' ||
          (fact.type === 'turn.status' && fact.data.status === 'waiting'))
      )
        waiting.abort();
    });
    const signal = AbortSignal.any([
      ...(timeoutMs !== undefined ? [AbortSignal.timeout(timeoutMs)] : []),
      waiting.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    try {
      if (options.stopOnWaiting && this.state.turns.get(turnId)?.status === 'waiting')
        waiting.abort();
      try {
        await this.wait(turnId, { signal });
      } catch {
        const terminal = await this.turns.result(turnId);
        if (terminal) return terminal;
        if (options.cancelOnAbort) {
          // 取消请求自身不限制等待期限；底层不响应时保留在途执行与未知事实。
          void this.abort({ turnId, reason: 'Owned Turn observation interrupted.' }).catch(
            () => undefined,
          );
          await this.wait(turnId, { signal: AbortSignal.timeout(cancellationTimeoutMs) }).catch(
            () => undefined,
          );
        }
      }
      const result = await this.turns.result(turnId);
      if (result) return result;
      throw new ArcherError('OBSERVATION_INTERRUPTED', '观察已结束，目标 Turn 尚未确认终态', {
        agentId: this.id,
        turnId,
      });
    } finally {
      unsubscribe();
    }
  }

  /** 只供同一 Runtime 装配读取已提交投影；不对 Provider 暴露可变容器。 */
  inspect(): SessionState {
    return this.state;
  }

  get idle(): boolean {
    return (
      !this.state.activeTurnId &&
      this.state.queue.length === 0 &&
      this.executions.size === 0 &&
      this.preparationTasks.size === 0 &&
      this.listeners.size === 0 &&
      this.wakeups.size === 0
    );
  }

  private indexEvents(events: readonly AgentEvent[]): void {
    for (const event of events) {
      if (event.fact.scope !== 'turn') continue;
      const turnId = event.fact.turnId;
      const entries = this.turnEvents.get(turnId) ?? [];
      entries.push({
        id: event.id,
        agentId: event.agentId,
        turnId,
        agentSeq: event.seq,
        seq: event.fact.turnSeq,
        ts: event.ts,
        ...event.fact.event,
      });
      this.turnEvents.set(turnId, entries);
    }
  }

  /** 通用可恢复 CALL 只调用 Handler 的观察接口；纯计算循环不感知 Tool 名称。 */
  async recoverObservations(): Promise<void> {
    const turn = activeTurnOf(this.state);
    if (!turn || turn.cancel || this.stopping || this.faultData) return;
    for (const effect of turn.effects) {
      // 仅对已进入 unknown 的调用发起观察恢复；仍在正常 in-flight 中的 started 由原调用负责收束。
      if (effect.effect.type !== 'CALL' || effect.status !== 'unknown') continue;
      try {
        await this.agentHandler.call({
          id: effect.effectId,
          turnId: turn.turnId,
          input: effect.effect,
          plannedFacts: [],
        });
      } catch (error) {
        if (!(error instanceof ExecutionSuspended))
          this.onError(
            error instanceof ArcherError ? error : new ArcherError('INTERNAL', String(error)),
          );
      }
    }
    this.driveTurn();
  }

  // ─────────────────────────────────────────────
  // 管理命令
  // ─────────────────────────────────────────────

  async configureExecution(
    expectedRevision: number,
    workspaceAccess?: import('@archer/contracts').Workspace['access'],
    commandAuthorization?: import('@archer/contracts').ConfigureExecutionInput['commandAuthorization'],
  ): Promise<void> {
    await this.withLock(async () => {
      this.requireWritable();
      const now = this.clock();
      const approval = commandAuthorization?.approveCommand;
      if (approval) {
        // 凭证只用于进程内校验，不写入配置事实；同一锁内固定原任务与命令。
        const effect = this.pendingTarget(
          { turnId: commandAuthorization.turnId, effectId: approval.effectId },
          'human',
        );
        const expected = Buffer.from(effect.suspended?.resumeTokenHash ?? '', 'hex');
        const actual = createHash('sha256').update(approval.token).digest();
        if (
          !effect.suspended ||
          effect.suspended.expiresAt === undefined ||
          now >= effect.suspended.expiresAt ||
          expected.length !== actual.length ||
          !timingSafeEqual(expected, actual)
        ) {
          throw new ArcherError('CONFLICT', '人工凭证已过期或不匹配，请重新确认');
        }
      }
      const decision = configureExecutionDecision(
        this.state,
        expectedRevision,
        workspaceAccess,
        commandAuthorization,
        { ...this.decisionContext, now },
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
    });
    // 提交成功后驱动主循环继续执行；提交失败或未知沿用 Runtime 的隔离规则。
    this.driveTurn();
  }

  async rename(title: string): Promise<void> {
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = renameDecision(this.state, title, this.decisionContext);
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
      const active = activeTurnOf(this.state);
      if (active) this.blocked.delete(active.turnId);
    });
    this.driveTurn();
  }

  async remove(): Promise<void> {
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = removeDecision(this.state, this.decisionContext);
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
      for (const controller of this.inFlightControllers) controller.abort();
    });
  }

  async resumeQueue(): Promise<void> {
    const requestId = randomUUID();
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = resumeQueueDecision(this.state, requestId, this.decisionContext);
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
    });
    await this.maybeConsumeQueue();
    this.driveTurn();
  }

  async clearQueue(): Promise<void> {
    const requestId = randomUUID();
    await this.withLock(async () => {
      this.requireOpen();
      this.requireWritable();
      const decision = clearQueueDecision(this.state, requestId);
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
      const active = activeTurnOf(this.state);
      if (active) this.blocked.delete(active.turnId);
    });
    this.driveTurn();
  }

  // ─────────────────────────────────────────────
  // 启动恢复
  // ─────────────────────────────────────────────

  async recover(signal?: AbortSignal): Promise<void> {
    const existingActive = activeTurnOf(this.state);
    if (existingActive && !isTerminalTurnStatus(existingActive.status)) {
      this.recoveredTurnIds.add(existingActive.turnId);
    }
    await withPreparedPrompt(
      this.promptHost,
      () => {
        if (this.state.removed || this.stopping || this.faultData) return false;
        return canConsumeQueuedInput(this.state);
      },
      async (promptFrame) => {
        if (this.state.removed || this.stopping || this.faultData) return false;
        const decision = recoverDecision(
          this.state,
          promptFrame ?? { prefix: [], tools: [], preparations: [] },
          this.decisionContext,
        );
        await this.commit(decision);
        return true;
      },
      false,
      signal,
    );
    this.driveTurn();
  }

  async shutdown(): Promise<void> {
    this.admitted = false;
    this.stopping = true;
    this.lifecycle.abort();
    for (const controller of this.inFlightControllers) controller.abort();
    await Promise.allSettled([...this.executions, ...this.preparationTasks]);
    await this.withLock(async () => {});
  }

  retryBlocked(): void {
    if (this.faultData || this.stopping || this.state.removed || !this.admitted) return;
    let hasRetryable = false;
    for (const turnId of [...this.blocked]) {
      const turn = this.state.turns.get(turnId);
      if (!turn || isTerminalTurnStatus(turn.status) || turn.cancel) {
        this.blocked.delete(turnId);
        continue;
      }
      hasRetryable = true;
    }
    if (hasRetryable) {
      this.driveTurn();
    }
  }

  // ─────────────────────────────────────────────
  // 订阅与查询
  // ─────────────────────────────────────────────

  /** 每个订阅者最多缓存一帧累计快照；慢消费者不会堆积 token 队列。 */
  async *watchProgress(options: ReadOptions = {}): AsyncGenerator<Snapshot<InferenceProgress>> {
    this.requireReadable(options);
    let pending = this.latestProgress;
    let wake: (() => void) | undefined;
    const listener = (progress: Snapshot<InferenceProgress> | null) => {
      pending = progress;
      wake?.();
    };
    const abort = () => wake?.();
    this.progressListeners.add(listener);
    options.signal?.addEventListener('abort', abort, { once: true });
    try {
      while (!options.signal?.aborted && this.admitted && !this.state.removed) {
        if (pending) {
          const frame = pending;
          pending = null;
          yield frame;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    } finally {
      this.progressListeners.delete(listener);
      options.signal?.removeEventListener('abort', abort);
    }
  }

  private publishProgress(
    turnId: string,
    effectId: string,
    chunk: InferenceChunk | null,
    phase: InferenceProgress['phase'],
    signal: AbortSignal,
  ): void {
    if (!this.admitted) return;
    if (phase === 'generating') {
      const active = [...this.inFlightControllers].some((c) => c.signal === signal);
      if (!active || this.locateEffect(effectId)?.effect.status !== 'started') {
        return;
      }
    } else if (
      this.latestProgress?.effectId !== effectId ||
      this.latestProgress.phase !== 'generating'
    ) {
      return;
    }
    const source = chunk ?? this.latestProgress;
    if (!source) return;
    const parsed = InferenceChunkSchema.safeParse(source);
    if (!parsed.success) return;
    const frame = freezeSnapshot({
      ...parsed.data,
      agentId: this.id,
      turnId,
      effectId,
      phase,
    });
    // 临时通道诊断只观察实际发布时机，不改变锁、提交或慢消费者合并规则。
    const diagnostics = channel('archer.stream');
    if (diagnostics.hasSubscribers) {
      diagnostics.publish({
        stage: 'Runtime',
        agentId: this.id,
        effectId,
        event: phase,
        content: frame.content.length,
        reasoning: frame.reasoning?.length ?? 0,
      });
    }
    this.latestProgress = frame;
    for (const listener of this.progressListeners) listener(frame);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async getState(options: ReadOptions = {}): Promise<Snapshot<AgentSnapshot>> {
    this.requireReadable(options);
    return freezeSnapshot(
      agentSnapshot(
        this.state,
        this.lastCommittedAt,
        this.currentExecution,
        this.faultData ?? undefined,
      ),
    );
  }

  async events(
    input: EventReadInput = {},
    options: ReadOptions = {},
  ): Promise<readonly Snapshot<AgentEvent>[]> {
    this.requireReadable(options);
    const limit = Math.min(Math.max(input.limit ?? 200, 1), 500);
    return eventWindow(this.eventsLog, input, limit).map((event) => freezeSnapshot(event));
  }

  readonly turns = {
    result: async (
      turnId: string,
      options: ReadOptions = {},
    ): Promise<Snapshot<import('@archer/contracts').TurnOutcome> | null> => {
      this.requireReadable(options);
      const turn = this.state.turns.get(turnId);
      return turn && isTerminalTurnStatus(turn.status)
        ? freezeSnapshot(projectTurnOutcome(this.turnEvents.get(turnId) ?? []))
        : null;
    },
    get: async (
      turnId: string,
      options: ReadOptions = {},
    ): Promise<Snapshot<TurnSnapshot> | null> => {
      this.requireReadable(options);
      const turn = this.state.turns.get(turnId);
      return turn ? freezeSnapshot(turnSnapshot(this.id, turn)) : null;
    },
    findByRequestId: async (
      requestId: string,
      options: ReadOptions = {},
    ): Promise<Snapshot<TurnSnapshot> | null> => {
      this.requireReadable(options);
      const request = this.state.requests.get(requestId);
      if (!request?.turnId) return null;
      if (
        request.command !== 'prompt' &&
        request.command !== 'send' &&
        request.command !== 'followUp'
      ) {
        return null;
      }
      const turn = this.state.turns.get(request.turnId);
      return turn ? freezeSnapshot(turnSnapshot(this.id, turn)) : null;
    },
    list: async (
      input: { beforeAgentSeq?: number; limit?: number } = {},
      options: ReadOptions = {},
    ): Promise<readonly Snapshot<TurnSnapshot>[]> => {
      this.requireReadable(options);
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
      return [...this.state.turns.values()]
        .filter(
          (turn) => input.beforeAgentSeq === undefined || turn.agentSeq < input.beforeAgentSeq,
        )
        .sort((a, b) => b.agentSeq - a.agentSeq)
        .slice(0, limit)
        .map((turn) => freezeSnapshot(turnSnapshot(this.id, turn)));
    },
    events: async (
      turnId: string,
      input: EventReadInput = {},
      options: ReadOptions = {},
    ): Promise<readonly Snapshot<TurnEvent>[]> => {
      this.requireReadable(options);
      const limit = Math.min(Math.max(input.limit ?? 200, 1), 200);
      return eventWindow(this.turnEvents.get(turnId) ?? [], input, limit).map((entry) =>
        freezeSnapshot(entry),
      );
    },
    watch: (turnId: string, options: WatchOptions): AsyncIterable<Snapshot<TurnEvent>> =>
      this.watchTurn(turnId, options),
  };

  private requireReadable(options: ReadOptions = {}): void {
    if (options.signal?.aborted) {
      throw new ArcherError('ABORTED', '读取已取消');
    }
  }

  private async *watchTurn(
    turnId: string,
    options: WatchOptions,
  ): AsyncGenerator<Snapshot<TurnEvent>> {
    if (!this.state.turns.has(turnId)) {
      throw new ArcherError('NOT_FOUND', `Turn 不存在：${turnId}`, { turnId });
    }
    let cursor = options.afterSeq;
    while (true) {
      if (this.faultData) throw this.isolatedError();
      const batch = (this.turnEvents.get(turnId) ?? []).filter((entry) => entry.seq > cursor);
      for (const entry of batch) {
        cursor = entry.seq;
        yield freezeSnapshot(entry);
        if (TERMINAL_TURN_FACTS.has(entry.type)) return;
      }
      const turn = this.state.turns.get(turnId);
      if (!turn) return;
      if (isTerminalTurnStatus(turn.status) && batch.length === 0) return;
      if (options.signal?.aborted) return;
      await this.waitForWake(options.signal);
    }
  }

  async *watchAgent(options: WatchOptions): AsyncGenerator<Snapshot<AgentEvent>> {
    let cursor = options.afterSeq;
    while (true) {
      if (this.faultData) throw this.isolatedError();
      const batch = this.eventsLog.filter((event) => event.seq > cursor);
      for (const event of batch) {
        cursor = event.seq;
        yield freezeSnapshot(event);
        if (event.fact.scope === 'agent' && event.fact.event.type === 'agent.removed') {
          return;
        }
      }
      if (this.state.removed && batch.length === 0) return;
      if (options.signal?.aborted) return;
      await this.waitForWake(options.signal);
    }
  }

  private waitForWake(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    if (this.faultData) return Promise.reject(this.isolatedError());
    return new Promise<void>((resolve, reject) => {
      if (this.faultData) {
        reject(this.isolatedError());
        return;
      }
      const wake = (): void => {
        this.wakeups.delete(wake);
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = (): void => {
        this.wakeups.delete(wake);
        resolve();
      };
      this.wakeups.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ─────────────────────────────────────────────
  // 纯计算 Agent 循环驱动
  // ─────────────────────────────────────────────

  private isConcurrentSafeCall(operation: import('@archer/agent').AgentOperation): boolean {
    if (operation.input.type !== 'CALL' || operation.input.interaction) return false;
    const callInput = operation.input;
    const targetJson = canonicalJson(callInput.target);
    if (callInput.target.contractId === SKILL.id) {
      return this.camp.list(SKILL).some((entry) => canonicalJson(entry.ref) === targetJson);
    }
    if (callInput.target.contractId !== TOOL.id) return false;
    const descriptor = this.camp
      .list(TOOL)
      .find((entry) => canonicalJson(entry.ref) === targetJson);
    return Boolean(
      descriptor &&
      descriptor.metadata.execution === 'read' &&
      !descriptor.metadata.serial &&
      descriptor.metadata.interaction !== 'human',
    );
  }

  private async nextTurnToRun(): Promise<string | null> {
    const activeId = await this.withLock(async () => {
      const turn = activeTurnOf(this.state);
      if (!turn || isTerminalTurnStatus(turn.status) || turn.cancel) return null;
      if (
        pendingEffectsOf(turn).some(
          (item) => item.status === 'suspended' || item.status === 'unknown',
        )
      ) {
        return null;
      }
      if (this.blocked.has(turn.turnId)) return null;
      return turn.turnId;
    });
    if (activeId) return activeId;
    const consumed = await this.consumeNextQueuedInput();
    if (!consumed) return null;
    return this.withLock(async () => activeTurnOf(this.state)?.turnId ?? null);
  }

  private async finishTurn(
    turnId: string,
    result: TurnResult,
  ): Promise<'finished' | 'stale_basis'> {
    return this.withLock(async () => {
      if (this.faultData || this.state.removed) {
        return 'finished';
      }
      const turn = this.state.turns.get(turnId);
      if (!turn || isTerminalTurnStatus(turn.status)) {
        return 'finished';
      }
      if (turn.cancel || turn.status === 'cancelling') {
        const builder = new DraftBuilder(this.state);
        settleTurnCancellation(
          builder,
          turn,
          turn.cancel?.reason ?? 'aborted',
          this.decisionContext,
        );
        await this.commit(builder.finish());
        return 'finished';
      }
      // 新 steer 可以替换成功结论。确定失败已终止本轮计算，反复重算也不会消费输入。
      if (
        result.status === 'completed' &&
        this.state.pendingSteering.some((item) => item.turnId === turnId)
      ) {
        return 'stale_basis';
      }
      const builder = new DraftBuilder(this.state);
      for (const draft of result.drafts) {
        if (draft.scope === 'turn' && draft.event.type === 'turn.failed') {
          // 先折叠策略已消费的输入，再随失败事实收束仍待处理的 steer，保证回放不会遗留待办。
          unapplySteering(builder, turn, draft.event.data.error.message);
        }
        builder.add(draft);
      }
      await this.commit(builder.finish());
      return 'finished';
    });
  }

  private async runLoop(): Promise<void> {
    while (!this.stopping && !this.faultData) {
      const turnId = await this.nextTurnToRun();
      if (!turnId) return;

      const initial = await this.withLock(async () => {
        if (this.stopping || this.faultData || this.state.removed) return null;
        const turn = this.state.turns.get(turnId);
        if (!turn || isTerminalTurnStatus(turn.status) || turn.cancel) return null;

        // 若存在尚未开始的遗留操作且同时有新 steer，先收束这些操作为已取消，让重建后的计算立即消费 steering。
        const unstarted = pendingEffectsOf(turn).filter(
          (item) => item.status === 'created' || item.status === 'resumed',
        );
        if (
          unstarted.length > 0 &&
          this.state.pendingSteering.some((item) => item.turnId === turnId)
        ) {
          const builder = new DraftBuilder(this.state);
          for (const item of unstarted) {
            builder.turn(turnId, {
              type: 'effect.cancelled',
              data: {
                effectId: item.effectId,
                reason: 'Skipped because the user supplied new steering.',
                finishedAt: this.clock(),
              },
            });
          }
          await this.commit(builder.finish());
        }

        const isRecoveredTurn =
          this.recoveredTurnIds.has(turnId) ||
          turn.effects.some((item) => item.status === 'resumed' || item.attempt > 0);
        return {
          computation: buildAgentComputation(this.state, turnId, this.decisionContext),
          isRecoveredTurn,
        };
      });
      if (!initial) return;

      let result: TurnResult;
      try {
        result = await runAgent(initial.computation, this.agentHandler, {
          readAuthoritativeState: () => this.withLock(async () => this.state),
          maxConcurrency: initial.isRecoveredTurn ? 1 : 4,
          isConcurrentRead: (operation) => this.isConcurrentSafeCall(operation),
        });
      } catch (error) {
        if (error instanceof ExecutionSuspended) {
          if (error.reason === 'stale_basis') continue;
          return;
        }
        throw error;
      }

      const finished = await this.finishTurn(turnId, result);
      if (finished === 'stale_basis') continue;
    }
  }

  private driveTurn(): void {
    if (this.faultData || this.stopping || this.driving) {
      return;
    }

    const execution = (this.driving = this.runLoop()
      .catch((error: unknown) => this.isolate(error))
      .finally(() => {
        if (this.driving === execution) {
          this.driving = null;
        }
        this.executions.delete(execution);
        this.options.onIdle?.(this);
        // 防止退出前的微任务间隙有新 Turn 或恢复提交导致唤醒丢失（Missed Wakeup）；等待/未知/阻塞条目不自旋。
        const turn = activeTurnOf(this.state);
        const pending = turn ? pendingEffectsOf(turn) : [];
        const canResumeActive =
          turn &&
          !isTerminalTurnStatus(turn.status) &&
          !turn.cancel &&
          !pending.some((item) => item.status === 'suspended' || item.status === 'unknown') &&
          !this.blocked.has(turn.turnId);
        if (!this.stopping && !this.faultData && canResumeActive) {
          this.driveTurn();
        }
      }));

    this.executions.add(execution);
  }

  private locateEffect(effectId: string): { turn: SessionTurn; effect: SessionEffect } | null {
    for (const turn of this.state.turns.values()) {
      const effect = turn.effects.find((candidate) => candidate.effectId === effectId);
      if (effect) return { turn, effect };
    }
    return null;
  }

  private pendingTarget(input: HumanTarget, kind: 'human' | 'reconcile'): SessionEffect {
    this.requireOpen();
    this.requireWritable();
    const turn = activeTurnOf(this.state);
    const effect = turn?.effects.find((candidate) => candidate.effectId === input.effectId);
    if (
      !turn ||
      turn.turnId !== input.turnId ||
      !effect ||
      turn.pending?.effectId !== input.effectId ||
      turn.pending?.kind !== kind
    ) {
      throw new ArcherError('CONFLICT', '待处理的 Turn 或 Effect 已经改变');
    }
    return effect;
  }

  async issueHumanToken(input: HumanTarget): Promise<HumanToken> {
    return this.withLock(async () => {
      this.pendingTarget(input, 'human');
      const token = randomBytes(32).toString('hex');
      const now = this.clock();
      const expiresAt = now + SUSPEND_TTL_MS;
      const decision = suspendEffectDecision(
        this.state,
        input.effectId,
        createHash('sha256').update(token).digest('hex'),
        expiresAt,
        { now },
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
      return { ...input, token, expiresAt };
    });
  }

  async reply(input: HumanReply): Promise<void> {
    await this.withLock(async () => {
      const effect = this.pendingTarget(input, 'human');
      const now = this.clock();
      const expected = Buffer.from(effect.suspended?.resumeTokenHash ?? '', 'hex');
      const actual = createHash('sha256').update(input.token).digest();
      if (
        !effect.suspended ||
        effect.suspended.expiresAt === undefined ||
        now >= effect.suspended.expiresAt ||
        expected.length !== actual.length ||
        !timingSafeEqual(expected, actual)
      ) {
        throw new ArcherError('CONFLICT', '人工凭证已过期或不匹配，请重新提交回答');
      }
      const decision = humanReplyDecision(
        this.state,
        input.effectId,
        input.approved,
        input.response,
        { ...this.decisionContext, now },
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
    });
    await this.maybeConsumeQueue();
    this.driveTurn();
  }

  async reconcile(input: ReconcileInput): Promise<void> {
    await this.withLock(async () => {
      this.pendingTarget(input, 'reconcile');
      const decision = reconcileDecision(
        this.state,
        input.effectId,
        input.decision,
        this.decisionContext,
      );
      if (!decision.ok) throw decision.error;
      await this.commit(decision.value);
    });
    this.driveTurn();
  }

  // ─────────────────────────────────────────────
  // 队列推进
  // ─────────────────────────────────────────────

  private async maybeConsumeQueue(): Promise<void> {
    const consumed = await this.consumeNextQueuedInput();
    if (consumed) {
      this.driveTurn();
    }
  }

  private async consumeNextQueuedInput(): Promise<boolean> {
    return withPreparedPrompt(
      this.promptHost,
      () => {
        if (!this.admitted || this.faultData || this.stopping || this.state.removed) return false;
        return canConsumeQueuedInput(this.state);
      },
      async (promptFrame) => {
        if (!this.admitted || this.faultData || this.stopping || this.state.removed) return false;
        if (!promptFrame) return false;
        const decision = consumeQueuedDecision(this.state, promptFrame, this.decisionContext);
        if (!decision) return false;
        await this.commit(decision);
        return true;
      },
      false,
    );
  }
}
