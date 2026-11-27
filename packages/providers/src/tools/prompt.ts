/**
 * 工具自描述与载荷文本统一导出入口；面向模型的文字使用英文，宿主界面的摘要使用中文。
 * 实际定义按能力域拆分在 `./prompts/` 目录下的独立模块中，避免单文件过长。
 */
export * from './prompts/common.js';
export * from './prompts/files.js';
export * from './prompts/search.js';
export * from './prompts/plan-ask.js';
export * from './prompts/shell-history.js';
