import { randomUUID } from 'crypto';
import { ModelResult } from '../../src/service/resume/client';
import { CONSENT, ResumeDocument } from '../../src/service/resume/input';
import { Selection } from '../../src/service/resume/prompt';

export function draft(): ResumeDocument {
  return {
    format: 'pdf',
    pages: [{ lines: 6, chars: 145, small: 4, columns: true }],
    paragraphs: 6,
    tables: 0,
    edited: false,
    flags: [
      { type: 'age', position: 1 },
      { type: 'origin', position: 1 },
    ],
    blocks: [
      { id: 2, page: 1, text: '擅长沟通，学习能力强' },
      { id: 3, page: 1, text: '项目任务是解决测试环境的列表慢查询' },
      {
        id: 4,
        page: 1,
        text: '参与订单查询接口开发，使用索引排查慢查询，补充回归测试',
      },
      {
        id: 5,
        page: 1,
        text: '开发工具包含 Git 和 TypeScript，整理查询接口文档',
      },
      { id: 6, page: 1, text: '计划继续对比其他方案的性能表现' },
    ],
  };
}
export function body(requestId = randomUUID()) {
  return { requestId, consent: CONSENT, document: draft() };
}
export function selection(): Selection {
  return {
    focus: { score: 60, issue: 'generic', ref: '2.1' },
    project: { score: 70, issue: 'outcome', ref: '4.1' },
    layout: { score: 88, issue: 'long', ref: '5.1' },
    projects: [
      {
        lead: '4.1',
        task: '3.1',
        action: '4.1',
        result: null,
        question: 'verify',
        strategy: null,
      },
    ],
  };
}
export function result(): ModelResult {
  return {
    selection: selection(),
    meta: {
      model: 'deepseek-flash',
      fingerprint: null,
      inputTokens: 400,
      outputTokens: 120,
      durationMs: 2,
    },
  };
}
