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
      '请使用 qa-browser 打开目标网址，检查首屏渲染与核心按钮/导航交互是否正常，记录异常与 Console 报错，在关键步骤截图并生成 /workspace/report.json。',
  },
  {
    id: 'exploratory',
    label: '探索性找 Bug',
    desc: '模拟真实用户测试表单、空值、异常输入与页面跳转，定位明显缺陷',
    prompt:
      '请作为资深 QA 工程师对目标网址进行探索性测试：重点验证表单输入、边界值、错误提示和关键操作反馈，发现问题立即截图存证并写入 /workspace/report.json。',
  },
  {
    id: 'login-flow',
    label: '含登录 / 人工接管流程',
    desc: '自动走到登录或验证码环节后暂停，等你在右侧浏览器登录后继续测试',
    prompt:
      '请打开目标网址并验证登录后的主页面功能；如果遇到登录表单、短信验证码或二次认证，请截图并输出 [NEED_HUMAN] 提示让我接管操作，我完成后再继续。',
  },
  {
    id: 'playwright',
    label: '沉淀 Playwright 回归脚本',
    desc: '先跑通真实浏览器验证，再生成可复用的 Playwright 回归测试用例',
    prompt:
      '请先用 qa-browser 实际走通目标网址的核心交互流程并截图验证，然后把通过的流程整理为 Playwright 测试脚本保存到 /workspace/tests/regression.spec.ts，并写入 /workspace/report.json。',
  },
  {
    id: 'record-replay',
    label: '录制可回放用例（含接口 Mock）',
    desc: '固定时钟与随机数，录制核心流程和接口响应，回放 3 次确认稳定，可在「回放用例」里反复执行',
    prompt:
      '请按 qa-sop 的「Record Once, Replay Many Times」流程：先用 qa-browser env 固定时钟、随机种子并自动处理弹窗，用 qa-browser agent status 检查组件 bridge；然后 qa-browser record start 录制目标网址的核心流程（有 bridge 时优先用 agent act 并加 --expect 断言），record stop 保存后执行 qa-browser replay --repeat 3，把回放结果写入 /workspace/report.json。',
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
