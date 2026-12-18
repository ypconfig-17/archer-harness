import { createHash } from 'node:crypto';
import { validateWorkspace } from '@archer/providers';
/**
 * Archer Harness — AgentManager 实现
 *
 * 管理器只维护已在线的会话运行时；创建、删除与执行配置变更都先提交事实。
 * 句柄不持有额外状态，所有查询回到对应的 SessionRuntime。
 */

import type {
  Agent,
  AgentAllocation,
  DelegateInput,
  ExecutionPolicy,
  ObserveOptions,
  TurnOutcome,
  InferenceProgress,
  HumanTarget,
  HumanToken,
  HumanReply,
  ReconcileInput,
  AgentEvent,
  AgentInput,
  AgentJournal,
  AgentListInput,
  AgentManager,
  AgentSnapshot,
  AgentSummary,
  CommandMode,
  CreateAgentOptions,
  EffectExecutionRecord,
  EventReadInput,
  InputOptions,
  JsonObject,
  ReadOptions,
  RenameAgentInput,
  ConfigureExecutionInput,
  Snapshot,
  SteerOptions,
  SubmitOptions,
  PromptOptions,
  AbortOptions,
  TurnQueries,
  TurnRef,
  WaitOptions,
  WatchOptions,
} from '@archer/contracts';
import {
  ArcherError,
  CreateAgentOptionsSchema,
  RenameAgentInputSchema,
  ConfigureExecutionSchema,
  canonicalJson,
  freezeSnapshot,
  DelegateInputSchema,
  ExecutionPolicySchema,
  isTerminalTurnStatus,
  OperationRejected,
} from '@archer/contracts';
import {
  createAgentDecision,
  replayAgent,
  turnModel,
  DELEGATED_AGENT_INSTRUCTIONS,
  type SessionState,
} from '@archer/agent';
import { SessionRuntime } from './session-runtime.js';
import { SANDBOX, scopeCamp, intersectScope } from '@archer/camp';
import { summarizeTurnUsage } from '@archer/handler';
import { awaitSignal } from './dependencies.js';
import type { Camp, CapabilityRef } from '@archer/contracts';

export interface AgentManagerOptions {
  execution?: Partial<ExecutionPolicy>;
  journal: AgentJournal;
  inference: () => CapabilityRef;
  camp: Camp;
  preparations: readonly CapabilityRef[];
  clock: () => number;
  onError: (error: ArcherError) => void;
  onEffectExecuted?: (record: EffectExecutionRecord) => void;
}

function declarationKey(
  instructions: string,
  inference: unknown,
  workspace: CreateAgentOptions['workspace'],
  scope: CreateAgentOptions['scope'],
): string {
  return canonicalJson({
    instructions,
    ...(workspace ? { workspace } : {}),
    ...(scope ? { scope } : {}),
    inference: (inference ?? {}) as JsonObject,
  });
}

const COMMAND_MODE_RANK: Record<CommandMode, number> = { ask: 0, auto: 1, full: 2 };

function assertReadable(options: ReadOptions | undefined): void {
  if (options?.signal?.aborted) {
    throw new ArcherError('ABORTED', '读取已取消');
  }
}

class AgentHandle implements Agent {
  constructor(
    private readonly registry: AgentRegistry,
    readonly id: string,
  ) {}
  private use<T>(run: (runtime: SessionRuntime) => Promise<T>): Promise<T> {
    return this.registry.access(this.id, run);
  }
  readonly turns: TurnQueries = {
    get: (id, options) => this.use((runtime) => runtime.turns.get(id, options)),
    findByRequestId: (id, options) =>
      this.use((runtime) => runtime.turns.findByRequestId(id, options)),
    list: (input, options) => this.use((runtime) => runtime.turns.list(input, options)),
    events: (id, input, options) => this.use((runtime) => runtime.turns.events(id, input, options)),
    result: (id, options) => this.use((runtime) => runtime.turns.result(id, options)),
    watch: (id, options) => this.registry.watchTurn(this.id, id, options),
  };
  prompt(input: AgentInput, options?: PromptOptions): Promise<void> {
    return this.use((runtime) => runtime.prompt(input, options));
  }
  send(input: AgentInput, options?: SubmitOptions): Promise<TurnRef> {
    return this.use((runtime) => runtime.send(input, options));
  }
  steer(input: AgentInput, options?: SteerOptions): Promise<void> {
    return this.use((runtime) => runtime.steer(input, options));
  }
  followUp(input: AgentInput, options?: InputOptions): Promise<void> {
    return this.use((runtime) => runtime.followUp(input, options));
  }
  abort(options?: AbortOptions): Promise<void> {
    return this.use((runtime) => runtime.abort(options));
  }
  wait(id: string, options?: WaitOptions): Promise<void> {
    return this.use((runtime) => runtime.wait(id, options));
  }
  observe(id: string, options?: ObserveOptions): Promise<Snapshot<TurnOutcome>> {
    return this.use((runtime) => runtime.observe(id, options));
  }
  getState(options?: ReadOptions): Promise<Snapshot<AgentSnapshot>> {
    return this.use((runtime) => runtime.getState(options));
  }
  events(input?: EventReadInput, options?: ReadOptions): Promise<readonly Snapshot<AgentEvent>[]> {
    return this.use((runtime) => runtime.events(input, options));
  }
  subscribe(listener: (event: AgentEvent) => void): () => void {
    return this.registry.subscribe(this.id, listener);
  }
}

