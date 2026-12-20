export function isPlaceholderImageUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.toLowerCase();
    return (
      hostname === "example.com" ||
      hostname === "www.example.com" ||
      hostname === "example.net" ||
      hostname === "www.example.net" ||
      hostname === "example.org" ||
      hostname === "www.example.org" ||
      hostname.endsWith(".example")
    );
  } catch {
    return true;
  }
}

export function isAllowedLocalImageArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  return (
    normalized.includes("/.codex/generated_images/") ||
    normalized.includes("/.codex/artifacts/")
  );
}

export function isSupportedImageBytes(bytes: Buffer): boolean {
  return (
    bufferStartsWith(bytes, [0x89, 0x50, 0x4e, 0x47]) ||
    bufferStartsWith(bytes, [0xff, 0xd8, 0xff]) ||
    bufferStartsWith(bytes, [0x47, 0x49, 0x46, 0x38]) ||
    (bufferStartsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP") ||
    bytes.subarray(0, 512).toString("utf8").trimStart().toLowerCase().startsWith("<svg")
  );
}

function bufferStartsWith(bytes: Buffer, prefix: number[]): boolean {
  return prefix.every((byte, index) => bytes[index] === byte);
}

export function normalizeBase64ImageData(value: string): string | null {
  const normalized = value.replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]{100,}={0,2}$/.test(normalized)) {
    return null;
  }
  return normalized;
}
