export interface BreakReasonDefinition {
  code: number;
  name: string;
}

export const BREAK_REASON_CODES: readonly BreakReasonDefinition[] = [
  { code: 1, name: 'Follow up' },
  { code: 2, name: 'Washroom' },
  { code: 3, name: 'Lunch Break' },
  { code: 4, name: 'TL Briefing' },
  { code: 5, name: 'KT Training' },
  { code: 6, name: 'Tea Break' },
] as const;

export const BREAK_REASON_MAP: Record<number, string> = Object.fromEntries(
  BREAK_REASON_CODES.map((b) => [b.code, b.name])
);

export function resolveBreakReason(
  rawCode?: unknown,
  rawLabel?: unknown
): { reasonCode: number; breakReason: string } {
  let code = 0;
  if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
    const parsed = Number(rawCode);
    if (Number.isInteger(parsed) && parsed > 0) {
      code = parsed;
    }
  }

  const labelStr = typeof rawLabel === 'string' ? rawLabel.trim() : '';

  if (code <= 0 && labelStr) {
    const normalized = labelStr
      .toLowerCase()
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const compact = normalized.replace(/\s+/g, '');
    const numericMatch = Number(compact);
    if (Number.isInteger(numericMatch) && numericMatch > 0) {
      code = numericMatch;
    } else {
      const exactMatch = BREAK_REASON_CODES.find((b) => {
        const target = b.name.toLowerCase();
        return target === normalized || target.replace(/\s+/g, '') === compact;
      });
      if (exactMatch) {
        code = exactMatch.code;
      } else if (
        normalized !== 'break' &&
        normalized !== 'manual break' &&
        normalized !== 'not ready'
      ) {
        const partialMatch = BREAK_REASON_CODES.find((b) => {
          const target = b.name.toLowerCase();
          return target.includes(normalized) || normalized.includes(target);
        });
        if (partialMatch) {
          code = partialMatch.code;
        }
      }
    }
  }

  const resolvedName =
    (code > 0 && BREAK_REASON_MAP[code]) ||
    labelStr ||
    (code > 0 ? `Break (${code})` : '');

  return { reasonCode: code, breakReason: resolvedName };
}