/** 仅缓存已完成实例的轻量事实投影；消息、Effect 与原始事件仍只在 Journal 中保留。 */
interface ParkedAgent {
  summary: AgentSummary;
  allocation: AgentAllocation;
  chargedTokens: number | null;
}

export class AgentRegistry implements AgentManager {
  private readonly runtimeById = new Map<string, SessionRuntime>();
  private readonly handleById = new Map<string, AgentHandle>();
  private readonly recoveryErrors = new Map<string, ArcherError>();
  private managerOptions: AgentManagerOptions | null = null;
  private active = false;
  private execution = ExecutionPolicySchema.parse({});
  private readonly parked = new Map<string, ParkedAgent>();
  // 这里的借用数只保护内存实例卸载，不承担 Turn 准入或计算名额含义。
  private readonly borrowers = new Map<string, number>();
  private createLock: Promise<unknown> = Promise.resolve();

  /** 容器在依赖打开后接入；之前的所有命令拒绝准入 */
  attach(options: AgentManagerOptions): void {
    this.managerOptions = options;
    this.execution = ExecutionPolicySchema.parse(options.execution ?? {});
  }

  private deps(): AgentManagerOptions {
    if (!this.managerOptions) {
      throw new ArcherError('ARCHER_NOT_RUNNING', 'Archer 未处于运行状态');
    }
    return this.managerOptions;
  }

  /** 启动恢复使用：按事件重建运行时，执行引用与能力裁剪视图均从事实恢复 */
  adopt(state: SessionState, events: readonly AgentEvent[]): SessionRuntime {
    const options = this.deps();
    // 若会话声明了能力裁剪策略，则基于全局 Camp 派生独立受限视图，不复制底层 Provider。
    const camp = state.scope ? scopeCamp(options.camp, state.scope) : options.camp;
    const runtime = new SessionRuntime({
      state,
      events,
      journal: options.journal,
      inference: options.inference,
      camp,
      resolveSandbox: (ref) => options.camp.resolve(ref, SANDBOX).implementation,
      preparations: options.preparations,
      clock: options.clock,
      onError: options.onError,
      onEffectExecuted: options.onEffectExecuted,
      execution: this.execution,
      authorize: (state) => this.assertOwnershipAuthority(state),
      delegate: (request, parent, signal) => this.delegateTool(request, parent, signal),
      admitRequest: (agentId, turnId, commit) =>
        this.serial(async () => {
          const runtime = this.runtimeById.get(agentId);
          if (!runtime) throw new ArcherError('NOT_FOUND', '推理主体不存在');
          this.assertBudget(runtime.inspect(), turnId);
          await commit();
        }),
      onCommitted: (instance, facts) => this.onCommitted(instance, facts),
      onIdle: (instance) => this.park(instance),
    });
    this.runtimeById.set(runtime.id, runtime);
    this.parked.delete(runtime.id);

    this.handleById.set(runtime.id, new AgentHandle(this, runtime.id));
    if (this.active) runtime.activate();
    return runtime;
  }

  activateAll(): void {
    this.active = true;
    for (const runtime of this.runtimeById.values()) runtime.activate();
  }

  deactivateAll(): void {
    this.active = false;
    for (const runtime of this.runtimeById.values()) runtime.deactivate();
  }

