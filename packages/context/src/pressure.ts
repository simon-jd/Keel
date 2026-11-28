/** Prompt tokens divided by the model window minus the reserved output budget. */
export function contextPressure(tokens: number, window: number, reserve: number): number {
  if (!Number.isFinite(tokens) || tokens < 0 || !Number.isFinite(window) || !Number.isFinite(reserve) || !(window > reserve)) {
    throw new Error('INVALID_PRESSURE');
  }
  return tokens / (window - reserve);
}
