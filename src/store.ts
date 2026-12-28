/**
 * Credential persistence backends.
 *
 * The file store is crash-safe: it writes to a temp file, `fsync`s it, then
 * atomically renames into place, so a power loss mid-write can never leave a
 * half-written credential. The memory store is for tests and ephemeral runs.
 * The file is readable and writable by its owner only, where the filesystem has
 * modes.
 */

import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises"
import { dirname } from "node:path"

import { CredentialError } from "./errors.js"
import type { CredentialStore, DeviceCredential } from "./types.js"

/** True when an unknown error is a filesystem "not found". */
const isNotFound = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

/** The mode of the credential file: its owner reads and writes it, and nobody else. */
const FILE_MODE = 0o600
/** The mode of a folder the store creates. */
const DIRECTORY_MODE = 0o700
/** The mode bits that give the file's group or other accounts any access. */
const SHARED_BITS = 0o077

/** Limit an existing credential file to its owner, leaving one that already is untouched. */
const restrict = async (path: string): Promise<void> => {
  try {
    const { mode } = await stat(path)
    if ((mode & SHARED_BITS) !== 0) {
      await chmod(path, FILE_MODE)
    }
  } catch {
    // Not the owner, or a read-only or modeless filesystem. The credential still works.
  }
}

/**
 * A crash-safe, file-backed credential store.
 *
 * @param path - Absolute or relative path to the credential file. Parent
 *   directories are created on first write, open to their owner only; the mode
 *   of a directory that already exists is left alone.
 */
export const createFileCredentialStore = (path: string): CredentialStore => ({
  load: async (): Promise<DeviceCredential | null> => {
    try {
      const raw = await readFile(path, "utf8")
      await restrict(path)
      return JSON.parse(raw) as DeviceCredential
    } catch (error) {
      if (isNotFound(error)) {
        return null
      }
      throw new CredentialError(`could not read the credential at ${path}`, { cause: error })
    }
  },

  save: async (credential: DeviceCredential): Promise<void> => {
    const tmp = `${path}.${crypto.randomUUID()}.tmp`
    await mkdir(dirname(path), { recursive: true, mode: DIRECTORY_MODE })
    const handle = await open(tmp, "wx", FILE_MODE)
    try {
      await handle.writeFile(`${JSON.stringify(credential, null, 2)}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tmp, path)
  },

  clear: async (): Promise<void> => {
    await rm(path, { force: true })
  }
})

/** An in-memory credential store, primarily for tests and ephemeral runs. */
export const createMemoryCredentialStore = (): CredentialStore => {
  let current: DeviceCredential | null = null
  return {
    load: async (): Promise<DeviceCredential | null> => Promise.resolve(current),
    save: async (credential: DeviceCredential): Promise<void> => {
      current = credential
      return Promise.resolve()
    },
    clear: async (): Promise<void> => {
      current = null
      return Promise.resolve()
    }
  }
}