  /** 启动恢复：读取全部 Agent 日志；单个损坏只隔离该 Agent */
  async load(): Promise<SessionRuntime[]> {
    const options = this.deps();
    const ids = await options.journal.ids();
    const runtimes: SessionRuntime[] = [];
    for (const agentId of ids) {
      try {
        const events = await options.journal.read(agentId);
        const state = replayAgent(agentId, events);
        if (!state) continue;
        const runtime = this.adopt(state, events);
        if (state.allocation && !state.activeTurnId && state.turns.size > 0) this.park(runtime);
        else runtimes.push(runtime);
      } catch (error: unknown) {
        const reported = new ArcherError(
          error instanceof ArcherError ? error.code : 'EVENT_LOG_CORRUPT',
          `会话日志未通过恢复校验，已隔离，原始日志仍保留：${agentId}。原因：${error instanceof Error ? error.message : String(error)}`,
          {
            agentId,
            recovery: true,
            cause: error instanceof Error ? error.message : String(error),
          },
        );
        this.recoveryErrors.set(agentId, reported);
        options.onError(reported);
      }
    }
    return runtimes;
  }

  watchProgress(
    agentId: string,
    options: ReadOptions = {},
  ): AsyncIterable<Snapshot<InferenceProgress>> {
    return this.watchLoaded(agentId, (runtime) => runtime.watchProgress(options));
  }
  issueHumanToken(agentId: string, input: HumanTarget): Promise<HumanToken> {
    return this.access(agentId, (runtime) => runtime.issueHumanToken(input));
  }
  reply(agentId: string, input: HumanReply): Promise<void> {
    return this.access(agentId, (runtime) => runtime.reply(input));
  }
  reconcile(agentId: string, input: ReconcileInput): Promise<void> {
    return this.access(agentId, (runtime) => runtime.reconcile(input));
  }

  private requireRuntime(agentId: string): SessionRuntime {
    const recoveryError = this.recoveryErrors.get(agentId);
    if (recoveryError) throw recoveryError;
    const runtime = this.runtimeById.get(agentId);
    if (!runtime || runtime.removed) {
      throw new ArcherError('NOT_FOUND', `Agent 不存在：${agentId}`, { agentId });
    }
    return runtime;
  }

  private handle(runtime: SessionRuntime): Agent {
    let handle = this.handleById.get(runtime.id);
    if (!handle) {
      handle = new AgentHandle(this, runtime.id);
      this.handleById.set(runtime.id, handle);
    }
    return handle;
  }

