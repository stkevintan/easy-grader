/**
 * 按文件头魔数识别常见光栅图片 MIME 类型。
 * 许多对象存储 / CDN 返回图片时会带 application/octet-stream 或缺失 Content-Type，
 * 仅靠响应头会把有效答卷图片误判为非图片。
 */
export function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length < 2) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return 'image/bmp';
  }
  return null;
}

/** 结合响应头 Content-Type 与实际字节魔数，确定图片 MIME（非图片返回 null） */
export function resolveImageMime(contentType: string | null | undefined, bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  const sniffed = detectImageMime(bytes);
  if (sniffed) return sniffed;
  const header = (contentType || '').split(';')[0].trim().toLowerCase();
  if (header.startsWith('image/')) return header;
  return null;
}
