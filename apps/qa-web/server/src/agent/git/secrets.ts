// Encrypts the few secrets the BFF keeps (Git tokens), so a copy of the
// database does not give them away. The key comes from AGENT_SECRET_KEY, or
// from a file next to the database that only its owner can read.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class SecretBox {
  constructor(private readonly key: Buffer) {}

  static fromEnv(raw: string | undefined, keyFile: string): SecretBox {
    if (raw?.trim()) return new SecretBox(crypto.createHash('sha256').update(raw.trim()).digest());
    try {
      const saved = Buffer.from(fs.readFileSync(keyFile, 'utf-8').trim(), 'base64');
      if (saved.length === 32) return new SecretBox(saved);
    } catch {
      // first run
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyFile, key.toString('base64'), { mode: 0o600 });
    return new SecretBox(key);
  }

  seal(text: string): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const data = Buffer.concat([cipher.update(text, 'utf-8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
  }

  /** Null when it was sealed with another key. */
  open(sealed: string): string | null {
    try {
      const raw = Buffer.from(sealed, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf-8');
    } catch {
      return null;
    }
  }
}
