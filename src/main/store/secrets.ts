import { safeStorage } from 'electron'

/**
 * Encrypts secrets with Electron safeStorage (Windows DPAPI).
 * Plaintext never touches disk; ciphertext is stored in SQLite.
 */
export async function encryptSecret(plain: string): Promise<Buffer> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('系统加密不可用，无法保存密码')
  }
  return safeStorage.encryptStringAsync(plain)
}

export async function decryptSecret(ciphertext: Buffer): Promise<string> {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) {
    throw new Error('系统加密不可用，无法读取密码')
  }
  const { result } = await safeStorage.decryptStringAsync(ciphertext)
  return result
}

export async function encryptionAvailable(): Promise<boolean> {
  return safeStorage.isAsyncEncryptionAvailable()
}
