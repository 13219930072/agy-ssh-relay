/**
 * Formats unknown errors (including Node.js AggregateError with an empty .message)
 * into a concise, non-empty human-readable string.
 */
export function formatError(err: unknown, depth = 0): string {
  if (depth > 3) return '';
  if (err === null || err === undefined) return '未知错误';
  if (typeof err === 'string') return err.trim() || '未知错误';

  if (typeof err === 'object') {
    const anyErr = err as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      errors?: unknown;
      cause?: unknown;
    };

    const msg = typeof anyErr.message === 'string' ? anyErr.message.trim() : '';
    const code = typeof anyErr.code === 'string' ? anyErr.code.trim() : '';
    const name = typeof anyErr.name === 'string' ? anyErr.name.trim() : '';

    let subText = '';
    if (Array.isArray(anyErr.errors) && anyErr.errors.length > 0) {
      const seen = new Set<string>();
      const parts: string[] = [];
      for (const item of anyErr.errors) {
        const formatted = formatError(item, depth + 1);
        if (formatted && !seen.has(formatted)) {
          seen.add(formatted);
          parts.push(formatted);
          if (parts.length >= 4) break;
        }
      }
      subText = parts.join('; ');
    }

    let result = msg;
    if (subText) {
      result = result ? `${result}: ${subText}` : subText;
    }
    if (!result) {
      const label = [name, code].filter(Boolean).join(': ');
      result = label || (err instanceof Error ? String(err) : '未知错误');
    } else if (code && !result.includes(code)) {
      result = `${code}: ${result}`;
    }

    if (anyErr.cause !== undefined && anyErr.cause !== null && depth < 3) {
      const causeText = formatError(anyErr.cause, depth + 1);
      if (causeText && !result.includes(causeText)) {
        result = `${result} (${causeText})`;
      }
    }

    return result.trim() || '未知错误';
  }

  return String(err).trim() || '未知错误';
}
