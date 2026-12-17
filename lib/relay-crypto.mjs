import { randomBytes, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';

export const generateBridgeSecret = () => randomBytes(24).toString('base64url');

function checkedSecret(secret) {
  if (typeof secret !== 'string' || !/^[\w-]{32}$/.test(secret.trim())) throw Error('配对口令无效');
  return secret.trim();
}

export function normalizeRelayUrl(value = 'https://ntfy.sh') {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#]/i.test(value) || /[?#\s\\]/.test(value)) throw Error('中继地址无效');
  const url = new URL(value);
  if (url.username || url.password) throw Error('中继地址不能包含账号密码');
  return url.href.replace(/\/+$/, '');
}

export function buildPairingUri({ secret, relayUrl, lanToken, lanAddress }) {
  const params = new URLSearchParams({ v: '2', s: checkedSecret(secret), r: normalizeRelayUrl(relayUrl) });
  if (lanToken) params.set('t', lanToken);
  if (lanAddress) params.set('lan', lanAddress);
  return 'qingsong://pair?' + params;
}

export function parsePairingUri(uri) {
  const url = new URL(uri);
  const p = url.searchParams;
  if (url.protocol !== 'qingsong:' || url.host !== 'pair' || p.get('v') !== '2') throw Error('不支持的配对协议');
  return { secret: checkedSecret(p.get('s')), relayUrl: normalizeRelayUrl(p.get('r') ?? undefined),
    lanToken: p.get('t'), lanAddress: p.get('lan') };
}

export function deriveRelayMaterial(secret) {
  const prk = createHmac('sha256', 'qingsong-rili-e2ee-v2-salt').update(checkedSecret(secret)).digest();
  const expand = info => createHmac('sha256', prk).update('qingsong:' + info + ':v2\x01').digest();
  const topic = direction => expand('topic:' + direction).subarray(0, 16).toString('hex');
  return { prk, aesKey: expand('aes256gcm'), pc2phoneTopic: 'qs2-d-' + topic('pc2phone'),
    phone2pcTopic: 'qs2-u-' + topic('phone2pc') };
}

function aad(direction) {
  if (!['phone2pc', 'pc2phone'].includes(direction)) throw Error('无效方向');
  return Buffer.from('qs2:' + direction);
}

export function encryptEnvelope(obj, { secret, direction, iv = randomBytes(12), msgId = randomBytes(6).toString('hex') }) {
  if (iv.length !== 12 || !/^[a-f0-9]{12}$/.test(msgId)) throw Error('无效帧参数');
  const cipher = createCipheriv('aes-256-gcm', deriveRelayMaterial(secret).aesKey, iv);
  cipher.setAAD(aad(direction));
  const compressed = gzipSync(Buffer.from(JSON.stringify(obj)));
  // RFC 1952 的 OS 字节不参与 CRC32 与解压：固定为 0x0a（FAT/Windows），
  // 否则 Node 在 macOS 上写 0x13、Windows 上写 0x0a，冻结向量会跨平台不一致。
  compressed[9] = 0x0a;
  const blob = Buffer.concat([iv, cipher.update(compressed), cipher.final(), cipher.getAuthTag()]).toString('base64url');
  const chunks = blob.match(/.{1,2400}/g);
  if (chunks.length > 32) throw Error('日程快照超过 32 片，请清理旧归档');
  return chunks.map((part, i) => ['qs2', msgId, i + 1, chunks.length, part].join('.'));
}

export function decryptFrameBlob(blobB64, { secret, direction }) {
  try {
    if (blobB64.length > 76802 || !/^[\w-]+={0,2}$/.test(blobB64)) return null;
    const buf = Buffer.from(blobB64, 'base64url');
    if (buf.length <= 28 || buf.toString('base64url') !== blobB64.replace(/=+$/, '')) return null;
    const decipher = createDecipheriv('aes-256-gcm', deriveRelayMaterial(secret).aesKey, buf.subarray(0, 12));
    decipher.setAAD(aad(direction));
    decipher.setAuthTag(buf.subarray(-16));
    const plain = Buffer.concat([decipher.update(buf.subarray(12, -16)), decipher.final()]);
    return JSON.parse(gunzipSync(plain, { maxOutputLength: 8 * 1024 * 1024 }).toString());
  } catch { return null; }
}

export class ChunkAssembler {
  pending = new Map();
  add(frame, now = Date.now()) {
    for (const [id, group] of this.pending) if (now >= group.expires) this.pending.delete(id);
    const match = /^qs2\.([a-f0-9]{12})\.([1-9]\d?)\.([1-9]\d?)\.([\w-]{1,2400}={0,2})$/.exec(frame);
    if (!match) return null;
    const [, id, part, total, data] = match;
    if (+total > 32 || +part > +total) return null;
    const group = this.pending.get(id) ?? { total, parts: new Map(), expires: now + 300000 };
    if (group.total !== total) return null;
    group.parts.set(+part, data);
    this.pending.set(id, group);
    if (this.pending.size > 64) this.pending.delete(this.pending.keys().next().value);
    if (group.parts.size !== +total) return null;
    this.pending.delete(id);
    return Array.from({ length: +total }, (_, i) => group.parts.get(i + 1)).join('');
  }
}
