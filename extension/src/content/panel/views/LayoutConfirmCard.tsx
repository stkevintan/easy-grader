/**
 * AI 整页布局识别结果确认卡片：
 * 展示识别摘要、实际抓取的答卷预览图，并同步在原网页上高亮标出识别区域；
 * 只有老师点击「确认使用」后才写入生效，支持切换拼接方向（上下/左右/重叠）并实时刷新预览。
 */
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PicStitch } from '../../../shared/adapter-config';
import { captureAnswerPreview } from '../../capture';
import { buildProposalPicConfig, clearLayoutOverlay, showLayoutOverlay } from '../../layout-detect';
import { confirmLayoutProposal, dismissLayoutProposal, triggerAiLayoutDetect } from '../controller';
import { layoutDetecting, type PendingLayoutProposal } from '../store';

interface Props {
  pending: PendingLayoutProposal;
}

const STITCH_LABELS: Record<PicStitch, string> = {
  vertical: '上下拼接',
  horizontal: '左右拼接',
  overlay: '重叠合成',
};

export function LayoutConfirmCard({ pending }: Props) {
  const { proposal, source } = pending;
  const [stitch, setStitch] = useState<PicStitch>(proposal.picConfig.stitch ?? 'vertical');
  const [previewUrl, setPreviewUrl] = useState<string>(proposal.previewDataUrl);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);
  const genRef = useRef(0);

  // 新提案到来或组件卸载时作废旧的异步预览请求并重置本地状态
  useEffect(() => {
    genRef.current++;
    setStitch(proposal.picConfig.stitch ?? 'vertical');
    setPreviewUrl(proposal.previewDataUrl);
    setPreviewErr(null);
    setRefreshing(false);
    return () => { genRef.current++; };
  }, [proposal]);

  // 在原网页上同步高亮识别区域，卸载或取消时自动清除
  useEffect(() => {
    const built = buildProposalPicConfig(proposal.plan, proposal.candidates, stitch);
    showLayoutOverlay(built.highlightRects);
    return () => clearLayoutOverlay();
  }, [proposal, stitch]);

  const multiElements = proposal.plan.mode === 'elements' && proposal.plan.ids.length > 1;
  const summary = proposal.plan.mode === 'elements'
    ? `选中 ${proposal.plan.ids.map((id) => `#${id}`).join('、')}（${proposal.picConfig.type}）${multiElements ? ` · ${STITCH_LABELS[stitch]}` : ''}${proposal.picConfig.useVisibleCrop ? ' · 按可见区裁剪' : ''}`
    : `页面可见区域框选（${Math.round((proposal.picConfig.rect?.w ?? 0) * 100)}%×${Math.round((proposal.picConfig.rect?.h ?? 0) * 100)}%）`;

  const switchStitch = (next: PicStitch) => {
    if (next === stitch || refreshing) return;
    setStitch(next);
    const gen = ++genRef.current;
    setRefreshing(true);
    setPreviewErr(null);
    const built = buildProposalPicConfig(proposal.plan, proposal.candidates, next);
    void captureAnswerPreview(built.picConfig, { stitch: next === 'horizontal' ? 'horizontal' : 'vertical' })
      .then((res) => {
        if (gen !== genRef.current) return;
        setPreviewUrl(res.dataUrl);
        setRefreshing(false);
      })
      .catch((e) => {
        if (gen !== genRef.current) return;
        setPreviewErr(e instanceof Error ? e.message : String(e));
        setRefreshing(false);
      });
  };

  const rescan = () => {
    void triggerAiLayoutDetect({
      source: 'manual',
      target: pending.target,
      draft: pending.draft,
      onApplied: pending.onApplied,
    });
  };

  return (
    <div class="layout-confirm" role="region" aria-label="AI 识别答卷区域确认">
      <div class="field-head">
        <b>{source === 'resize' ? '窗口尺寸已变化 · 请确认 AI 重识别区域' : 'AI 已识别答卷区域，请确认'}</b>
        <button type="button" class="link" disabled={layoutDetecting.value} onClick={() => dismissLayoutProposal()}>关闭</button>
      </div>
      <div class="layout-confirm-meta">{summary}</div>
      {proposal.plan.reason && <div class="layout-confirm-reason">{proposal.plan.reason}</div>}

      {multiElements && (
        <div class="seg-row" style="margin:6px 0">
          <span class="seg-label">组合方式</span>
          <div class="seg-group" role="group" aria-label="多画布组合方式">
            {(['vertical', 'horizontal', 'overlay'] as PicStitch[]).map((dir) => (
              <button
                key={dir}
                type="button"
                class={`seg-btn ${stitch === dir ? 'active' : ''}`}
                disabled={refreshing || layoutDetecting.value}
                onClick={() => switchStitch(dir)}
              >
                {STITCH_LABELS[dir]}
              </button>
            ))}
          </div>
        </div>
      )}

      {previewErr ? (
        <div class="msg error" role="alert">{previewErr}</div>
      ) : refreshing ? (
        <div class="layout-confirm-preview loading">正在按新组合方式刷新预览…</div>
      ) : (
        <div class="layout-confirm-preview">
          <img src={previewUrl} alt="AI 识别到的答卷区域预览" draggable={false} />
        </div>
      )}

      <div class="foot" style="margin-top:8px">
        <button
          type="button"
          class="btn primary grow"
          disabled={refreshing || layoutDetecting.value || !!previewErr}
          onClick={() => void confirmLayoutProposal(multiElements ? stitch : undefined)}
        >
          确认使用
        </button>
        <button
          type="button"
          class="btn"
          disabled={refreshing || layoutDetecting.value}
          onClick={rescan}
        >
          {layoutDetecting.value ? '扫描中…' : '重新扫描'}
        </button>
        <button
          type="button"
          class="btn"
          disabled={layoutDetecting.value}
          onClick={() => dismissLayoutProposal()}
        >
          取消
        </button>
      </div>
    </div>
  );
}
