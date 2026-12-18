import { BadRequestException, Inject, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { APP_CONFIG, hasSeparateOcrModel, resolveOcrModelConfig, type AppConfig, type ModelConfig } from '../config';
import { ModelProfile } from '../entities';
import { VisionService } from './vision.service';

/** 可以在控制台按方案覆盖的字段 */
export const PROFILE_FIELDS = [
  'model',
  'baseUrl',
  'apiKey',
  'ocrModel',
  'ocrBaseUrl',
  'ocrApiKey',
  'temperature',
  'maxTokens',
  'reasoningEffort',
  'ocrReasoningEffort',
  'sampleCount',
  'scoreWithImage',
  'timeoutMs',
] as const;

export type ProfileField = (typeof PROFILE_FIELDS)[number];
export type ProfilePatch = Partial<{
  model: string;
  baseUrl: string;
  apiKey: string;
  ocrModel: string;
  ocrBaseUrl: string;
  ocrApiKey: string;
  temperature: number;
  maxTokens: number;
  reasoningEffort: string;
  /** 转录阶段的思考强度；空字符串表示不传 */
  ocrReasoningEffort: string;
  sampleCount: number;
  scoreWithImage: boolean;
  timeoutMs: number;
}>;

export interface ProfileView {
  name: string;
  model: string;
  baseUrl: string;
  apiKeyConfigured: boolean;
  /** 独立识图模型配置（为空字符串表示沿用主模型） */
  ocrModel: string;
  ocrBaseUrl: string;
  ocrApiKeyConfigured: boolean;
  params: {
    temperature: number;
    maxTokens: number;
    reasoningEffort: string;
    ocrReasoningEffort: string;
    sampleCount: number;
    scoreWithImage: boolean;
    timeoutMs: number;
  };
  /** 哪些字段来自控制台（其余沿用环境变量） */
  overrides: string[];
  vision: { ok: boolean; checkedAt: string | null; error: string };
  updated: { at: string | null; byName: string };
  ready: boolean;
  /** 方案定义在服务器的 MODEL_PROFILES 里：控制台不能删除，只能恢复/覆盖 */
  envBacked: boolean;
}

/**
 * 模型方案：default 是默认模型，其余名字对应功能开关 model_profile。
 * 每个方案 = 环境变量 MODEL_* 打底 + 方案行里填过的字段；保存前必须通过视觉探测。
 */
@Injectable()
export class ModelProfilesService implements OnModuleInit {
  private rows = new Map<string, ModelProfile>();

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    @InjectRepository(ModelProfile) private readonly repo: Repository<ModelProfile>,
    private readonly vision: VisionService,
  ) {}

  async onModuleInit() {
    await this.reload();
  }

  private async reload() {
    this.rows = new Map((await this.repo.find()).map((r) => [r.name, r]));
  }

  /** default 在前，其余按名字排序；env 里定义但还没落库的方案也算 */
  names(): string[] {
    const extra = new Set([...Object.keys(this.cfg.modelProfiles), ...this.rows.keys()]);
    extra.delete('default');
    return ['default', ...[...extra].sort()];
  }

  has(name: string): boolean {
    return name === 'default' || this.rows.has(name) || Object.hasOwn(this.cfg.modelProfiles, name);
  }

  /** 某个方案实际生效的模型配置 */
  config(name = 'default'): ModelConfig {
    const out: ModelConfig = { ...this.cfg.model };
    // 全局 MODEL_OCR_* 只作用于 default，不跨方案泄漏给其他命名方案
    if (name !== 'default') {
      out.ocrModel = '';
      out.ocrBaseUrl = '';
      out.ocrApiKey = '';
      if (Object.hasOwn(this.cfg.modelProfiles, name)) Object.assign(out, this.cfg.modelProfiles[name]);
    }
    const row = this.rows.get(name);
    if (row) {
      if (row.model) out.name = row.model;
      if (row.baseUrl) out.baseUrl = row.baseUrl.replace(/\/+$/, '');
      if (row.apiKey != null) out.apiKey = row.apiKey;
      if (row.ocrModel != null) out.ocrModel = row.ocrModel;
      if (row.ocrBaseUrl != null) out.ocrBaseUrl = row.ocrBaseUrl.replace(/\/+$/, '');
      if (row.ocrApiKey != null) out.ocrApiKey = row.ocrApiKey;
      if (row.temperature != null) out.temperature = row.temperature;
      if (row.maxTokens != null) out.maxTokens = row.maxTokens;
      if (row.reasoningEffort != null) out.reasoningEffort = row.reasoningEffort as ModelConfig['reasoningEffort'];
      if (row.ocrReasoningEffort != null) out.ocrReasoningEffort = row.ocrReasoningEffort as ModelConfig['ocrReasoningEffort'];
      if (row.sampleCount != null) out.sampleCount = row.sampleCount;
      if (row.scoreWithImage != null) out.scoreWithImage = row.scoreWithImage;
      if (row.timeoutMs != null) out.timeoutMs = row.timeoutMs;
    }
    out.baseUrl = (out.baseUrl || '').replace(/\/+$/, '');
    out.ocrModel = (out.ocrModel || '').trim();
    out.ocrBaseUrl = (out.ocrBaseUrl || '').trim().replace(/\/+$/, '');
    out.ocrApiKey = (out.ocrApiKey || '').trim();
    // 转录强度：显式设置优先，否则继承这个方案实际的打分强度（不是全局的）
    const explicitOcr =
      (row?.ocrReasoningEffort as ModelConfig['ocrReasoningEffort'] | null) ??
      (name !== 'default' ? this.cfg.modelProfiles[name]?.ocrReasoningEffort : undefined) ??
      this.cfg.model.ocrReasoningEffort;
    out.ocrReasoningEffort = explicitOcr ?? out.reasoningEffort;
    return out;
  }

  view(name: string): ProfileView {
    const m = this.config(name);
    const row = this.rows.get(name);
    const overrides = row
      ? PROFILE_FIELDS.filter((k) => (k === 'model' || k === 'baseUrl' ? row[k] != null && row[k] !== '' : row[k] != null))
      : [];
    return {
      name,
      model: m.name,
      baseUrl: m.baseUrl,
      apiKeyConfigured: Boolean(m.apiKey),
      ocrModel: m.ocrModel || '',
      ocrBaseUrl: m.ocrBaseUrl || '',
      ocrApiKeyConfigured: Boolean(m.ocrApiKey),
      params: {
        temperature: m.temperature,
        maxTokens: m.maxTokens,
        reasoningEffort: m.reasoningEffort || '',
        ocrReasoningEffort: m.ocrReasoningEffort ?? '',
        sampleCount: m.sampleCount,
        scoreWithImage: m.scoreWithImage,
        timeoutMs: m.timeoutMs,
      },
      overrides,
      vision: { ok: row?.visionOk ?? false, checkedAt: row?.visionCheckedAt?.toISOString() ?? null, error: row?.visionError ?? '' },
      updated: { at: row?.updatedAt?.toISOString() ?? null, byName: row?.updatedByName ?? '' },
      ready: Boolean(m.apiKey && m.baseUrl && m.name),
      envBacked: name !== 'default' && Object.hasOwn(this.cfg.modelProfiles, name),
    };
  }

  list(): ProfileView[] {
    return this.names().map((n) => this.view(n));
  }

  /** 保存方案；改过模型/地址/密钥或第一次保存时先做视觉探测，探测不过直接拒绝 */
  async save(name: string, patch: ProfilePatch, actor: { id: number; name: string }): Promise<void> {
    if (!/^[\w.-]{1,40}$/.test(name)) throw new BadRequestException('方案名只能是字母、数字、下划线、点和短横线');
    // @IsOptional() 会放过 null；null 不是「不改」，直接拒绝，免得后面 .trim() 抛 500
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) throw new BadRequestException(`${k} 不能为 null`);
    }
    const existing = this.rows.get(name);
    // 在副本上改，探测通过、落库成功之后才更新缓存：探测失败时线上配置不能被动过
    const row: ModelProfile = existing ? ({ ...existing } as ModelProfile) : this.repo.create({ name });
    const next: ModelConfig = { ...this.config(name) };

    if (patch.model !== undefined) next.name = patch.model.trim();
    if (patch.baseUrl !== undefined) next.baseUrl = patch.baseUrl.trim().replace(/\/+$/, '');
    if (patch.apiKey !== undefined) {
      // 清掉覆盖后，这个方案实际会继承 MODEL_PROFILES 里的 key（如果有），否则才是全局 MODEL_API_KEY
      const inherited = (name !== 'default' ? this.cfg.modelProfiles[name]?.apiKey : '') || this.cfg.model.apiKey;
      next.apiKey = patch.apiKey === '' ? inherited : patch.apiKey.trim();
    }
    const envOcrModel = (name === 'default' ? this.cfg.model.ocrModel : this.cfg.modelProfiles[name]?.ocrModel) ?? '';
    const envOcrBaseUrl = ((name === 'default' ? this.cfg.model.ocrBaseUrl : this.cfg.modelProfiles[name]?.ocrBaseUrl) ?? '').trim().replace(/\/+$/, '');
    const envOcrApiKey = ((name === 'default' ? this.cfg.model.ocrApiKey : this.cfg.modelProfiles[name]?.ocrApiKey) ?? '').trim();
    if (patch.ocrModel !== undefined) next.ocrModel = patch.ocrModel.trim();
    if (patch.ocrBaseUrl !== undefined) next.ocrBaseUrl = patch.ocrBaseUrl.trim().replace(/\/+$/, '');
    if (patch.ocrApiKey !== undefined) {
      next.ocrApiKey = patch.ocrApiKey.trim();
    }
    if (patch.temperature !== undefined) next.temperature = patch.temperature;
    if (patch.maxTokens !== undefined) next.maxTokens = patch.maxTokens;
    if (patch.reasoningEffort !== undefined) next.reasoningEffort = patch.reasoningEffort as ModelConfig['reasoningEffort'];
    if (patch.ocrReasoningEffort !== undefined) next.ocrReasoningEffort = patch.ocrReasoningEffort as ModelConfig['ocrReasoningEffort'];
    if (patch.sampleCount !== undefined) next.sampleCount = patch.sampleCount;
    if (patch.scoreWithImage !== undefined) next.scoreWithImage = patch.scoreWithImage;
    if (patch.timeoutMs !== undefined) next.timeoutMs = patch.timeoutMs;

    // 打分强度改了以后，转录强度要按同一套优先级重算（否则探测用的还是旧的继承值）
    if (patch.ocrReasoningEffort === undefined) {
      const explicitOcr =
        ((existing?.ocrReasoningEffort as ModelConfig['ocrReasoningEffort'] | null) ?? undefined) ??
        (name !== 'default' ? this.cfg.modelProfiles[name]?.ocrReasoningEffort : undefined) ??
        this.cfg.model.ocrReasoningEffort;
      next.ocrReasoningEffort = explicitOcr ?? next.reasoningEffort;
    }

    const validateHttpUrl = (raw: string, label: string) => {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        throw new BadRequestException(`${label}不是合法的 URL，例如 https://api.deepseek.com`);
      }
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new BadRequestException(`${label}必须是 http(s)`);
    };
    if (patch.baseUrl !== undefined && next.baseUrl !== '') validateHttpUrl(next.baseUrl, '接口地址');
    if (patch.ocrBaseUrl !== undefined && next.ocrBaseUrl) validateHttpUrl(next.ocrBaseUrl, '识图接口地址');
    if (!next.name || !next.baseUrl || !next.apiKey) throw new BadRequestException('模型名、接口地址、API Key 都必须有值（可以沿用环境变量）');

    const ocrNext = resolveOcrModelConfig(next);
    const separateOcr = hasSeparateOcrModel(next);
    const mainVisionNeeded = (next.scoreWithImage || !this.cfg.ocr.twoPass) && separateOcr;
    const ocrChanged =
      patch.ocrModel !== undefined ||
      patch.ocrBaseUrl !== undefined ||
      patch.ocrApiKey !== undefined ||
      (!next.ocrModel && patch.model !== undefined) ||
      (!next.ocrBaseUrl && patch.baseUrl !== undefined) ||
      (!next.ocrApiKey && patch.apiKey !== undefined) ||
      !row.visionOk;
    const mainChanged =
      patch.model !== undefined ||
      patch.baseUrl !== undefined ||
      patch.apiKey !== undefined ||
      patch.scoreWithImage !== undefined ||
      !row.visionOk;

    if (ocrChanged || (mainVisionNeeded && mainChanged)) {
      const ocrProbe = await this.vision.probe(ocrNext);
      row.visionOk = ocrProbe.ok;
      row.visionError = ocrProbe.error;
      row.visionCheckedAt = new Date();
      if (!ocrProbe.ok) {
        const prefix = separateOcr ? '识图模型不能读图，没有保存' : '这个模型不能读图，没有保存';
        throw new BadRequestException(`${prefix}：${ocrProbe.error}`);
      }
      if (mainVisionNeeded) {
        const mainProbe = await this.vision.probe({ ...next, ocrReasoningEffort: next.reasoningEffort });
        row.visionOk = mainProbe.ok;
        row.visionError = mainProbe.error;
        row.visionCheckedAt = new Date();
        if (!mainProbe.ok) {
          throw new BadRequestException(`打分模型开启了「打分阶段发图」但不能读图，请取消勾选该选项或更换视觉模型：${mainProbe.error}`);
        }
      }
    }

    if (patch.model !== undefined) row.model = next.name;
    if (patch.baseUrl !== undefined) row.baseUrl = next.baseUrl;
    if (patch.apiKey !== undefined) row.apiKey = patch.apiKey === '' ? null : next.apiKey;
    if (patch.ocrModel !== undefined) row.ocrModel = next.ocrModel === '' && !envOcrModel.trim() ? null : (next.ocrModel ?? '');
    if (patch.ocrBaseUrl !== undefined) row.ocrBaseUrl = next.ocrBaseUrl === '' && !envOcrBaseUrl ? null : (next.ocrBaseUrl ?? '');
    if (patch.ocrApiKey !== undefined) row.ocrApiKey = next.ocrApiKey === '' && !envOcrApiKey ? null : (next.ocrApiKey ?? '');
    if (patch.temperature !== undefined) row.temperature = patch.temperature;
    if (patch.maxTokens !== undefined) row.maxTokens = patch.maxTokens;
    if (patch.reasoningEffort !== undefined) row.reasoningEffort = patch.reasoningEffort;
    if (patch.ocrReasoningEffort !== undefined) row.ocrReasoningEffort = patch.ocrReasoningEffort;
    if (patch.sampleCount !== undefined) row.sampleCount = patch.sampleCount;
    if (patch.scoreWithImage !== undefined) row.scoreWithImage = patch.scoreWithImage;
    if (patch.timeoutMs !== undefined) row.timeoutMs = patch.timeoutMs;
    row.updatedBy = actor.id;
    row.updatedByName = actor.name;
    await this.repo.save(row);
    await this.reload();
  }

  /** 重新探测一个方案，把结果写回去 */
  async test(name: string): Promise<ProfileView> {
    if (!this.has(name)) throw new NotFoundException('模型方案不存在');
    const cfg = this.config(name);
    const ocrCfg = resolveOcrModelConfig(cfg);
    const separateOcr = hasSeparateOcrModel(cfg);
    let probe = await this.vision.probe(ocrCfg);
    if (!probe.ok && separateOcr) {
      probe = { ...probe, error: `识图模型探测失败：${probe.error}` };
    } else if (probe.ok && (cfg.scoreWithImage || !this.cfg.ocr.twoPass) && separateOcr) {
      const mainProbe = await this.vision.probe({ ...cfg, ocrReasoningEffort: cfg.reasoningEffort });
      if (!mainProbe.ok) {
        probe = { ...mainProbe, error: `打分模型开启了「打分阶段发图」但读图失败：${mainProbe.error}` };
      }
    }
    // 探测期间别人可能改了这个方案：只把视觉结果写到当前这一行，别整行覆盖。
    // 只在环境变量里定义的方案（含 default）还没有行，测试后把结果落库，下次打开页面能看到；
    // 只存在于数据库的方案如果在探测期间被删了，不能凭空重建（会丢掉它的全部覆盖配置）
    const existing = await this.repo.findOneBy({ name });
    const envBacked = name === 'default' || Object.hasOwn(this.cfg.modelProfiles, name);
    if (!existing && !envBacked) throw new NotFoundException('模型方案在处理过程中被删除');
    const fresh = existing ?? this.repo.create({ name });
    fresh.visionOk = probe.ok;
    fresh.visionError = probe.error;
    fresh.visionCheckedAt = new Date();
    await this.repo.save(fresh);
    await this.reload();
    return this.view(name);
  }

  async remove(name: string): Promise<void> {
    if (name === 'default') throw new BadRequestException('默认模型不能删除，只能恢复为环境变量');
    if (Object.hasOwn(this.cfg.modelProfiles, name)) {
      throw new BadRequestException('这个方案定义在服务器的 MODEL_PROFILES 里，删除不了；要停用它请改服务器的 env，控制台只能覆盖或恢复它的参数');
    }
    const row = this.rows.get(name);
    if (!row) throw new NotFoundException('模型方案不存在');
    await this.repo.remove(row);
    await this.reload();
  }

  /** 把方案里控制台覆盖的字段全部清掉，退回环境变量 */
  async reset(name: string): Promise<void> {
    const row = this.rows.get(name);
    if (!row) return;
    if (name === 'default') {
      await this.repo.remove(row);
    } else {
      // model / baseUrl 是非空列，回退时写成空串（等价于「沿用环境变量」）；其余可空
      row.model = '';
      row.baseUrl = '';
      // 视觉探测结果属于旧模型，恢复后必须重新探测
      row.visionOk = false;
      row.visionCheckedAt = null;
      row.visionError = '';
      for (const k of PROFILE_FIELDS) {
        if (k === 'model' || k === 'baseUrl') continue;
        (row as unknown as Record<string, unknown>)[k] = null;
      }
      await this.repo.save(row);
    }
    await this.reload();
  }
}
