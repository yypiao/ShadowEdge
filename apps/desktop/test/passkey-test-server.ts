import { createHash, createPublicKey, randomBytes, verify as verifySignature, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

interface StoredCredential {
  id: string;
  publicKey: KeyObject;
  signCount: number;
}

type CborValue = number | string | Buffer | boolean | null | CborValue[] | Map<CborValue, CborValue>;

export interface PasskeyTestServer {
  server: Server;
  origin: string;
  requestBodies: string[];
}

/** 本地 RP 只接触公钥、challenge 和签名；虚拟验证器私钥不会经过 HTTP。 */
export async function startPasskeyTestServer(): Promise<PasskeyTestServer> {
  let expectedChallenge: Buffer | undefined;
  let credential: StoredCredential | undefined;
  const requestBodies: string[] = [];
  let expectedOrigin = '';
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(PASSKEY_PAGE);
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const body = await readBody(request);
    requestBodies.push(body);
    const input = body ? parseRecord(JSON.parse(body)) : {};
    if (url.pathname === '/register/challenge') {
      expectedChallenge = randomBytes(32);
      return json(response, {
        challenge: expectedChallenge.toString('base64url'),
        user: { id: randomBytes(24).toString('base64url'), name: 'alice@example.com', displayName: 'Alice' },
      });
    }
    if (url.pathname === '/login/challenge') {
      if (!credential) throw new Error('尚未注册凭据');
      expectedChallenge = randomBytes(32);
      const allowCredentialIds = url.searchParams.get('discoverable') === '1' ? [] : [credential.id];
      return json(response, { challenge: expectedChallenge.toString('base64url'), allowCredentialIds });
    }
    const challenge = expectedChallenge;
    if (!challenge) throw new Error('缺少 challenge');
    expectedChallenge = undefined;
    if (url.pathname === '/register/verify') {
      const clientData = verifyClientData(input, 'webauthn.create', challenge, expectedOrigin);
      const attestation = decodeCbor(requiredBase64(input, 'attestationObject'));
      const authData = requiredBuffer(requiredMap(attestation).get('authData'), 'authData');
      const parsed = parseAuthData(authData, true);
      verifyRpAndUserFlags(parsed.rpIdHash, parsed.flags);
      if (!parsed.credentialId || !parsed.publicKey) throw new Error('注册响应缺少凭据公钥');
      const id = requiredString(input, 'id');
      if (id !== parsed.credentialId.toString('base64url')) throw new Error('凭据 ID 不一致');
      credential = { id, publicKey: parsed.publicKey, signCount: parsed.signCount };
      return json(response, { ok: true, clientData, signCount: parsed.signCount });
    }
    if (url.pathname === '/login/verify') {
      if (!credential || requiredString(input, 'id') !== credential.id) throw new Error('登录凭据不匹配');
      verifyClientData(input, 'webauthn.get', challenge, expectedOrigin);
      const authData = requiredBase64(input, 'authenticatorData');
      const parsed = parseAuthData(authData, false);
      verifyRpAndUserFlags(parsed.rpIdHash, parsed.flags);
      const clientDataJson = requiredBase64(input, 'clientDataJSON');
      const valid = verifySignature(
        'sha256',
        Buffer.concat([authData, createHash('sha256').update(clientDataJson).digest()]),
        credential.publicKey,
        requiredBase64(input, 'signature'),
      );
      if (!valid) throw new Error('Passkey 签名验证失败');
      if (parsed.signCount <= credential.signCount) throw new Error('签名计数器未递增，可能存在凭据克隆');
      credential.signCount = parsed.signCount;
      return json(response, { ok: true, signCount: parsed.signCount });
    }
    response.writeHead(404).end();
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  expectedOrigin = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { server, origin: expectedOrigin, requestBodies };
}

function verifyClientData(input: Record<string, unknown>, type: string, challenge: Buffer, expectedOrigin: string): Record<string, unknown> {
  const data = parseRecord(JSON.parse(requiredBase64(input, 'clientDataJSON').toString('utf8')));
  if (data.type !== type || data.challenge !== challenge.toString('base64url') || data.origin !== expectedOrigin) {
    throw new Error('clientData 类型、challenge 或 Origin 不匹配');
  }
  if (new URL(requiredString(data, 'origin')).hostname !== 'localhost') throw new Error('RP Origin 不匹配');
  return data;
}

function verifyRpAndUserFlags(rpIdHash: Buffer, flags: number): void {
  if (!rpIdHash.equals(createHash('sha256').update('localhost').digest())) throw new Error('RP ID 哈希不匹配');
  if ((flags & 0x01) === 0) throw new Error('缺少 User Presence');
  if ((flags & 0x04) === 0) throw new Error('缺少 User Verification');
}

function parseAuthData(data: Buffer, attested: boolean): {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId?: Buffer;
  publicKey?: KeyObject;
} {
  if (data.length < 37) throw new Error('authenticatorData 太短');
  const result = { rpIdHash: data.subarray(0, 32), flags: data[32]!, signCount: data.readUInt32BE(33) };
  if (!attested) return result;
  if ((result.flags & 0x40) === 0 || data.length < 55) throw new Error('缺少 attested credential data');
  const credentialLength = data.readUInt16BE(53);
  const credentialId = data.subarray(55, 55 + credentialLength);
  const cose = requiredMap(decodeCbor(data.subarray(55 + credentialLength)));
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error('仅接受 ES256 P-256 凭据');
  const x = requiredBuffer(cose.get(-2), 'COSE x');
  const y = requiredBuffer(cose.get(-3), 'COSE y');
  return {
    ...result,
    credentialId,
    publicKey: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') }, format: 'jwk' }),
  };
}

function decodeCbor(data: Buffer): CborValue {
  const [value, offset] = decodeAt(data, 0);
  if (offset > data.length) throw new Error('CBOR 越界');
  return value;
}

function decodeAt(data: Buffer, offset: number): [CborValue, number] {
  const initial = data[offset];
  if (initial === undefined) throw new Error('CBOR 数据不完整');
  const major = initial >> 5;
  const additional = initial & 0x1f;
  const [length, start] = readCborLength(data, offset, additional);
  if (major === 0) return [length, start];
  if (major === 1) return [-1 - length, start];
  if (major === 2) return [data.subarray(start, start + length), start + length];
  if (major === 3) return [data.subarray(start, start + length).toString('utf8'), start + length];
  if (major === 4) {
    const values: CborValue[] = [];
    let cursor = start;
    for (let index = 0; index < length; index += 1) {
      const [value, next] = decodeAt(data, cursor);
      values.push(value);
      cursor = next;
    }
    return [values, cursor];
  }
  if (major === 5) {
    const values = new Map<CborValue, CborValue>();
    let cursor = start;
    for (let index = 0; index < length; index += 1) {
      const [key, afterKey] = decodeAt(data, cursor);
      const [value, afterValue] = decodeAt(data, afterKey);
      values.set(key, value);
      cursor = afterValue;
    }
    return [values, cursor];
  }
  if (major === 7 && additional === 20) return [false, start];
  if (major === 7 && additional === 21) return [true, start];
  if (major === 7 && additional === 22) return [null, start];
  throw new Error(`测试解析器不支持的 CBOR 类型：${major}/${additional}`);
}

function readCborLength(data: Buffer, offset: number, additional: number): [number, number] {
  if (additional < 24) return [additional, offset + 1];
  if (additional === 24) return [data.readUInt8(offset + 1), offset + 2];
  if (additional === 25) return [data.readUInt16BE(offset + 1), offset + 3];
  if (additional === 26) return [data.readUInt32BE(offset + 1), offset + 5];
  if (additional === 27) {
    const value = data.readBigUInt64BE(offset + 1);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR 长度超出安全整数');
    return [Number(value), offset + 9];
  }
  throw new Error('不支持不定长 CBOR');
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function json(response: ServerResponse, value: Record<string, unknown>): void {
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function parseRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('需要 JSON 对象');
  return value as Record<string, unknown>;
}

function requiredString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || !value) throw new Error(`缺少 ${key}`);
  return value;
}

