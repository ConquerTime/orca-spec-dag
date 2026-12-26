// Minimal ambient declarations for Node built-ins used by the worker and tests,
// keeping the plugin self-contained without node_modules or @types/node.

declare var process: {
  platform: string
  env: Record<string, string | undefined>
  execPath: string
  cwd(): string
  getBuiltinModule?(id: string): unknown
}

declare var Buffer: {
  alloc(size: number): Uint8Array
  byteLength(string: string, encoding?: string): number
  from(input: string, encoding?: string): Uint8Array & { toString(encoding?: string, start?: number, end?: number): string }
  from(input: Uint8Array): Uint8Array & { toString(encoding?: string, start?: number, end?: number): string }
  concat(list: Uint8Array[], totalLength?: number): Uint8Array & { toString(encoding?: string, start?: number, end?: number): string }
}

declare module 'node:fs' {
  export interface FSWatcher {
    close(): void
  }
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readdirSync(path: string): string[]
  export function readdirSync(
    path: string,
    options: { withFileTypes: true }
  ): Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>
  export function statSync(path: string): { size: number; mtimeMs: number; isDirectory(): boolean; isFile(): boolean }
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function cpSync(src: string, dest: string, options?: { recursive?: boolean }): void
  export function mkdtempSync(prefix: string): string
  export function writeFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function appendFileSync(path: string, data: string, encoding?: 'utf8'): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function openSync(path: string, flags: string): number
  export function readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number
  export function closeSync(fd: number): void
  export function watch(
    filename: string,
    options: { persistent?: boolean; recursive?: boolean },
    listener?: (eventType: string, filename: string | null) => void
  ): FSWatcher
  export function watch(
    filename: string,
    listener?: (eventType: string, filename: string | null) => void
  ): FSWatcher
  export const realpathSync: {
    (path: string): string
    native(path: string): string
  }
}

declare module 'node:crypto' {
  export function createHash(algorithm: string): {
    update(data: string): { digest(encoding: 'hex'): string }
    digest(encoding: 'hex'): string
  }
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { timeout?: number; maxBuffer?: number; env?: Record<string, string | undefined> },
    callback: (error: (Error & { code?: string | number; stderr?: string }) | null, stdout: string, stderr: string) => void
  ): void
}

declare module 'node:path' {
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function basename(path: string): string
  export function dirname(path: string): string
  export const sep: string
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:url' {
  export function fileURLToPath(url: string | URL): string
}

declare module 'node:assert' {
  const assert: {
    ok(value: unknown, message?: string): asserts value
    equal<T>(actual: unknown, expected: T, message?: string): void
    notEqual<T>(actual: unknown, expected: T, message?: string): void
    deepEqual<T>(actual: unknown, expected: T, message?: string): void
    match(actual: string, regexp: RegExp, message?: string): void
    throws(fn: () => unknown, message?: string): void
    rejects(
      fn: Promise<unknown> | (() => Promise<unknown>),
      expected?: RegExp | Error | ((error: unknown) => boolean),
      message?: string
    ): Promise<void>
  }
  export { assert as strict }
  export default assert
}
