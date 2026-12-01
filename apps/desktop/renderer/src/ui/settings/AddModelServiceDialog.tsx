/** 添加模型服务：先选择内置目录或自定义连接，内置服务只需要用户填写 API Key。 */
import { Button, Dialog, Icon, SearchInput } from '@archer/ui';
import { useState } from 'react';
import type { ModelSettings } from '@archer/contracts';
import { catalogChoices } from '../../lib/model-settings-draft';

type CatalogItem = ModelSettings['catalog'][number];

/**
 * 添加流程只决定“添加哪一种服务”，不提交配置，也不写入密钥。
 * 选择结果回到设置草稿，真实配置仍需在服务详情确认后统一保存。
 */
export function AddModelServiceDialog({
  catalog,
  added,
  onSelectCatalog,
  onCreateCustom,
  onClose,
}: {
  /** 服务端返回的内置目录；为空时只能添加自定义服务。 */
  catalog: readonly CatalogItem[];
  /** 草稿中已经存在的服务标识，避免重复添加同一内置服务。 */
  added: ReadonlySet<string>;
  onSelectCatalog(item: CatalogItem): void;
  onCreateCustom(): void;
  onClose(): void;
}) {
  const [mode, setMode] = useState<'choose' | 'catalog'>('choose');
  const [query, setQuery] = useState('');
  const choices = catalogChoices(catalog, added, query);
  const hasCatalog = catalog.length > 0;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="添加模型服务"
      description={
        mode === 'choose'
          ? '内置服务由目录提供协议与 API 地址，只需填写 API Key；自定义服务自行填写连接信息。'
          : '选择内置服务后，在服务详情中填写它的 API Key。'
      }
      size="medium"
      actions={
        <Button variant="secondary" onClick={onClose}>
          取消
        </Button>
      }
    >
      {mode === 'choose' ? (
        <div className="model-add-options">
          <Button
            variant="ghost"
            className="model-add-option"
            disabled={!hasCatalog}
            onClick={() => setMode('catalog')}
          >
            <Icon name="spark" size="md" />
            <span>
              <strong>内置服务</strong>
              <small>
                {hasCatalog
                  ? '使用内置模型目录，协议与 API 地址无需填写，只需 API Key。'
                  : '当前连接没有返回内置服务目录，请重启桌面端后重试；也可以先添加自定义服务。'}
              </small>
            </span>
            <Icon name="chevron-right" size="sm" />
          </Button>
          <Button variant="ghost" className="model-add-option" onClick={onCreateCustom}>
            <Icon name="link" size="md" />
            <span>
              <strong>自定义服务</strong>
              <small>自行填写协议、API 地址与模型 ID，可选择服务端的密钥环境变量。</small>
            </span>
            <Icon name="chevron-right" size="sm" />
          </Button>
        </div>
      ) : (
        <div className="model-add-catalog">
          <Button
            variant="link"
            size="sm"
            className="model-add-back"
            onClick={() => setMode('choose')}
          >
            <Icon name="arrow-left" size="sm" />
            返回选择方式
          </Button>
          <SearchInput
            aria-label="搜索内置服务"
            placeholder="搜索服务名称或标识"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onClear={() => setQuery('')}
          />
          {choices.length > 0 ? (
            <div className="model-add-list" role="group" aria-label="内置服务">
              {choices.map((item) => (
                <Button
                  key={item.id}
                  variant="ghost"
                  className="model-add-service"
                  onClick={() => onSelectCatalog(item)}
                >
                  <span>
                    <strong>{item.name}</strong>
                    <code>{item.id}</code>
                  </span>
                  <Icon name="plus" size="sm" />
                </Button>
              ))}
            </div>
          ) : (
            <p className="settings-note" role="status">
              没有匹配的内置服务。已添加的服务不会重复出现。
            </p>
          )}
        </div>
      )}
    </Dialog>
  );
}