  async create(options: CreateAgentOptions): Promise<Agent> {
    if (!this.active) {
      throw new ArcherError('ARCHER_NOT_RUNNING', 'Archer 未处于运行状态');
    }
    const parsed = CreateAgentOptionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new ArcherError('INVALID_ARGUMENT', '创建声明不符合 Agent 协议', {
        issues: parsed.error.issues.map((issue) => issue.message),
      });
    }
    const input = parsed.data;
    if (input.workspace) {
      try {
        validateWorkspace(input.workspace);
      } catch (error) {
        throw new ArcherError(
          'INVALID_ARGUMENT',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    const createKey = declarationKey(
      input.instructions,
      input.inference,
      input.workspace,
      input.scope,
    );
    const next = this.createLock.then(
      () => this.createLocked(input, createKey),
      () => this.createLocked(input, createKey),
    );
    this.createLock = next.catch(() => undefined);
    return next;
  }

  private async createLocked(
    input: CreateAgentOptions & { allocation?: AgentAllocation },
    createKey: string,
  ): Promise<Agent> {
    const recoveryError = this.recoveryErrors.get(input.id);
    if (recoveryError) throw recoveryError;
    const existing =
      this.runtimeById.get(input.id) ??
      (this.parked.has(input.id) ? await this.loadParked(input.id) : undefined);
    if (existing) {
      if (existing.removed) {
        throw new ArcherError('CONFLICT', `Agent 已被删除，不能复用 id：${input.id}`);
      }
      if (existing.createKey !== createKey) {
        throw new ArcherError('CONFLICT', `Agent 已存在且创建声明不同：${input.id}`);
      }
      return this.handle(existing);
    }

    const deps = this.deps();
    const decision = createAgentDecision(null, input, createKey, {
      now: deps.clock(),
    });
    if (!decision.ok) throw decision.error;
    const { state, drafts } = decision.value;
    const expectedSeq = state.seq - drafts.length;

    let committed: readonly AgentEvent[];
    try {
      committed = await deps.journal.append({
        agentId: state.agentId,
        expectedSeq,
        drafts,
      });
    } catch (error: unknown) {
      if (error instanceof ArcherError) throw error;
      throw new ArcherError('INTERNAL', '创建 Agent 提交失败');
    }
    const last = committed.at(-1);
    if (!last || last.seq !== state.seq || committed.length !== drafts.length) {
      throw new ArcherError('INTERNAL', '创建 Agent 的提交结果与决策不一致', {
        agentId: state.agentId,
      });
    }

    const runtime = this.adopt(state, committed);
    return this.handle(runtime);
  }

  async get(agentId: string, options?: ReadOptions): Promise<Agent | null> {
    assertReadable(options);
    const recoveryError = this.recoveryErrors.get(agentId);
    if (recoveryError) throw recoveryError;
    if (this.parked.has(agentId)) return new AgentHandle(this, agentId);
    const runtime = this.runtimeById.get(agentId);
    if (!runtime || runtime.removed) return null;
    return this.handle(runtime);
  }

  async list(
    input: AgentListInput = {},
    options?: ReadOptions,
  ): Promise<readonly Snapshot<AgentSummary>[]> {
    assertReadable(options);
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
    const summaries = [...this.runtimeById.values()]
      .filter((runtime) => !runtime.removed)
      .map((runtime) => runtime.summary());
    summaries.push(...[...this.parked.values()].map((entry) => entry.summary));
    return summaries
      .filter((summary) => input.afterId === undefined || summary.id > input.afterId)
      .filter(
        (summary) =>
          !input.parent ||
          (summary.owner?.source.kind === 'agent' &&
            summary.owner.source.agentId === input.parent.agentId &&
            summary.owner.source.turnId === input.parent.turnId),
      )
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, limit)
      .map((summary) => freezeSnapshot(summary));
  }

  async remove(agentId: string): Promise<void> {
    await this.access(agentId, (runtime) => runtime.remove());
  }

  async rename(agentId: string, input: RenameAgentInput): Promise<void> {
    const parsed = RenameAgentInputSchema.safeParse(input);
    if (!parsed.success)
      throw new ArcherError('INVALID_ARGUMENT', '会话标题必须为 1 到 200 个字符');
    await this.access(agentId, (runtime) => runtime.rename(parsed.data.title));
  }

  async configureExecution(agentId: string, input: ConfigureExecutionInput): Promise<void> {
    const parsed = ConfigureExecutionSchema.safeParse(input);
    if (!parsed.success) throw new ArcherError('INVALID_ARGUMENT', '执行配置不符合协议');
    await this.access(agentId, async (runtime) => {
      if (runtime.inspect().allocation)
        throw new ArcherError('PERMISSION_DENIED', '不能扩大受委托任务的固定执行配置');
      await runtime.configureExecution(
        parsed.data.expectedRevision,
        parsed.data.workspaceAccess,
        parsed.data.commandAuthorization,
      );
    });
  }

  async resumeQueue(agentId: string): Promise<void> {
    await this.access(agentId, (runtime) => runtime.resumeQueue());
  }

  async clearQueue(agentId: string): Promise<void> {
    await this.access(agentId, (runtime) => runtime.clearQueue());
  }

  watch(agentId: string, options: WatchOptions): AsyncIterable<Snapshot<AgentEvent>> {
    return this.watchLoaded(agentId, (runtime) => runtime.watchAgent(options));
  }

  /** 与 Agent 创建和模型请求共用同一原子准入锁，锁内不等待任何目标计算。 */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.createLock.then(run, run);
    this.createLock = next.catch(() => undefined);
    return next;
  }

  private async loadParked(id: string): Promise<SessionRuntime> {
    const current = this.runtimeById.get(id);
    if (current) return current;
    const stateEvents = await this.deps().journal.read(id);
    const state = replayAgent(id, stateEvents);
    if (!state || state.removed) throw new ArcherError('NOT_FOUND', 'Agent 不存在');
    return this.adopt(state, stateEvents);
  }

  async access<T>(id: string, run: (runtime: SessionRuntime) => Promise<T>): Promise<T> {
    const runtime = this.runtimeById.get(id) ?? (await this.serial(() => this.loadParked(id)));
    this.borrowers.set(id, (this.borrowers.get(id) ?? 0) + 1);
    try {
      return await run(runtime);
    } finally {
      const count = (this.borrowers.get(id) ?? 1) - 1;
      if (count) this.borrowers.set(id, count);
      else this.borrowers.delete(id);
      this.park(runtime);
    }
  }

