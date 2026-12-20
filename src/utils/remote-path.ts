export function normalizeRemotePath(value: string): string {
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed.startsWith("/")) {
    throw new Error(`Remote cwd must be an absolute POSIX path: ${value}`);
  }
  const parts: string[] = [];
  for (const part of trimmed.split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

export function isWithinRemoteRoot(cwd: string, root: string): boolean {
  return cwd === root || cwd.startsWith(`${root}/`);
}
