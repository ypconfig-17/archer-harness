/** 服务端模型设置与推理端口装配，不参与 Agent 调度。 */
import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type {
  Inference,
  ModelSettings,
  ModelSettingsUpdate,
  ProviderDefinition,
  ProviderRefreshOptions,
  JsonObject,
  JsonValue,
} from '@archer/contracts';
import { ArcherError } from '@archer/contracts';
import { INFERENCE, offer, provider } from '@archer/camp';
import {
  createPiInference,
  parsePiConfig,
  resolvePiConfig,
  PI_PROTOCOL_IDS,
  catalogServices,
  type PiInferenceOptions,
} from '@archer/inference-pi';

/** 未配置模型服务时的推理端口：明确失败，不返回模拟答复。 */
function unconfiguredInference(): Inference {
  const fail = (): never => {
    throw new ArcherError(
      'CAPABILITY_UNAVAILABLE',
      '尚未配置模型服务，请先在「设置 → 模型设置」完成配置。',
    );
  };
  return { measure: () => fail(), infer: async () => fail() };
}

export interface ModelSettingsService {
  readonly inference: Inference;
  readonly definition: ProviderDefinition;
  get(): ModelSettings;
  update(input: ModelSettingsUpdate): Promise<ModelSettings>;
}
export async function createModelSettings(
  path: string,
  initialConfigPath?: string,
  inferenceOptions?: PiInferenceOptions,
  refresh?: (options: ProviderRefreshOptions) => Promise<void>,
): Promise<ModelSettingsService> {
  let stored: { config: JsonObject };
  try {
    stored = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    stored = {
      config: initialConfigPath
        ? JSON.parse(await readFile(initialConfigPath, 'utf8'))
        : { providers: {} },
    };
  }
  function prepare(value: { config: JsonValue }) {
    const config = parsePiConfig(value.config);
    let resolved: ReturnType<typeof resolvePiConfig> | null;
    let inference: ReturnType<typeof createPiInference> | undefined;
    try {
      // 空配置是合法的首次状态：设置页仍可读取并保存服务，推理请求明确失败。
      resolved = Object.keys(config.providers).length ? resolvePiConfig(config) : null;
      if (resolved) inference = createPiInference(config, inferenceOptions);
    } catch (error) {
      // 目录与端点推断失败是配置问题；不能让普通异常降级成 500 掩盖原因。
      // inference-pi 的错误消息已使用产品词汇，直接透出即可。
      const detail = error instanceof Error ? error.message : String(error);
      throw new ArcherError('INVALID_ARGUMENT', `模型服务配置无效：${detail}`);
    }
    const publicConfig = JSON.parse(JSON.stringify(config)) as JsonObject;
    // 请求头可能携带凭据，不向浏览器返回，也不接受浏览器修改。
    for (const profile of Object.values(publicConfig.providers as JsonObject))
      if (profile && typeof profile === 'object' && !Array.isArray(profile))
        delete (profile as Record<string, JsonValue>).headers;
    const defaultRoute =
      resolved?.routes.find((route) => route.provider === resolved.defaultProvider) ??
      (resolved?.routes.length === 1 ? resolved.routes[0] : undefined);
    const defaultModel =
      defaultRoute?.defaultModel ??
      (defaultRoute?.models.length === 1 ? defaultRoute.models[0]!.id : undefined);
    // baseUrl 是解析后的实际请求端点；桌面本机密钥按它绑定，不依赖是否手填地址。
    return {
      port: inference ?? unconfiguredInference(),
      inferenceRevision: inference?.revision ?? 'unconfigured',
      publicConfig,
      defaultModel:
        defaultRoute && defaultModel
          ? { provider: defaultRoute.provider, id: defaultModel }
          : undefined,
      models:
        resolved?.routes.flatMap((route) =>
          route.models.map((model) => ({
            provider: route.provider,
            id: model.id,
            name: model.name,
            baseUrl: model.baseUrl,
            reasoningLevels: route.modelReasoning[model.id]!.levels,
            defaultReasoning: route.modelReasoning[model.id]!.default,
          })),
        ) ?? [],
    };
  }
  let current = prepare(stored);
  const version = () => createHash('sha256').update(JSON.stringify(stored)).digest('hex');
  let queue = Promise.resolve();
  const get = (): ModelSettings => ({
    revision: version(),
    config: structuredClone(current.publicConfig),
    models: current.models,
    ...(current.defaultModel ? { defaultModel: current.defaultModel } : {}),
    protocols: PI_PROTOCOL_IDS,
    catalog: catalogServices(),
  });
  const definition: ProviderDefinition = {
    id: 'inference',
    create({ input }) {
      // 每次只装配指定配置的不可变端口，刷新候选与当前设置互不影响。
      const { port, inferenceRevision } =
        input === undefined ? current : prepare({ config: input });
      return provider(
        'inference',
        { model: offer(INFERENCE, { description: '使用宿主配置的模型服务进行推理。' }, port) },
        { identity: { implementation: 'pi-ai', revision: inferenceRevision } },
      );
    },
  };
  return {
    get inference() {
      return current.port;
    },
    definition,
    get,
    update(input) {
      const operation = queue.then(async () => {
        if (input.expectedRevision !== version())
          throw new ArcherError('CONFLICT', '设置已被修改，请重新加载后保存');
        const config = parsePiConfig(input.config);
        const previous = parsePiConfig(stored.config);
        for (const [key, profile] of Object.entries(config.providers)) {
          if (profile.headers)
            throw new ArcherError('INVALID_ARGUMENT', '浏览器设置不接受自定义请求头');
          const headers = previous.providers[key]?.headers;
          if (headers) profile.headers = headers;
        }
        const next = { config: JSON.parse(JSON.stringify(config)) as JsonObject };
        const prepared = prepare(next);
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.tmp`;
        try {
          await writeFile(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
          const commit = async () => {
            await rename(temporary, path);
            stored = next;
            current = prepared;
          };
          if (refresh && prepared.inferenceRevision !== current.inferenceRevision) {
            // 先验证 Camp 候选，磁盘替换成功后才发布。任一步失败都保留此前的端口。
            await refresh({ input: next.config, commit });
          } else {
            await commit();
          }
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => undefined);
          throw error;
        }
        return get();
      });
      queue = operation.then(
        () => undefined,
        () => undefined,
      );
      return operation;
    },
  };
}