  private async *watchLoaded<T>(
    id: string,
    open: (runtime: SessionRuntime) => AsyncIterable<T>,
  ): AsyncGenerator<T> {
    let release!: () => void;
    let runtime!: SessionRuntime;
    let ready!: () => void;
    const started = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = this.access(id, async (loaded) => {
      runtime = loaded;
      ready();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await Promise.race([started, done]);
    try {
      for await (const event of open(runtime)) yield event;
    } finally {
      release();
      await done;
    }
  }

  watchTurn(id: string, turnId: string, options: WatchOptions) {
    return this.watchLoaded(id, (runtime) => runtime.turns.watch(turnId, options));
  }

  subscribe(id: string, listener: (event: AgentEvent) => void): () => void {
    let stop = () => {};
    let closed = false;
    let release!: () => void;
    void this.access(id, async (runtime) => {
      if (closed) return;
      stop = runtime.subscribe(listener);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      stop();
    }).catch((error) => this.deps().onError(error));
    return () => {
      closed = true;
      stop();
      release?.();
    };
  }

  private park(runtime: SessionRuntime): void {
    const state = runtime.inspect();
    if (
      !state.allocation ||
      !runtime.idle ||
      this.borrowers.has(runtime.id) ||
      state.turns.size === 0 ||
      runtime.fault
    )
      return;
    const requests = [...state.turns.values()].flatMap((turn) =>
      turn.effects.flatMap((effect) => effect.inferenceRequests),
    );
    this.parked.set(runtime.id, {
      summary: runtime.summary(),
      allocation: state.allocation,
      chargedTokens: summarizeTurnUsage(requests).consumedTokens,
    });
    this.runtimeById.delete(runtime.id);
    this.handleById.delete(runtime.id);
    runtime.deactivate();
  }

  private allocations() {
    const live = [...this.runtimeById.values()].flatMap((runtime) => {
      const state = runtime.inspect();
      if (!state.allocation) return [];
      const turn = [...state.turns.values()].at(-1);
      const terminal = turn
        ? isTerminalTurnStatus(turn.status)
        : state.queuePaused && state.queue.length === 0;
      const usage = summarizeTurnUsage(
        turn?.effects.flatMap((effect) => effect.inferenceRequests) ?? [],
      );
      return [
        {
          allocation: state.allocation,
          terminal,
          charge: terminal ? usage.consumedTokens : (state.allocation.limits.tokenBudget ?? 0),
        },
      ];
    });
    return [
      ...live,
      ...[...this.parked.values()].map((entry) => ({
        allocation: entry.allocation,
        terminal: true,
        charge: entry.chargedTokens,
      })),
    ];
  }

  private remaining(state: SessionState, turnId: string): number | undefined {
    const turn = state.turns.get(turnId);
    if (!turn) throw new ArcherError('NOT_FOUND', '发起 Turn 不存在');
    const budget = turn.limits.tokenBudget;
    if (budget === undefined) return undefined;
    const own = summarizeTurnUsage(turn.effects.flatMap((effect) => effect.inferenceRequests));
    if (own.consumedTokens === null)
      throw new ArcherError('PERMISSION_DENIED', '推理用量未知，不能再分配预算');
    let charged = own.consumedTokens;
    for (const child of this.allocations()) {
      const source = child.allocation.source;
      if (source.kind !== 'agent' || source.agentId !== state.agentId || source.turnId !== turnId)
        continue;
      if (child.charge === null)
        throw new ArcherError('PERMISSION_DENIED', '所属任务用量未知，预算保持占用');
      charged += child.charge;
    }
    return Math.max(0, budget - charged);
  }

  /** 在每个 Effect 的统一准入边界重验父权限；父配置收紧后不能继续借用旧文件权限。 */
  private assertOwnershipAuthority(state: SessionState): void {
    const owner = state.allocation?.source;
    if (owner?.kind !== 'agent') return;
    const parent = this.runtimeById.get(owner.agentId)?.inspect();
    const turn = parent?.turns.get(owner.turnId ?? '');
    const parentTurnMode = turn?.commandMode ?? 'ask';
    if (
      !parent ||
      !turn ||
      turn.cancel ||
      isTerminalTurnStatus(turn.status) ||
      (state.allocation!.allowShell && !turn.allowShell) ||
      COMMAND_MODE_RANK[state.allocation!.commandMode] > COMMAND_MODE_RANK[parentTurnMode] ||
      canonicalJson(intersectScope(parent.scope, state.scope)) !==
        canonicalJson(state.scope ?? {}) ||
      state.workspace?.cwd !== parent.workspace?.cwd ||
      (state.workspace?.access === 'edit' && parent.workspace?.access !== 'edit')
    ) {
      throw new ArcherError('PERMISSION_DENIED', '所属父任务已结束或有效权限已收紧');
    }
  }

  private assertBudget(state: SessionState, turnId: string): void {
    // 推理步数作为单个 Turn 的独立防死循环上限，不再从父级切割或跨 Agent 累计；父子仅共享 tokenBudget 成本约束。
    const remaining = this.remaining(state, turnId);
    if (remaining !== undefined && remaining <= 0)
      throw new ArcherError('PERMISSION_DENIED', '所属 Turn 的计算预算已用尽或被预留');
    const allocation = state.allocation;
    if (allocation?.source.kind === 'agent') {
      const parent = this.runtimeById.get(allocation.source.agentId)?.inspect();
      const turn = parent?.turns.get(allocation.source.turnId ?? '');
      if (!parent || !turn || turn.cancel || isTerminalTurnStatus(turn.status))
        throw new ArcherError('PERMISSION_DENIED', '所属父任务已关闭');
    }
  }

  delegate(input: DelegateInput, options: ReadOptions = {}): Promise<TurnRef> {
    const parsed = DelegateInputSchema.parse(input);
    const signals: AbortSignal[] = [];
    if (this.execution.observationTimeoutMs !== undefined) {
      signals.push(AbortSignal.timeout(this.execution.observationTimeoutMs));
    }
    if (options.signal) {
      signals.push(options.signal);
    }
    const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
    const operation = this.serial(() => this.delegateLocked(parsed, signal));
    // 观察提交超时不取消持久化事务，也不释放其资源；迟到回执仍按父任务状态收束。
    return signal ? awaitSignal(operation, signal) : operation;
  }

  private async delegateLocked(input: DelegateInput, signal?: AbortSignal): Promise<TurnRef> {
    if (signal?.aborted)
      throw new OperationRejected('Delegation cancelled before admission.', 'ABORTED');
    if (!this.active) throw new ArcherError('ARCHER_NOT_RUNNING', 'Archer 未运行');
    const parentRuntime = this.requireRuntime(input.parent.agentId);
    const parent = parentRuntime.inspect();
    const parentTurn = parent.turns.get(input.parent.turnId);
    if (
      !parentTurn ||
      parentRuntime.fault ||
      parent.allocation ||
      parentTurn.source?.kind === 'agent'
    )
      throw new OperationRejected('Delegation authority cannot be confirmed.', 'PERMISSION_DENIED');
    const key = canonicalJson(input);
    const id = `sub-${createHash('sha256')
      .update(canonicalJson({ parent: input.parent, requestId: input.requestId }))
      .digest('hex')
      .slice(0, 24)}`;
    // 在创建锁内读取权威日志，既不会与本实例未完成的创建竞争，也不猜测上次是否接受。
    let child = this.runtimeById.get(id);
    if (child?.fault) {
      await child.shutdown();
      this.runtimeById.delete(id);
      child = undefined;
    }
    if (!child) {
      const events = await this.deps().journal.read(id);
      const state = replayAgent(id, events);
      if (state) child = this.adopt(state, events);
      this.recoveryErrors.delete(id);
    }
    if (child) {
      const state = child.inspect();
      if (state.allocation?.requestKey !== key)
        throw new OperationRejected(
          'Delegation identity conflicts with the original request.',
          'CONFLICT',
        );
      const scope = intersectScope(parent.scope, state.scope);
      const parentTurnMode = parentTurn.commandMode ?? 'ask';
      if (
        (state.allocation.allowShell && !parentTurn.allowShell) ||
        COMMAND_MODE_RANK[state.allocation.commandMode] > COMMAND_MODE_RANK[parentTurnMode] ||
        canonicalJson(scope) !== canonicalJson(state.scope ?? {}) ||
        canonicalJson(
          state.workspace
            ? {
                ...state.workspace,
                access: parent.workspace?.access === 'read' ? 'read' : state.workspace.access,
              }
            : null,
        ) !== canonicalJson(state.workspace ?? null) ||
        state.workspace?.cwd !== parent.workspace?.cwd
      )
        throw new OperationRejected(
          'Delegation exceeds current parent authority.',
          'PERMISSION_DENIED',
        );
      const request = state.requests.get(state.allocation.requestId);
      if (request?.turnId) return { agentId: id, turnId: request.turnId };
      if (state.queuePaused)
        throw new OperationRejected('Delegation submission was cancelled.', 'ABORTED');
    } else {
      if ([...this.recoveryErrors.values()].some((error) => error.code === 'COMMIT_UNKNOWN'))
        throw new ArcherError('COMMIT_UNKNOWN', '存在尚未确认的创建事实，暂停新的资源分配');
      if (parentTurn.cancel || isTerminalTurnStatus(parentTurn.status))
        throw new OperationRejected('Parent Turn is closed.', 'PERMISSION_DENIED');
      if (
        this.allocations().filter((item) => !item.terminal).length >=
        this.execution.maxDelegatedTurns
      )
        throw new OperationRejected('Archer delegated Turn capacity reached.', 'CONFLICT');
      const model = turnModel(parent, parentTurn);
      const resolved = model.resolved;
      const route =
        input.inference?.provider && input.inference.model
          ? input.inference
          : resolved?.provider && resolved.model
            ? resolved
            : !resolved?.provider && !resolved?.model && model.config.provider && model.config.model
              ? model.config
              : undefined;
      if (!route)
        throw new OperationRejected('Parent model route is incomplete.', 'INVALID_ARGUMENT');
      const remaining = this.remaining(parent, parentTurn.turnId);
      // 子 Agent 与普通 Agent 采用一致的推理步数语义：仅继承显式策略或单次配置，不再按并发名额切割父级步数。
      const requested = {
        ...this.execution.defaultLimits,
        ...input.limits,
      };
      if (remaining !== undefined) {
        const reservation =
          input.limits?.tokenBudget ?? Math.floor(remaining / this.execution.maxDelegatedTurns);
        if (reservation <= 0 || reservation > remaining)
          throw new OperationRejected(
            'Parent budget cannot fund the requested allocation.',
            'PERMISSION_DENIED',
          );
        requested.tokenBudget = reservation;
      }
      const scope = intersectScope(parent.scope, input.scope);
      const workspace = parent.workspace
        ? {
            ...parent.workspace,
            access: scope.readOnlyTools ? ('read' as const) : parent.workspace.access,
          }
        : undefined;
      const allowShell = parentTurn.allowShell;
      const commandMode = parentTurn.commandMode ?? 'ask';
      const allocation: AgentAllocation = {
        source: { kind: 'agent', ...input.parent },
        requestId: input.requestId,
        input: input.input,
        limits: requested,
        allowShell,
        commandMode,
        requestKey: key,
      };
      const declaration = {
        id,
        instructions: input.instructions ?? DELEGATED_AGENT_INSTRUCTIONS,
        scope,
        ...(workspace ? { workspace } : {}),
        inference: { ...model.config, ...route },
        allocation,
      };
      const createKey = declarationKey(
        declaration.instructions,
        declaration.inference,
        workspace,
        scope,
      );
      try {
        await this.createLocked(declaration, createKey);
      } catch (error) {
        // 只有已完成追加后的权威读取能区分“未创建”与“已创建但确认丢失”。
        let events: readonly AgentEvent[];
        try {
          events = await this.deps().journal.read(id);
        } catch (readError) {
          this.recoveryErrors.set(
            id,
            new ArcherError('COMMIT_UNKNOWN', '创建结果无法读取，资源分配已隔离'),
          );
          throw readError;
        }
        const state = replayAgent(id, events);
        if (!state)
          throw new OperationRejected('Agent creation was not committed.', 'PROVIDER_ERROR');
        if (state.allocation?.requestKey !== key) throw error;
        this.adopt(state, events);
      }
      child = this.requireRuntime(id);
    }
    const allocation = child.inspect().allocation!;
    const latestParent = parentRuntime.inspect().turns.get(input.parent.turnId);
    if (!latestParent || latestParent.cancel || isTerminalTurnStatus(latestParent.status)) {
      await child.abort({ reason: 'Parent Turn closed before submission.' });
      throw new OperationRejected('Parent Turn is closed.', 'ABORTED');
    }
    const ref = await child.send(allocation.input, {
      requestId: allocation.requestId,
      source: allocation.source,
      limits: allocation.limits,
      allowShell: allocation.allowShell,
      commandMode: allocation.commandMode,
    });
    return ref;
  }

  private async delegateTool(
    request: {
      readonly tasks: readonly import('@archer/contracts').DelegateTaskRequest[];
      readonly legacySingle?: boolean;
    },
    parent: DelegateInput['parent'],
    signal: AbortSignal,
  ): Promise<import('@archer/contracts').JsonValue> {
    if (request.tasks.length === 0) {
      throw new OperationRejected('At least one task is required.', 'INVALID_ARGUMENT');
    }

    // 旧日志单任务恢复兼容：保持原始 effectId 与原单一返回/抛错契约。
    if (request.legacySingle && request.tasks.length === 1) {
      const ref = await this.delegate(
        { parent, requestId: parent.effectId!, ...request.tasks[0]! },
        { signal },
      );
      const agent = (await this.get(ref.agentId))!;
      const result = await agent.observe(ref.turnId, {
        signal,
        cancelOnAbort: true,
        stopOnWaiting: true,
      });
      if (result.stats.status !== 'completed') {
        throw Object.assign(new OperationRejected(result.stats.stopReason, 'TURN_FAILED'), {
          details: { ...ref, stats: result.stats },
        });
      }
      return { ...ref, ...result } as unknown as import('@archer/contracts').JsonValue;
    }

    // 1. 依次完成原子资源准入与非阻塞提交，不等待前一个子任务结束再提交下一个。
    const submissions: Array<
      | { readonly index: number; readonly ref: TurnRef }
      | { readonly index: number; readonly error: string; readonly code: string }
    > = [];
    let unknownSubmissionError: unknown;
    for (let index = 0; index < request.tasks.length; index += 1) {
      const task = request.tasks[index]!;
      const requestId = `${parent.effectId!}:${index}`;
      try {
        const ref = await this.delegate({ parent, requestId, ...task }, { signal });
        submissions.push({ index, ref });
      } catch (error) {
        // 仅明确拒绝（OperationRejected）记为单任务提交失败；其余未知/断连/未确认错误必须向上保留 UNKNOWN 边界。
        if (!(error instanceof OperationRejected) || error.code === 'UNKNOWN') {
          unknownSubmissionError = error;
          break;
        }
        submissions.push({
          index,
          error: error.message,
          code: error.code,
        });
        // 若父信号已中止，不再继续提交后续任务；已提交的任务仍进入下方观察阶段完成收束。
        if (signal.aborted) break;
      }
    }

    // 2. 并发观察并收束全部已提交子任务（包括部分提交失败时的已提交任务），独立保留各自真实结果。
    const results = await Promise.all(
      submissions.map(async (item) => {
        if (!('ref' in item)) {
          return {
            index: item.index,
            status: 'failed',
            error: item.error,
            code: item.code,
          };
        }
        const { ref } = item;
        try {
          const agent = (await this.get(ref.agentId))!;
          const outcome = await agent.observe(ref.turnId, {
            signal,
            cancelOnAbort: true,
            stopOnWaiting: true,
          });
          return {
            index: item.index,
            ...ref,
            status: outcome.stats.status,
            ...(outcome.output !== undefined ? { output: outcome.output } : {}),
            ...(outcome.stats.status !== 'completed' ? { error: outcome.stats.stopReason } : {}),
            stats: outcome.stats,
          };
        } catch (error) {
          // 父级取消/超时中断整次 CALL 时向上抛出，保留 CALL 的 CANCELLED/UNKNOWN 语义。
          if (signal.aborted) throw error;
          const unknown = error instanceof ArcherError && error.code === 'COMMIT_UNKNOWN';
          return {
            index: item.index,
            ...ref,
            status: unknown ? 'unknown' : 'failed',
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );

    if (unknownSubmissionError) {
      throw unknownSubmissionError;
    }

    return { results } as unknown as import('@archer/contracts').JsonValue;
  }

  private onCommitted(runtime: SessionRuntime, facts: readonly AgentEvent[]): void {
    for (const fact of facts) {
      if (fact.fact.scope !== 'turn') continue;
      const type = fact.fact.event.type;
      if (type === 'effect.unknown')
        setImmediate(() => {
          void runtime.recoverObservations();
        });
      if (
        type !== 'turn.cancel.requested' &&
        !['turn.completed', 'turn.failed', 'turn.cancelled'].includes(type)
      )
        continue;
      const parentTurnId = fact.fact.turnId;
      for (const child of this.runtimeById.values()) {
        const source = child.inspect().allocation?.source;
        if (
          source?.kind === 'agent' &&
          source.agentId === runtime.id &&
          source.turnId === parentTurnId
        ) {
          void child
            .abort({ reason: 'Owning parent Turn closed.' })
            .then(() => child.clearQueue())
            .catch((error) => this.deps().onError(error));
        }
      }
      const source = runtime.inspect().allocation?.source;
      if (source?.kind === 'agent') {
        const parent = this.runtimeById.get(source.agentId);
        // 子任务终态仅唤醒观察恢复，不重发任何外部 invoke。
        if (parent)
          queueMicrotask(() => {
            void parent.recoverObservations();
          });
      }
    }
  }

  async restoreOwnership(): Promise<void> {
    for (const child of this.runtimeById.values()) {
      const source = child.inspect().allocation?.source;
      if (source?.kind !== 'agent') continue;
      const parent = this.runtimeById.get(source.agentId)?.inspect();
      const turn = parent?.turns.get(source.turnId ?? '');
      if (
        (!turn || turn.cancel || isTerminalTurnStatus(turn.status)) &&
        child.inspect().activeTurnId
      )
        await child.abort({ reason: 'Owning parent is closed after recovery.' });
    }
  }

  /** 运行中的会话；供容器编排启动、恢复与停止 */
  runtimes(): readonly SessionRuntime[] {
    return [...this.runtimeById.values()];
  }

  retryBlocked(): void {
    for (const runtime of this.runtimeById.values()) runtime.retryBlocked();
  }
}
