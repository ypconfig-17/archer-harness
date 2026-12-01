/** 子进程故障只控制文件读取/写入边界，实际提交仍调用生产 Journal。 */
import fs from 'node:fs/promises';
import process from 'node:process';
import { syncBuiltinESMExports } from 'node:module';
const [directory, mode] = process.argv.slice(2);
const originalOpen = fs.open;
fs.open = async (...args) => {
  const handle = await originalOpen(...args);
  if (String(args[0]).endsWith('.jsonl')) {
    if (mode === 'pause') {
      const read = handle.read.bind(handle);
      let paused = false;
      handle.read = async (...readArgs) => {
        if (paused) return read(...readArgs);
        paused = true;
        process.send('locked');
        await new Promise((resolve) => process.once('message', resolve));
        return read(...readArgs);
      };
    } else {
      const originalWrite = handle.write.bind(handle);
      handle.write = async (bytes, offset = 0, length = bytes.length, position = null) => {
        await originalWrite(bytes, offset, Math.floor(length / 2), position);
        process.exit(23);
      };
    }
  }
  return handle;
};
syncBuiltinESMExports();
const { JsonlAgentJournal } = await import('../../../packages/storage/dist/agent-journal.js');
await new JsonlAgentJournal(directory).append({
  agentId: 'a',
  expectedSeq: 1,
  drafts: [
    { scope: 'agent', event: { type: 'agent.renamed', data: { title: 'child', renamedAt: 100 } } },
  ],
});
process.disconnect();
