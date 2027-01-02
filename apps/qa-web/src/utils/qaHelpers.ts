import type { HarnessKind, QaReport, QuickScenario } from '../types/qa';

export const HARNESS_OPTIONS: ReadonlyArray<{ value: HarnessKind; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
];

export const QUICK_SCENARIOS: ReadonlyArray<QuickScenario> = [
  {
    id: 'build-prd',
    label: '照 PRD 做一个功能',
    desc: '把需求文档拖进来。先给你看方案和验收标准，你点头再动手',
    prompt: '照这份 PRD 做：先读完需求，再看一遍现有代码，写一份方案给我确认，有不清楚的先问我。',
  },
  {
    id: 'fix-bug',
    label: '修一个 bug',
    desc: '先复现再改，跑过测试后把改动给你看，你点同意才提交',
    prompt: '帮我修一个 bug：（说说现象，最好带上怎么复现）。先复现，再改，改完跑一下相关的测试，把改动给我看。',
  },
  {
    id: 'read-repo',
    label: '看懂一个仓库',
    desc: '讲清楚它是做什么的、怎么跑起来、模块怎么分工',
    prompt: '看一下这个代码仓库，告诉我它是做什么的、怎么跑起来、主要模块怎么分工，有什么要注意的坑。',
  },
  {
    id: 'smoke',
    label: '测一下网页',
    desc: '在真实浏览器里走一遍核心流程，出一份带截图的报告',
    prompt: '帮我巡检一下目标网址的核心主流程：首屏能不能正常打开、主导航和核心按钮能不能用，有报错就记下来，关键步骤截图，最后出一份测试报告。',
  },
  {
    id: 'record-replay',
    label: '录一条能反复跑的用例',
    desc: '连接口响应一起录下来，以后随时回放，不依赖后端',
    prompt: '把目标网址的核心流程录成可回放的用例：固定时钟和随机数、自动处理弹窗，接口响应一起录下来；录完回放 3 次确认稳定，结果写进报告。',
  },
  {
    id: 'script',
    label: '写个脚本或处理数据',
    desc: '说清楚输入和想要的结果，它写完会先跑一遍给你看',
    prompt: '帮我写个脚本：（要处理什么、输入在哪、结果要什么样）。写完先拿样例跑一遍，把结果给我看。',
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