function requiredBase64(input: Record<string, unknown>, key: string): Buffer {
  return Buffer.from(requiredString(input, key), 'base64url');
}

function requiredMap(value: CborValue): Map<CborValue, CborValue> {
  if (!(value instanceof Map)) throw new Error('需要 CBOR map');
  return value;
}

function requiredBuffer(value: CborValue | undefined, name: string): Buffer {
  if (!Buffer.isBuffer(value)) throw new Error(`缺少 ${name}`);
  return value;
}

const PASSKEY_PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Passkey WebAuthn PoC</title>
<style>body{max-width:720px;margin:48px auto;padding:0 24px;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#263247;background:#f5f7fb}main{padding:32px;border:1px solid #dde3ed;border-radius:18px;background:#fff;box-shadow:0 16px 45px #26324712}h1{margin-top:0;font-size:26px}.badge{display:inline-block;padding:4px 9px;border-radius:20px;color:#426b5b;background:#e9f5ef;font-size:12px}button{margin:12px 10px 12px 0;padding:11px 17px;border:0;border-radius:8px;color:#fff;background:#5865d8;font-weight:600;cursor:pointer}button.secondary{color:#46536a;background:#edf0f6}pre{min-height:90px;padding:16px;border-radius:10px;background:#f6f8fb;white-space:pre-wrap;color:#526078}small{color:#7d8798}</style></head>
<body><main><span class="badge">Chromium CTAP2 · 非网页 JS 模拟</span><h1>Passkey 真实 WebAuthn 验证</h1><p>本地 RP 验证 Challenge、Origin、RP ID、UP／UV、ES256 签名与递增计数器。私钥仅保留在验证器和本机加密信封中。</p>
<button id="register">创建 Passkey</button><button id="login" class="secondary">使用 Passkey 登录</button><button id="discoverable" class="secondary">免用户名发现式登录</button><pre id="status">等待操作</pre><small>此页面只用于隔离技术预研，不连接任何真实业务平台。</small></main>
<script>
const status=document.querySelector('#status');
const encode=(value)=>{const bytes=new Uint8Array(value);let text='';for(const byte of bytes)text+=String.fromCharCode(byte);return btoa(text).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');};
const decode=(value)=>Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),char=>char.charCodeAt(0));
const post=async(path,body={})=>{const response=await fetch(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw new Error(result.error);return result;};
document.querySelector('#register').onclick=async()=>{try{status.textContent='正在调用原生 WebAuthn 创建凭据…';const challenge=await post('/register/challenge');const credential=await navigator.credentials.create({publicKey:{challenge:decode(challenge.challenge),rp:{id:'localhost',name:'ShadowEdge PoC'},user:{id:decode(challenge.user.id),name:challenge.user.name,displayName:challenge.user.displayName},pubKeyCredParams:[{type:'public-key',alg:-7}],authenticatorSelection:{residentKey:'required',userVerification:'required'},attestation:'none',timeout:15000}});if(!(credential instanceof PublicKeyCredential))throw new Error('未创建凭据');const response=credential.response;const result=await post('/register/verify',{id:credential.id,clientDataJSON:encode(response.clientDataJSON),attestationObject:encode(response.attestationObject)});status.textContent='Passkey 创建成功\\n服务器公钥登记：通过\\nUser Presence / User Verification：通过\\n签名计数器：'+result.signCount;document.body.dataset.registration='success';}catch(error){status.textContent='创建失败：'+error.message;}};
const login=async(discoverable)=>{try{status.textContent='正在调用原生 WebAuthn 签名…';const challenge=await post('/login/challenge'+(discoverable?'?discoverable=1':''));const credential=await navigator.credentials.get({publicKey:{challenge:decode(challenge.challenge),rpId:'localhost',allowCredentials:challenge.allowCredentialIds.map(id=>({type:'public-key',id:decode(id),transports:['internal']})),userVerification:'required',timeout:15000}});if(!(credential instanceof PublicKeyCredential))throw new Error('未获取凭据');const response=credential.response;const result=await post('/login/verify',{id:credential.id,clientDataJSON:encode(response.clientDataJSON),authenticatorData:encode(response.authenticatorData),signature:encode(response.signature),userHandle:response.userHandle?encode(response.userHandle):null});status.textContent=(discoverable?'Passkey 发现式登录成功':'Passkey 登录成功')+'\\nES256 签名验证：通过\\nUser Presence / User Verification：通过\\n递增签名计数器：'+result.signCount;document.body.dataset.login=discoverable?'discoverable-success':'success';}catch(error){status.textContent='登录失败：'+error.message;}};
document.querySelector('#login').onclick=()=>login(false);document.querySelector('#discoverable').onclick=()=>login(true);
</script></body></html>`;
