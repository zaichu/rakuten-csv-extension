/**
 * CSVバイト列の文字コード変換
 *
 * 既存の取り込み(shoken-webapp)と同じ規則で、UTF-8として解釈できない場合は
 * Shift_JIS として解釈する
 */
export function decodeCsvBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('shift_jis', { fatal: true }).decode(bytes);
  }
}

export function isHtmlResponse(body: Uint8Array | string, contentType?: string): boolean {
  if (typeof contentType === 'string' && contentType.toLowerCase().includes('text/html')) {
    return true;
  }
  if (typeof body === 'string') {
    return body.trimStart().startsWith('<');
  }
  let offset = 0;
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < body.length &&
    (body[offset] === 0x20 || body[offset] === 0x09 || body[offset] === 0x0a || body[offset] === 0x0d)
  ) {
    offset += 1;
  }
  return offset < body.length && body[offset] === 0x3c;
}
