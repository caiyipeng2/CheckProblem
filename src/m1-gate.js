// M1 intake policy for pass-through documents. An art/UI-only specification is
// not a requirement-analysis target unless the sender explicitly asks for one.

import { extractPlainText, hasTrigger } from './trigger.js';

const ART_TITLE = /(美术|原画|特效|动画|界面|\bUI\b)/i;
const ANALYSIS_REQUEST = /(分析|提取|拆解|整理|看一?[下看]|检查)/;

export function isArtOnlyTitle(title) {
  return ART_TITLE.test(String(title ?? ''));
}

export function isExplicitAnalysis(message, keyword) {
  return hasTrigger(message, keyword) && ANALYSIS_REQUEST.test(extractPlainText(message));
}
