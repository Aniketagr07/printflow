/**
 * Private Cloudflare R2 document storage adapter.
 *
 * Security invariants:
 * - Objects are NEVER exposed via public bucket URLs.
 * - Object keys are generated server-side (never from client filenames).
 * - Raw document bytes are never logged.
 */

export interface StoredObjectMeta {
  key: string;
  size: number;
  contentType?: string;
}

export class PrivateR2Storage {
  constructor(private readonly bucket: R2Bucket) {}

  async putObject(
    key: string,
    bytes: Uint8Array,
    options: { contentType: string; sha256Hex: string; shopId: string; documentId: string },
  ): Promise<StoredObjectMeta> {
    await this.bucket.put(key, bytes, {
      httpMetadata: {
        contentType: options.contentType,
      },
      customMetadata: {
        shopId: options.shopId,
        documentId: options.documentId,
        sha256: options.sha256Hex,
      },
    });
    return {
      key,
      size: bytes.byteLength,
      contentType: options.contentType,
    };
  }

  async headObject(key: string): Promise<StoredObjectMeta | null> {
    const obj = await this.bucket.head(key);
    if (!obj) return null;
    return {
      key: obj.key,
      size: obj.size,
      contentType: obj.httpMetadata?.contentType,
    };
  }

  async getObjectBytes(key: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    const buffer = await obj.arrayBuffer();
    return new Uint8Array(buffer);
  }

  async deleteObject(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}
