/** 控制台用到的接口类型，对应服务端（只取用到的字段） */

export interface User {
  id: number;
  username: string;
  role: string;
  credits: number;
  createdAt: string;
  /** 所属组织；没有组织时为 null */
  org?: { id: number; name: string } | null;
}

export interface AdminOrg {
  id: number;
  name: string;
  description: string;
  enabled: boolean;
  memberCount: number;
  createdAt: string;
}

export interface OrgMember {
  id: number;
  username: string;
  role: 'user' | 'admin';
  credits: number;
  disabled: boolean;
  judged: number;
  lastJudgeAt: string | null;
}

export interface RubricPoint {
  id: string;
  label: string;
  text: string;
  examples: string;
  score: number;
  allowPartial: boolean;
}

export type RubricRule = { kind: 'sum' } | { kind: 'best'; n: number };

export interface Rubric {
  points: RubricPoint[];
  rule: RubricRule;
  version: number;
  basis: string;
  fromReference?: boolean;
  confirmedBy: number | null;
  confirmedAt: string | null;
}

export interface TaskAnalytics {
  taskId: number;
  examTitle: string;
  questionNo: string;
  subject: string;
  maxScore: number;
  total: number;
  skippedOutOfScale?: number;
  confirmed: number;
  avgScore: number;
  fullRate: number;
  passRate: number;
  lowRate: number;
  avgDrift: number | null;
  distribution: { score: number; count: number; ratio: number }[];
  topReasons: { reason: string; count: number }[];
}

export interface TaskAnalyticsReport {
  summary: string;
  weakPoints: string[];
  teachingAdvice: string[];
  practiceQuestions: { title: string; focus: string }[];
}

export interface TaskInfo {
  taskId: number;
  judgeId: string;
  platformHost: string;
  scoreStep: number;
  judged: number;
  confirmed: number;
  exam: { exam: string; subject: string; q_index: string };
  question: { type: string; content: Record<string, string | number | undefined> & { score?: number }; extra?: string };
  majorInput: { key: string; name: string; content: string };
  rubricPoints?: Rubric | null;
  rubricVersion?: number;
  rubricBasis?: string;
  rubricBasisChanged?: boolean;
}

export interface RecordItem {
  id: number;
  gradingId: string;
  userId: number;
  username?: string | null;
  taskId: number;
  examTitle?: string | null;
  questionNo?: string | null;
  platformHost?: string | null;
  score: number;
  aiScore: number | null;
  maxScore: number | null;
  reason?: string;
  reasons?: string[];
  comment?: string;
  finalScore: number | null;
  modifiedScore: number | null;
  correctionReason?: 'ocr_error' | 'too_lenient' | 'too_strict' | 'other' | null;
  correctionNote?: string | null;
  autoSubmitted: boolean;
  isAuto: boolean;
  confidence: number | null;
  model: string;
  modelProfile: string;
  latencyMs: number;
  status: 'done' | 'failed';
  charged: boolean;
  error: string;
  createdAt: string;
  confirmedAt: string | null;
  hasImage: boolean;
}

export interface RecordFilters {
  examTitles: string[];
  questionNos: string[];
  users?: { id: number; username: string }[];
}

export interface RecordDetail extends RecordItem {
  ocr: string;
  reasons: string[];
  comment: string;
  task: {
    examTitle: string;
    questionNo: string;
    subject: string;
    questionType: string;
    platformHost: string;
    maxScore: number;
  } | null;
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface MyStats {
  days: number;
  daily: { day: string; done: number; failed: number }[];
  totals: {
    done: number;
    failed: number;
    autoSubmitted: number;
    avgDrift: number | null;
    avgConfidence: number | null;
  };
}

export interface AdapterPreset {
  id: number;
  name: string;
  hostPattern: string;
  pathPattern: string;
  config: unknown;
  note: string;
  createdAt: string;
}

export interface LedgerItem {
  id: number;
  userId?: number;
  delta: number;
  balanceAfter: number;
  reason: string;
  note: string;
  createdAt: string;
}

export interface AdminUser {
  id: number;
  username: string;
  role: 'user' | 'admin';
  credits: number;
  disabled: boolean;
  org: { id: number; name: string } | null;
  lastLoginAt: string | null;
  judged: number;
  lastJudgeAt: string | null;
  createdAt: string;
}

export interface AdminCode {
  id: number;
  code: string;
  credits: number;
  usedCount: number;
  maxUses: number;
  disabled: boolean;
  expiresAt: string | null;
  note: string;
  createdAt: string;
}

export interface AdminInvite {
  id: number;
  orgId: number | null;
  usedCount: number;
  maxUses: number;
  disabled: boolean;
  expiresAt: string | null;
  note: string;
}

export interface AdminRecord {
  id: number;
  userId: number;
  username: string | null;
  examTitle: string | null;
  questionNo: string | null;
  platformHost: string | null;
  maxScore: number | null;
  status: 'done' | 'failed';
  aiScore: number | null;
  finalScore: number | null;
  confidence: number | null;
  autoSubmitted: boolean;
  hasImage: boolean;
  model: string | null;
  modelProfile: string | null;
  latencyMs: number;
  error: string;
  createdAt: string;
}

export interface AdminRecordFilters {
  examTitles: string[];
  questionNos: string[];
}

export interface AdminPreset {
  id: number;
  name: string;
  hostPattern: string;
  pathPattern: string;
  config: { scoreMode?: string; pics?: { type?: string; multiple?: boolean } };
  scope: 'public' | 'private';
  ownerId: number | null;
  enabled: boolean;
  note: string;
  updatedAt: string;
}

export interface AdminStats {
  users: number;
  tasks: number;
  records: number;
  failed: number;
  creditsOutstanding: number;
  avgLatencyMs: number;
  avgConfidence: number;
  avgDrift: number;
  confirmed: number;
  daily: { day: string; done: number; failed: number; users: number }[];
}

export interface FlagOverride {
  scope: 'global' | 'rollout' | 'org' | 'user';
  targetId: number;
  targetName: string;
  value: unknown;
  percent: number | null;
  valid: boolean;
  updatedAt: string;
}

export interface FlagDef {
  key: string;
  type: 'boolean' | 'number' | 'string';
  default: unknown;
  description: string;
  owner: string;
  removeBy: string;
  client: boolean;
  overrides: FlagOverride[];
}

export interface AdminModelProfile {
  name: string;
  model: string;
  baseUrl: string;
  apiKeyConfigured: boolean;
  params: {
    temperature: number;
    maxTokens: number;
    reasoningEffort: string;
    sampleCount: number;
    timeoutMs: number;
  };
  /** 哪些字段来自控制台（其余沿用环境变量） */
  overrides: string[];
  vision: { ok: boolean; checkedAt: string | null; error: string };
  updated: { at: string | null; byName: string };
  ready: boolean;
  envBacked: boolean;
}

export interface AdminModelInfo {
  profiles: AdminModelProfile[];
  fixed: { maxRetries: number; retryDelayMs: number; ocrTwoPass: boolean; maxImageBytes: number };
  gold: { enabled: boolean; maxExamples: number };
  usage: { model: string; total: number; done: number; failed: number; avgLatencyMs: number }[];
}
