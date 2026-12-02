import {
  CodeSnippet,
  Trace,
  TraceCollapsible,
  TraceCollapsibleTrigger,
  TraceCollapsibleContent,
  TraceLine,
  TraceTitle,
} from '@archer/ui';
import archer from '../../../../../../../LICENSE?raw';
import shadcn from '../../../../../../../packages/ui/licenses/shadcn-ui.txt?raw';
import aiElements from '../../../../../../../packages/ui/licenses/ai-elements.txt?raw';
import apache from '../../../../../../../packages/ui/licenses/Apache-2.0.txt?raw';

const notices = [
  { title: 'Archer 自有代码 · MIT', text: archer },
  { title: 'shadcn/ui · MIT', text: shadcn },
  { title: 'Vercel AI Elements · 版权声明', text: aiElements },
  { title: 'Apache License 2.0 · 完整许可', text: apache },
];

/** 公开说明改编来源与独立许可，不将自有代码许可覆盖到第三方源码上。 */
export function Licenses() {
  return (
    <section className="component-page">
      <div className="explorer-page-title">
        <span>Archer UI</span>
        <h1>开源许可与致谢</h1>
        <p>
          基于 shadcn/ui、Base UI 与 AI Elements 构建，针对 Archer Agent
          场景进行组合与定制。上游名称仅用于说明来源，不表示官方背书。
        </p>
      </div>
      <h2>源码来源与本地修改</h2>
      <p>
        部分基础组件、Trace、Code Block 与 Rhea 对照样板改编自 shadcn/ui，保留其 MIT
        版权与许可。配色、图标、中文文案和主题刻度由 Archer 调整。
      </p>
      <p>
        Prompt Input 改编自 Vercel AI Elements，遵循
        Apache-2.0；本地替换交互原语，移除部分依赖，并调整附件预览与菜单。原记录获取日期为
        2026-11-17，未保存精确 registry revision；许可核查基准为该日期之前的
        ca8be600bfd01b3131f9bf6134b51602a71f4374，不代表已确认的原始源码版本。该核查版本没有额外
        NOTICE 文件。
      </p>
      <p>
        <a
          href="https://github.com/ypconfig-17/archer-harness/blob/main/packages/ui/THIRD_PARTY.md"
          target="_blank"
          rel="noreferrer"
        >
          查看文件级来源与主要改动
        </a>
      </p>
      <h2>完整许可文本</h2>
      <Trace>
        {notices.map((notice) => (
          <TraceCollapsible key={notice.title}>
            <TraceCollapsibleTrigger>
              <TraceLine>
                <TraceTitle>{notice.title}</TraceTitle>
              </TraceLine>
            </TraceCollapsibleTrigger>
            <TraceCollapsibleContent>
              <CodeSnippet title="LICENSE.txt" text={notice.text} wrap />
            </TraceCollapsibleContent>
          </TraceCollapsible>
        ))}
      </Trace>
      <h2>运行依赖</h2>
      <p>
        感谢 React、Base UI、Phosphor Icons、Shiki、Streamdown、Pierre Diffs
        及其他依赖的贡献者。各依赖保留自身许可，Archer 的 MIT 许可不替代这些许可。
      </p>
      {import.meta.env.PROD && (
        <p>
          <a href="./licenses/dependencies.txt" target="_blank" rel="noreferrer">
            查看本次构建依赖的版权与许可全文
          </a>
        </p>
      )}
    </section>
  );
}
