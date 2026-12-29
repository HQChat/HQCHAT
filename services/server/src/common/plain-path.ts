/**
 * A path of this server and nothing else: one or more segments of letters,
 * digits, `-` and `_`, 64 characters at most. No host, no query, no way up.
 * The core takes a path the server names only when it is one of these
 * (`plain_path` in core/hqchat-engine/src/net.rs).
 */
export function isPlainPath(path: unknown): path is string {
  return typeof path === "string" && path.length <= 64 && /^(?:\/[A-Za-z0-9_-]+)+$/.test(path);
}
