import { useState } from 'react';
import {
  Button,
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Dialog,
  Input,
  Popover,
  SearchInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@archer/ui';
import CodeBlockExample from '../examples/CodeBlock';
import MessageExample from '../examples/Message';
import PlanExample from '../examples/Plan';
import ToolExample from '../examples/Tool';
import type { SampleState } from './protocol';

const workspaces = [
  { value: 'current', label: '当前项目' },
  { value: 'example', label: '示例目录' },
];

/** 使用正式组件和桌面样式，交互只在样例内修改本地状态。 */
export function ArcherSpecimen({ state }: { state: SampleState }) {
  const [name, setName] = useState('优化 Skills 加载');
  const [workspace, setWorkspace] = useState('current');
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(name);
  const [search, setSearch] = useState('');

  return (
    <div className="archer-reference-specimen">
      <section>
        <h2>Button · Input</h2>
        <div className="specimen-actions">
          <Button>主操作</Button>
          <Button variant="secondary">次要</Button>
          <Button variant="outline">描边</Button>
          <Button disabled>禁用</Button>
        </div>
        <label>
          任务名称
          <Input value={name} onChange={(event) => setName(event.target.value)} />
        </label>
        <Input
          aria-label="错误输入示例"
          aria-invalid={state === 'error'}
          placeholder={state === 'error' ? '请输入有效名称' : '输入任务说明…'}
        />
      </section>
      <section>
        <h2>Card · Select · Dialog · Popover</h2>
        <Card>
          <CardHeader>
            <CardTitle>工作区设置</CardTitle>
            <CardDescription>切换工作目录或修改任务名称。</CardDescription>
            <CardAction>
              <Popover label="查看说明">此预览使用 Archer 的桌面主题和正式组件。</Popover>
            </CardAction>
          </CardHeader>
          <CardContent>
            <div className="specimen-actions">
              <Select
                items={workspaces}
                value={workspace}
                onValueChange={(value) => setWorkspace(value ?? 'current')}
              >
                <SelectTrigger aria-label="工作目录">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {workspaces.map(({ label, value }) => (
                    <SelectItem key={value} value={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                variant="outline"
                onClick={() => {
                  setDraft(name);
                  setOpen(true);
                }}
              >
                编辑名称
              </Button>
            </div>
          </CardContent>
        </Card>
        <Dialog
          title="编辑任务名称"
          open={open}
          onOpenChange={setOpen}
          actions={
            <>
              <Button variant="secondary" onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button
                onClick={() => {
                  setName(draft);
                  setOpen(false);
                }}
              >
                保存
              </Button>
            </>
          }
        >
          <Input
            aria-label="任务名称"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </Dialog>
      </section>
      <section>
        <h2>搜索</h2>
        <SearchInput
          aria-label="搜索会话"
          placeholder="搜索对话"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          onClear={() => setSearch('')}
        />
      </section>
      <section>
        <h2>Tool · Plan</h2>
        <ToolExample key={state} state={state} />
        <PlanExample key={state} state={state} />
      </section>
      {state === 'completed' && (
        <section>
          <h2>Message · 最终答复</h2>
          <MessageExample />
        </section>
      )}
      <section>
        <h2>Code Block · 增删行</h2>
        <CodeBlockExample state="wrap" />
      </section>
    </div>
  );
}
