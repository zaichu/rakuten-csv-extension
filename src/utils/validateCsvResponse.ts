import { CSV_DOWNLOAD_CONFIGS, type CsvDownloadType } from '../config/csvDownloadConfigs';
import type { DownloadResponse } from '../types';
import { isHtmlResponse } from './csvDecoder';

function matchesCsvKind(content: string, kind: CsvDownloadType): boolean {
  const body = content.trimStart();
  if (body.startsWith('{') || body.startsWith('[')) return false;

  // 証券Webと同じく、集計や表題が先にある形式では先頭10行から見出しを探す。
  for (const line of body.split(/\r?\n/, 10)) {
    const fields = line.match(/"(?:[^"]|"")*"|[^",]+/g) ?? [];
    const columns = fields.map(field => field.replace(/^"(.*)"$/, '$1').trim());
    const matches = Object.values(CSV_DOWNLOAD_CONFIGS).filter(config =>
      config.headers.some(header => header.every(column => columns.includes(column)))
    );
    if (matches.length > 0) {
      return matches.length === 1 && matches[0] === CSV_DOWNLOAD_CONFIGS[kind];
    }
  }
  return false;
}

export function validateCsvResponse(response: DownloadResponse, kind: CsvDownloadType):
  | { success: true; content: string }
  | { success: false; code: 'login-required' | 'intercept-missing' | 'csv-kind-mismatch'; error?: string } {
  if (response.status === 401) {
    return { success: false, code: 'login-required' };
  }
  if (!response.success || response.status === 206 || !response.content) {
    return { success: false, code: 'intercept-missing', error: response.error };
  }
  if (isHtmlResponse(response.content, response.contentType)) {
    return { success: false, code: 'intercept-missing' };
  }
  if (!matchesCsvKind(response.content, kind)) {
    return { success: false, code: 'csv-kind-mismatch' };
  }
  return { success: true, content: response.content };
}
