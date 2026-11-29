import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  NativeSelect,
  SegmentedControl,
} from '@archer/ui';
import type { ReferenceConfig, SampleState } from './protocol';
import { BASE_THEMES, COLOR_THEMES, DEFAULT_BASE_THEME } from '../../../theme/theme';
import { ArcherSpecimen } from './ArcherSpecimen';
import './comparison.css';

import provenance from './provenance.json';

/** 官方样板独立渲染，Archer 侧直接消费正式组件和宿主样式。 */
export function Comparison() {
  const official = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<SampleState>('running');
  const [appearance, setAppearance] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.appearance === 'dark' ? 'dark' : 'light',
  );
  const [accent, setAccent] = useState(document.documentElement.dataset.theme ?? 'graphite-iris');
  const [baseTheme, setBaseTheme] = useState(
    document.documentElement.dataset.baseTheme ?? DEFAULT_BASE_THEME,
  );
  const [hasCustomAccent] = useState(() => document.documentElement.dataset.theme === 'custom');
  useEffect(() => {
    const read = () => {
      setAppearance(document.documentElement.dataset.appearance === 'dark' ? 'dark' : 'light');
      setAccent(document.documentElement.dataset.theme ?? 'graphite-iris');
      setBaseTheme(document.documentElement.dataset.baseTheme ?? DEFAULT_BASE_THEME);
    };
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-appearance', 'data-theme', 'data-base-theme'],
    });
    return () => observer.disconnect();
  }, []);
  const sync = useCallback(() => {
    const config: ReferenceConfig = {
      type: 'archer-reference-config',
      appearance,
      state,
    };
    official.current?.contentWindow?.postMessage(config, window.location.origin);
  }, [state, appearance]);
  useEffect(() => {
    document.documentElement.dataset.appearance = appearance;
    document.documentElement.dataset.theme = accent;
    document.documentElement.dataset.baseTheme = baseTheme;
    sync();
    const ready = (event: MessageEvent<unknown>) => {
      if (
        event.origin !== window.location.origin ||
        event.source !== official.current?.contentWindow
      )
        return;
      if (
        event.data &&
        typeof event.data === 'object' &&
        'type' in event.data &&
        event.data.type === 'archer-reference-ready'
      )
        sync();
    };
    window.addEventListener('message', ready);
    return () => window.removeEventListener('message', ready);
  }, [sync, appearance, accent, baseTheme]);
  return (
    <section className="reference-comparison">
      <div className="explorer-page-title">
        <h1>官方基线 / Archer 正式组件</h1>
      </div>
      <div className="comparison-controls">
        <SegmentedControl<SampleState>
          label="对照状态"
          value={state}
          onChange={setState}
          options={[
            { value: 'running', label: '运行中' },
            { value: 'completed', label: '已完成' },
            { value: 'error', label: '失败' },
          ]}
        />
        <label>
          外观
          <NativeSelect
            value={appearance}
            onChange={(event) => setAppearance(event.target.value as 'light' | 'dark')}
          >
            <option value="light">浅色</option>
            <option value="dark">深色</option>
          </NativeSelect>
        </label>
        <label>
          界面主题
          <NativeSelect value={baseTheme} onChange={(event) => setBaseTheme(event.target.value)}>
            {BASE_THEMES.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label>
          Archer 强调色
          <NativeSelect value={accent} onChange={(event) => setAccent(event.target.value)}>
            {COLOR_THEMES.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
            {hasCustomAccent && <option value="custom">自定义</option>}
          </NativeSelect>
        </label>
      </div>
      <Collapsible className="comparison-provenance">
        <CollapsibleTrigger>源码来源与本地维护范围</CollapsibleTrigger>
        <CollapsibleContent keepMounted>
          <p>
            左侧使用固定版本的 Rhea / Neutral 样板，右侧加载 @archer/ui 与桌面样式。
            明暗和场景状态同步，界面主题与强调色控制右侧。
          </p>
          <ul>
            {provenance.files.map((file) => (
              <li key={file.path}>
                <a
                  href={`${provenance.repository}/blob/${provenance.revision}/${file.path}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {file.path}
                </a>
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
      <div className="comparison-columns">
        <section>
          <header>
            <strong>官方 Rhea · Neutral</strong>
            <span>官方色值与组件造型</span>
          </header>
          <iframe ref={official} title="官方 Rhea 基线" src="./ui-reference.html" onLoad={sync} />
        </section>
        <section>
          <header>
            <strong>Archer 正式组件</strong>
            <span>桌面主题与实际控件</span>
          </header>
          <ArcherSpecimen state={state} />
        </section>
      </div>
      <p className="comparison-note">
        输入、选择、弹窗、浮层与复制均为本地真实交互。顶部状态同步，局部输入各自独立；不执行命令、不保存业务配置。该页用于选择视觉基线，尚未替换正式组件。
      </p>
    </section>
  );
}
