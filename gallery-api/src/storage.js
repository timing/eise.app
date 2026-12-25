export function createStorage(env) {
  if (!env.BUNNY_STORAGE_ZONE || !env.BUNNY_STORAGE_ACCESS_KEY) {
    throw new Error('BUNNY_STORAGE_ZONE and BUNNY_STORAGE_ACCESS_KEY must be set');
  }
  return new BunnyStorage(env);
}

class BunnyStorage {
  constructor(env) {
    this.zone = env.BUNNY_STORAGE_ZONE;
    this.accessKey = env.BUNNY_STORAGE_ACCESS_KEY;
    this.host = env.BUNNY_STORAGE_HOSTNAME || 'storage.bunnycdn.com';
    this.publicUrl = (env.BUNNY_STORAGE_PUBLIC_URL || `https://${this.zone}.b-cdn.net`).replace(/\/$/, '');
  }
  async put(path, body, contentType) {
    const url = `https://${this.host}/${this.zone}/${path}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: { AccessKey: this.accessKey, 'Content-Type': contentType },
      body,
    });
    if (!res.ok) throw new Error(`Bunny Storage PUT failed: ${res.status} ${await res.text()}`);
    return `${this.publicUrl}/${path}`;
  }
  // Read an object back. Used by the admin feedback-image route, which proxies
  // the bytes rather than handing out a public URL: these images were shared on
  // the promise that they would not be published, and the pull zone in front of
  // this storage serves anything in it to anyone holding the URL.
  async get(path) {
    const url = `https://${this.host}/${this.zone}/${path}`;
    const res = await fetch(url, { headers: { AccessKey: this.accessKey } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Bunny Storage GET failed: ${res.status}`);
    return res;
  }
  async delete(path) {
    const url = `https://${this.host}/${this.zone}/${path}`;
    const res = await fetch(url, { method: 'DELETE', headers: { AccessKey: this.accessKey } });
    if (!res.ok && res.status !== 404) throw new Error(`Bunny Storage DELETE failed: ${res.status}`);
  }
  publicUrlFor(path) {
    return `${this.publicUrl}/${path}`;
  }
}
