// SPDX-License-Identifier: BSD-3-Clause
import { md5 } from 'js-md5';
import type { SourceFile } from '../types/debugger';
import type { DiskFile } from './workspaceFiles';

function detectSourceLanguage(fileName: string): SourceFile['language'] {
  const lower = fileName.toLowerCase();
  if (
    lower.endsWith('.c') ||
    lower.endsWith('.cc') ||
    lower.endsWith('.cpp') ||
    lower.endsWith('.cxx')
  ) {
    return 'c';
  }
  if (
    lower.endsWith('.h') ||
    lower.endsWith('.hh') ||
    lower.endsWith('.hpp') ||
    lower.endsWith('.hxx')
  ) {
    return 'h';
  }
  if (lower.endsWith('.s') || lower.endsWith('.asm')) {
    return 'asm';
  }
  if (lower.endsWith('.ld') || lower.endsWith('.lds') || lower.endsWith('.icf')) {
    return 'ld';
  }
  return 'text';
}

export async function sourceText(
  file: File & { disk?: DiskFile; virtualPath?: string },
): Promise<SourceFile> {
  const { name, disk, virtualPath } = file;
  const bytes = await file.arrayBuffer();
  const text = new TextDecoder().decode(bytes);
  if (text.includes('\0')) throw Error('Binary source');
  return {
    digest: md5(bytes), byteLength: file.size, modified: file.lastModified,
    name, disk, path: disk?.path || virtualPath || file.webkitRelativePath || name,
    language: detectSourceLanguage(name), isLocalMounted: true,
    lines: text.replace(/\r\n/g, '\n').split('\n').map((text, i) => ({
      file: name, line: i + 1, text, addresses: [],
    })),
  };
}
