import type { HarnessKind, QaReport, QuickScenario } from '../types/qa';

export const HARNESS_OPTIONS: ReadonlyArray<{ value: HarnessKind; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
];

export const QUICK_SCENARIOS: ReadonlyArray<QuickScenario> = [
  {
    id: 'smoke',
    label: '核心主流程巡检',
    desc: '打开目标页面，核对首屏加载、主导航与核心交互，每步截图并输出 QA 报告',
    prompt:
      '帮我巡检一下目标网址的核心主流程：首屏能不能正常打开、主导航和核心按钮能不能用，有报错就记下来，关键步骤截图，最后出一份测试报告。',
  },
  {
    id: 'exploratory',
    label: '探索性找 Bug',
    desc: '模拟真实用户测试表单、空值、异常输入与页面跳转，定位明显缺陷',
    prompt:
      '对目标网址做一轮探索性测试，重点看表单输入、边界值、错误提示和关键操作的反馈，发现问题就截图留证，最后出报告。',
  },
  {
    id: 'login-flow',
    label: '含登录 / 人工接管流程',
    desc: '自动走到登录或验证码环节后暂停，等你在右侧浏览器登录后继续测试',
    prompt:
      '验证目标网址登录后的主页面功能。遇到登录、短信验证码或二次认证就停下来，让我在右侧浏览器里处理，我处理完你再继续。',
  },
  {
    id: 'playwright',
    label: '沉淀 Playwright 回归脚本',
    desc: '先跑通真实浏览器验证，再生成可复用的 Playwright 回归测试用例',
    prompt:
      '先在真实浏览器里走通目标网址的核心流程并截图验证，再把走通的流程整理成 Playwright 回归脚本，保存到 tests/regression.spec.ts，最后出报告。',
  },
  {
    id: 'record-replay',
    label: '录制可回放用例（含接口 Mock）',
    desc: '固定时钟与随机数，录制核心流程和接口响应，回放 3 次确认稳定，可在「回放用例」里反复执行',
    prompt:
      '把目标网址的核心流程录成可回放的用例：固定时钟和随机数、自动处理弹窗，接口响应一起录下来；录完回放 3 次确认稳定，结果写进报告。',
  },
];

export function artifactUrl(sessionId: string, relPath: string): string {
  const encoded = relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${encoded}`;
}

export function isImageArtifact(relPath: string): boolean {
  return /\.(png|jpe?g|webp|gif)$/i.test(relPath);
}

export function formatReportMarkdown(report: QaReport): string {
  const lines: string[] = [
    `# ${report.title}`,
    '',
    `- **目标地址**：${report.target_url || '未指定'}`,
    `- **总体状态**：${report.status}`,
    `- **生成时间**：${report.generated_at}`,
    '',
    '## 总结',
    '',
    report.summary || '（无）',
    '',
  ];

  if (report.cases.length > 0) {
    lines.push('## 用例结果', '');
    for (const c of report.cases) {
      lines.push(`- **[${c.status}] ${c.name}**：${c.detail}${c.screenshot ? `（截图：\`${c.screenshot}\`）` : ''}`);
    }
    lines.push('');
  }

  if (report.findings.length > 0) {
    lines.push('## 发现的问题', '');
    for (const f of report.findings) {
      lines.push(`- **[${f.severity.toUpperCase()}] ${f.title}**：${f.detail}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
