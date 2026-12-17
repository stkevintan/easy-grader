/**
 * 答卷预览、拖拽框选切题、纵/横拼接切换、字迹去灰增强实时预览视图。
 * 框选坐标按归一化比例 [0, 1] 持久化，切到下一份同题答卷时自动复用。
 */
import { h } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CropRect, StitchDirection, TaskInfo } from '../../../shared/protocol';
import { captureAnswerPreview } from '../../capture';
import { normalizeCropRect } from '../../image-ops';
import { closeCropPreview, updateTaskImageOpts } from '../controller';
import { preset, setNotice, taskImageOpts } from '../store';

interface Props {
  task: TaskInfo;
}

export function CropPreviewView({ task }: Props) {
  const initial = taskImageOpts.value;
  const [stitch, setStitch] = useState<StitchDirection>(initial.stitch ?? 'vertical');
  const [enhance, setEnhance] = useState<boolean>(Boolean(initial.enhance));
  const [crop, setCrop] = useState<CropRect | null>(normalizeCropRect(initial.crop));
  const [previewUrl, setPreviewUrl] = useState<string>('');
  const [imgCount, setImgCount] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);

  const stageRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const loadGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const cfg = preset.value?.config;
    if (!cfg) {
      setErr('尚未配置平台适配');
      setLoading(false);
      return;
    }
    const gen = ++loadGenRef.current;
    setLoading(true);
    setErr(null);
    void captureAnswerPreview(cfg.pics, { stitch, enhance })
      .then((res) => {
        if (!mountedRef.current || gen !== loadGenRef.current) return;
        setPreviewUrl(res.dataUrl);
        setImgCount(res.count);
        setLoading(false);
      })
      .catch((e) => {
        if (!mountedRef.current || gen !== loadGenRef.current) return;
        setErr(e instanceof Error ? e.message : String(e));
        setLoading(false);
      });
  }, [stitch, enhance]);

  const toRel = (clientX: number, clientY: number) => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    const x = Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    const y = Math.min(1, Math.max(0, (clientY - box.top) / box.height));
    return { x, y };
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || loading || !previewUrl) return;
    const pt = toRel(e.clientX, e.clientY);
    if (!pt) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    dragStartRef.current = pt;
    setCrop({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const onPointerMove = (e: PointerEvent) => {
    const start = dragStartRef.current;
    if (!start) return;
    const pt = toRel(e.clientX, e.clientY);
    if (!pt) return;
    const x = Math.min(start.x, pt.x);
    const y = Math.min(start.y, pt.y);
    const w = Math.abs(pt.x - start.x);
    const h = Math.abs(pt.y - start.y);
    setCrop({ x, y, w, h });
  };

  const onPointerUp = (e: PointerEvent) => {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    setCrop((prev) => normalizeCropRect(prev));
  };

  const applyAndSave = async () => {
    setSaving(true);
    try {
      const cleanCrop = normalizeCropRect(crop);
      await updateTaskImageOpts(task, {
        crop: cleanCrop ?? undefined,
        stitch,
        enhance,
      });
      if (!mountedRef.current) return;
      setNotice('ok', cleanCrop ? '已应用答卷截取区域，后续同题答卷将自动按此区域切题' : '已保存答卷图像处理设置');
      closeCropPreview(task);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const resetOriginal = async () => {
    setCrop(null);
    setSaving(true);
    try {
      await updateTaskImageOpts(task, { crop: undefined, stitch, enhance });
      if (!mountedRef.current) return;
      setNotice('info', '已还原初始全图');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <div class="crop-view">
      <div class="crop-head">
        <strong>答卷切题与画质预览</strong>
        <span class="muted">在图片上拖拽框选本题作答区域</span>
      </div>

      <div class="seg-row">
        <span class="seg-label">多图拼接</span>
        <div class="seg-group" role="group" aria-label="多图拼接方向">
          <button
            type="button"
            class={`seg-btn ${stitch === 'vertical' ? 'active' : ''}`}
            disabled={loading}
            onClick={() => setStitch('vertical')}
          >
            纵向拼接
          </button>
          <button
            type="button"
            class={`seg-btn ${stitch === 'horizontal' ? 'active' : ''}`}
            disabled={loading}
            onClick={() => setStitch('horizontal')}
          >
            横向拼接
          </button>
        </div>
        {imgCount <= 1 && <span class="muted" style="font-size:11px">单图时无差异</span>}
      </div>

      <label class="crop-check">
        <input
          type="checkbox"
          checked={enhance}
          disabled={loading}
          onChange={(e) => setEnhance((e.target as HTMLInputElement).checked)}
        />
        <span>手写字迹去灰与对比度增强（扫描偏灰/浅铅笔字建议开启）</span>
      </label>

      {err ? (
        <div class="msg error" role="alert">{err}</div>
      ) : loading ? (
        <div class="crop-wrap loading"><div class="crop-loading">正在抓取并渲染答卷预览…</div></div>
      ) : (
        <div class="crop-wrap">
          <div
            ref={stageRef}
            class="crop-stage"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
          >
            <img class="crop-img" src={previewUrl} alt="答卷预览" draggable={false} />
            {crop && crop.w > 0 && crop.h > 0 && (
              <div
                class="crop-box"
                style={{
                  left: `${(crop.x * 100).toFixed(2)}%`,
                  top: `${(crop.y * 100).toFixed(2)}%`,
                  width: `${(crop.w * 100).toFixed(2)}%`,
                  height: `${(crop.h * 100).toFixed(2)}%`,
                }}
              />
            )}
          </div>
        </div>
      )}

      <div class="foot">
        <button type="button" class="btn primary grow" disabled={loading || saving || !!err} onClick={() => void applyAndSave()}>
          {crop ? '应用截取' : '保存设置'}
        </button>
        <button type="button" class="btn" disabled={loading || saving || !crop} onClick={() => void resetOriginal()}>
          还原初始图片
        </button>
        <button type="button" class="btn" disabled={saving} onClick={() => closeCropPreview(task)}>
          返回
        </button>
      </div>
    </div>
  );
}
