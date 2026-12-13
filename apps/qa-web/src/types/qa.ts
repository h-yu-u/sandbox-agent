export type HarnessKind = 'claude' | 'codex' | 'opencode';

export type QaStatus = 'passed' | 'failed' | 'needs_human' | 'partial';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface QaCase {
  name: string;
  status: 'passed' | 'failed' | 'skipped' | 'blocked';
  detail: string;
  screenshot?: string;
}

export interface QaFinding {
  severity: FindingSeverity;
  title: string;
  detail: string;
  screenshot?: string;
}

export interface QaReport {
  title: string;
  target_url: string;
  status: QaStatus;
  summary: string;
  generated_at: string;
  cases: QaCase[];
  findings: QaFinding[];
  artifacts: string[];
}

export interface ModelOption {
  id: string;
  endpoints: string[];
}

export interface TimelineStep {
  id: string;
  kind: 'thinking' | 'tool_call' | 'tool_result' | 'need_human' | 'info' | 'error';
  title: string;
  detail?: string;
  timestamp: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  harness?: HarnessKind;
  model?: string;
  status: 'streaming' | 'done' | 'needs_human' | 'stopped' | 'error';
  needHumanReason?: string;
  steps: TimelineStep[];
  createdAt: string;
}

export interface QaSession {
  id: string;
  title: string;
  targetUrl: string;
  sandboxId: string;
  vncUrl: string;
  apiUrl: string;
  harness: HarnessKind;
  model: string;
  harnessSessions: Partial<Record<HarnessKind, string>>;
  models: ModelOption[];
  messages: ChatMessage[];
  report: QaReport | null;
  artifacts: string[];
  runningProcessId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceFileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
}

export interface HealthResponse {
  status: string;
  manager_reachable: boolean;
  harness_image: string;
}

export type StreamEvent =
  | { type: 'message_start'; messageId: string; processId: string }
  | { type: 'session'; harness: HarnessKind; harnessSessionId: string }
  | { type: 'step'; step: TimelineStep }
  | { type: 'text'; text: string; replace?: boolean }
  | { type: 'need_human'; reason: string }
  | { type: 'report_ready'; report: QaReport | null; artifacts: string[] }
  | { type: 'error'; message: string }
  | { type: 'done'; exitCode: number | null; status: ChatMessage['status'] };

export interface QuickScenario {
  id: string;
  label: string;
  desc: string;
  prompt: string;
}
