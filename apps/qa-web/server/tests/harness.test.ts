import { describe, expect, it } from 'vitest';
import {
  buildHarnessCommand,
  buildPromptWithContext,
  extractNeedHuman,
  normalizeQaReport,
  parseHarnessJsonLine,
  sanitizeArtifactPath,
} from '../src/core/harness.js';

describe('buildHarnessCommand', () => {
  it('builds claude stream-json command with resume and model', () => {
    const cmd = buildHarnessCommand({
      harness: 'claude',
      prompt: "test 'quote'",
      model: 'deepseek/deepseek-flash',
      harnessSessionId: 'sid-1',
    });
    expect(cmd).toContain('claude -p --dangerously-skip-permissions --output-format stream-json --verbose');
    expect(cmd).toContain("--resume 'sid-1'");
    expect(cmd).toContain("--model 'deepseek/deepseek-flash'");
    expect(cmd).toContain("'test '\\''quote'\\'''");
  });

  it('builds codex exec json command with resume', () => {
    const cmd = buildHarnessCommand({
      harness: 'codex',
      prompt: 'check login',
      model: 'codex/gpt-6.3-astra',
      harnessSessionId: 'th-2',
    });
    expect(cmd).toBe("codex exec --skip-git-repo-check --json -m 'codex/gpt-6.3-astra' resume 'th-2' 'check login'");
  });

  it('builds opencode run json command prefixing magpie provider', () => {
    const cmd = buildHarnessCommand({
      harness: 'opencode',
      prompt: 'run smoke',
      model: 'deepseek/deepseek-flash',
      harnessSessionId: 'oc-3',
    });
    expect(cmd).toBe("opencode run --format json -m 'magpie/deepseek/deepseek-flash' -s 'oc-3' 'run smoke'");
  });
});

describe('parseHarnessJsonLine', () => {
  it('extracts claude session id, tool_use step, and final result', () => {
    const toolLine = JSON.stringify({
      type: 'assistant',
      session_id: 's-abc',
      message: {
        content: [
          { type: 'tool_use', name: 'Bash', input: { command: 'qa-browser goto https://example.com' } },
        ],
      },
    });
    const parsed = parseHarnessJsonLine('claude', toolLine);
    expect(parsed.harnessSessionId).toBe('s-abc');
    expect(parsed.steps[0]?.title).toBe('打开测试页面');

    const resLine = JSON.stringify({
      type: 'result',
      session_id: 's-abc',
      result: '[NEED_HUMAN] 请在右侧浏览器完成短信登录验证',
    });
    const parsedRes = parseHarnessJsonLine('claude', resLine);
    expect(parsedRes.needHumanReason).toBe('请在右侧浏览器完成短信登录验证');
    expect(parsedRes.finalText).toContain('[NEED_HUMAN]');
  });

  it('parses codex command execution and agent message', () => {
    const started = parseHarnessJsonLine(
      'codex',
      JSON.stringify({
        type: 'item.started',
        thread_id: 'th-9',
        item: { type: 'command_execution', command: 'qa-browser screenshot /workspace/artifacts/a.png' },
      }),
    );
    expect(started.harnessSessionId).toBe('th-9');
    expect(started.steps[0]?.title).toBe('保存页面截图');

    const done = parseHarnessJsonLine(
      'codex',
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: '测试已完成，全部通过。' },
      }),
    );
    expect(done.finalText).toBe('测试已完成，全部通过。');
  });

  it('parses opencode text and tool_use events', () => {
    const parsed = parseHarnessJsonLine(
      'opencode',
      JSON.stringify({
        type: 'tool_use',
        sessionID: 'oc-7',
        part: { tool: 'bash', state: { input: { command: 'qa-browser click --ref e12' } } },
      }),
    );
    expect(parsed.harnessSessionId).toBe('oc-7');
    expect(parsed.steps[0]?.title).toBe('点击页面元素');
  });
});

describe('helpers and report normalization', () => {
  it('prepends targetUrl when missing from prompt', () => {
    expect(buildPromptWithContext('检查登录流程', 'https://app.test')).toContain('https://app.test');
    expect(buildPromptWithContext('访问 https://app.test', 'https://app.test')).toBe('访问 https://app.test');
  });

  it('extracts [NEED_HUMAN] markers cleanly', () => {
    expect(extractNeedHuman('发现验证码\n[NEED_HUMAN] 请完成图形验证码后继续\n')).toBe('请完成图形验证码后继续');
    expect(extractNeedHuman('全部通过')).toBeNull();
  });

  it('blocks path traversal in artifact paths and normalizes reports', () => {
    expect(sanitizeArtifactPath('../etc/passwd')).toBeNull();
    expect(sanitizeArtifactPath('/workspace/artifacts/step-1.png')).toBe('artifacts/step-1.png');

    const report = normalizeQaReport({
      title: '登录回归',
      target_url: 'https://demo.local',
      status: 'failed',
      summary: '按钮点击无效',
      cases: [{ name: '提交表单', status: 'failed', detail: '无反应', screenshot: '/workspace/artifacts/bug.png' }],
      findings: [{ severity: 'high', title: 'onclick 语法错误', detail: '双引号截断', screenshot: '../escape.png' }],
      artifacts: ['artifacts/bug.png', '../secret'],
    });
    expect(report?.cases[0]?.screenshot).toBe('artifacts/bug.png');
    expect(report?.findings[0]?.screenshot).toBeUndefined();
    expect(report?.artifacts).toEqual(['artifacts/bug.png']);
  });
});

describe('buildPromptWithContext flag safety', () => {
  it('never lets a prompt start with a dash', () => {
    expect(buildPromptWithContext('--help me test')).not.toMatch(/^-/);
    expect(buildPromptWithContext('-x', 'https://a.example')).not.toMatch(/^-/);
  });
});
