import { PlanSteps } from '@archer/ui';

/** 独立列表只演示固定声明，停止状态不把未完成步骤改成完成。 */
export default function Example({ state = 'pending' }: { state?: string }) {
  const pending = state === 'pending';
  const completed = state === 'completed';
  return (
    <PlanSteps
      executionStopped={state === 'stopped'}
      steps={[
        {
          id: 'read',
          text: '读取项目说明',
          status: pending ? 'pending' : 'completed',
        },
        {
          id: 'verify',
          text: '核对执行与恢复边界',
          status: completed ? 'completed' : pending ? 'pending' : 'running',
        },
        {
          id: 'report',
          text: '整理检查结果',
          status: completed ? 'completed' : 'pending',
        },
      ]}
    />
  );
}
