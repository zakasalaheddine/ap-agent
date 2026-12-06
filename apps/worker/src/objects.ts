export interface ObjectStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
}

export function createMemoryObjectStore(): ObjectStore {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();
  return {
    async put(key, bytes, contentType) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      objects.set(key, { bytes: copy, contentType });
    },
    async get(key) {
      const found = objects.get(key);
      if (!found) return null;
      const copy = new Uint8Array(found.bytes.byteLength);
      copy.set(found.bytes);
      return { bytes: copy, contentType: found.contentType };
    },
  };
}

export function createR2ObjectStore(bucket: R2Bucket): ObjectStore {
  return {
    async put(key, bytes, contentType) {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      await bucket.put(key, copy, { httpMetadata: { contentType } });
    },
    async get(key) {
      const object = await bucket.get(key);
      if (!object) return null;
      return {
        bytes: new Uint8Array(await object.arrayBuffer()),
        contentType: object.httpMetadata?.contentType ?? "application/octet-stream",
      };
    },
  };
}
