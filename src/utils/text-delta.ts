export function computeMonotonicDelta(previousText: string, nextText: string): string {
  if (!nextText) {
    return "";
  }
  if (!previousText) {
    return nextText;
  }
  if (!nextText.startsWith(previousText)) {
    return "";
  }
  return nextText.slice(previousText.length);
}
