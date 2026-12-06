import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import OpenAI from 'openai';

const authOrigin = 'https://auth.openai.com';
const api = 'https://api.openai.com/v1';
const scope = 'chatgpt.tokens.use.direct';
const scopes = 'openid profile email offline_access resource.invoke ' + scope;
const parseScopes = text => String(text || '').trim().split(/\s+/);
const random = () => randomBytes(32).toString('base64url');
const expiration = response => Date.now() + Number(response.expires_in || 3600) * 1000;

export class ChatGPTError extends Error {
  constructor(message, status = 502, code = '') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function json(url, options = {}) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(18000), ...options });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw chatGPTRequestError(response.status, data.error?.code || data.error || '');
  return data;
}

function chatGPTRequestError(status, code) {
  const message = status === 429 ? 'ChatGPT 플랜의 사용 한도를 확인한 뒤 다시 시도해 주세요.'
    : status === 403 ? '이 계정에서 Paperdeck 연결 권한과 ChatGPT 플랜을 확인해 주세요.'
    : status === 401 ? 'ChatGPT 계정을 다시 연결해 주세요.'
    : 'ChatGPT 요청을 완료하지 못했습니다.';
  return new ChatGPTError(message, status || 502, code);
}

function protect(text, operation) {
  const script = [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    '$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$output = [Security.Cryptography.ProtectedData]::${operation}($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($output))',
  ].join('; ');
  return new Promise((resolve, reject) => {
    const executable = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const child = spawn(executable, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(10000) });
    let output = '';
    child.stdout.setEncoding('ascii').on('data', part => { output += part; });
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.once('close', code => {
      if (code || !output) return reject(new Error('Windows에서 ChatGPT 연결 정보를 처리하지 못했습니다.'));
      resolve(output);
    });
    child.stdin.end(text);
  });
}

export function createChatGPTConnection() {
  const available = process.platform === 'win32' && Boolean(process.env.LOCALAPPDATA);
  const credentialsPath = path.join(process.env.LOCALAPPDATA || '.', 'Paperdeck', 'chatgpt-account.dat');
  let state;
  let loading;
  let pending;
  let lastError = '';
  let refresh;
  let catalog;
  let changes = Promise.resolve();

  function change(update) {
    const result = changes.then(update);
    changes = result.catch(() => {});
    return result;
  }

  function load() {
    if (state) return Promise.resolve(state);
    return loading ||= (async () => {
      if (!available) return state = { accounts: [] };
      let data;
      try { data = await readFile(credentialsPath, 'ascii'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (data) return state = JSON.parse(Buffer.from(await protect(data, 'Unprotect'), 'base64').toString('utf8'));
      return state = { host: `urn:uuid:${randomUUID()}`, accounts: [] };
    })().finally(() => { loading = null; });
  }

  async function save(next) {
    await mkdir(path.dirname(credentialsPath), { recursive: true });
    const temporary = credentialsPath + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, await protect(Buffer.from(JSON.stringify(next)).toString('base64'), 'Protect'), { flag: 'wx' });
      await rename(temporary, credentialsPath);
      state = next;
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }

  const getActive = value => value.accounts.find(account => account.client === value.active);
  const connected = account => Boolean(account?.refresh && account.scopes.includes(scope));

  async function status() {
    const value = await load();
    const active = getActive(value);
    return { available, connected: connected(active), pending: Boolean(pending && pending.expires > Date.now()),
      account: active?.email || '', active: active?.client || '',
      accounts: value.accounts.map(account => ({ id: account.client, label: account.email || 'ChatGPT 계정' })), error: lastError };
  }

  async function start(port, selected) {
    if (!available) throw new ChatGPTError('이 환경에서는 ChatGPT 연결을 사용할 수 없습니다.', 503);
    const value = await load();
    const account = value.accounts.find(item => item.client === selected);
    const verifier = random();
    const attempt = {
      state: random(), nonce: random(), verifier, account, expires: Date.now() + 300000,
      callback: `http://127.0.0.1:${port}/auth/callback`,
    };
    await change(async () => { if (!(await load()).accounts.length) await save(await load()); });
    pending = attempt;
    lastError = '';
    const url = new URL('/api/accounts/authorize', authOrigin);
    url.search = new URLSearchParams({
      client_id: account?.client || 'dynamic_agent_client',
      ...(account ? { ...(account.email ? { login_hint: account.email } : {}), ...(account.identity ? { id_token_hint: account.identity } : {}) }
        : { agent_name_hint: 'Paperdeck' }),
      ext_agent_host_id: value.host, response_type: 'code', redirect_uri: attempt.callback,
      scope: scopes, resource: api, state: attempt.state, nonce: attempt.nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    return url.href;
  }

  async function token(params) {
    return json(authOrigin + '/api/accounts/oauth/token', {
      method: 'POST', body: new URLSearchParams({ ...params, resource: api }),
    });
  }

  async function identity(value, audience, nonce) {
    const pieces = String(value || '').split('.');
    if (pieces.length !== 3) throw new Error('Malformed ID token');
    const [header, claims] = pieces.slice(0, 2).map(piece => JSON.parse(Buffer.from(piece, 'base64url').toString('utf8')));
    const acceptedAudience = [].concat(claims.aud || []);
    if (header.alg !== 'RS256' || claims.iss !== authOrigin || !acceptedAudience.includes(audience) ||
        (acceptedAudience.length > 1 && claims.azp !== audience) || claims.nonce !== nonce ||
        !claims.sub || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) throw new Error('Invalid ID token claims');
    const config = await json(authOrigin + '/.well-known/openid-configuration');
    const jwks = new URL(config.jwks_uri);
    if (jwks.origin !== authOrigin) throw new Error('Invalid issuer metadata');
    const keys = await json(jwks);
    const key = keys.keys.find(item => item.kid === header.kid && item.kty === 'RSA' && (!item.alg || item.alg === 'RS256'));
    if (!key || !verify('RSA-SHA256', Buffer.from(pieces.slice(0, 2).join('.')),
      createPublicKey({ key, format: 'jwk' }), Buffer.from(pieces[2], 'base64url'))) throw new Error('Invalid ID token signature');
    return claims;
  }

  async function callback(query) {
    const attempt = pending;
    if (!attempt || query.state !== attempt.state || Date.now() >= attempt.expires || attempt.completed) return false;
    attempt.completed = true;
    try {
      if (query.error) throw new ChatGPTError('브라우저에서 연결이 취소되었습니다.', 400);
      const client = attempt.account?.client || query.client_id;
      if (!query.code || !/^oaiapp_[a-zA-Z0-9_-]+$/.test(client || '') ||
          (query.client_id && query.client_id !== client)) throw new Error('Incomplete authorization');
      const result = await token({ grant_type: 'authorization_code', client_id: client,
        code: query.code, code_verifier: attempt.verifier, redirect_uri: attempt.callback });
      const claims = await identity(result.id_token, client, attempt.nonce);
      if (attempt.account && claims.sub !== attempt.account.subject) throw new Error('Account mismatch');
      if (!result.access_token || !result.refresh_token || !parseScopes(result.scope).includes(scope)) {
        throw new ChatGPTError('ChatGPT 플랜 사용 권한이 승인되지 않았습니다.', 403);
      }
      const record = { client, subject: claims.sub, email: String(claims.email || ''),
        identity: result.id_token, access: result.access_token, refresh: result.refresh_token,
        scopes: parseScopes(result.scope), expires: expiration(result) };
      return await change(async () => {
        if (pending !== attempt) return false;
        const value = await load();
        await save({ ...value, active: client, accounts: [...value.accounts.filter(item => item.client !== client), record] });
        catalog = null;
        return true;
      });
    } catch (error) {
      if (pending === attempt) lastError = error instanceof ChatGPTError && [400, 403].includes(error.status)
        ? error.message : 'ChatGPT 연결을 완료하지 못했습니다. 다시 시도해 주세요.';
      return false;
    } finally {
      if (pending === attempt) pending = null;
    }
  }

  async function access(renew = false) {
    const value = await load();
    const account = getActive(value);
    if (!connected(account)) throw new ChatGPTError('ChatGPT 계정을 먼저 연결해 주세요.', 401);
    if (!renew && account.expires > Date.now() + 60000) return account.access;
    if (refresh?.client === account.client) return refresh.promise;
    const promise = (async () => {
      try {
        const result = await token({ grant_type: 'refresh_token', client_id: account.client, refresh_token: account.refresh });
        const granted = result.scope ? parseScopes(result.scope) : account.scopes;
        if (!result.access_token || !granted.includes(scope)) throw new ChatGPTError('ChatGPT 플랜 사용 권한이 만료되었습니다.', 401);
        const updated = { ...account, access: result.access_token, refresh: result.refresh_token || account.refresh,
          scopes: granted, expires: expiration(result) };
        await change(async () => {
          const latest = await load();
          if (getActive(latest) !== account) throw new ChatGPTError('ChatGPT 계정이 바뀌었습니다.', 401);
          await save({ ...latest, accounts: latest.accounts.map(item => item === account ? updated : item) });
        });
        return updated.access;
      } catch (error) {
        if (error.code === 'invalid_grant') {
          await change(async () => {
            const latest = await load();
            if (getActive(latest) !== account) return;
            const { client, subject, email } = account;
            await save({ ...latest, accounts: latest.accounts.map(item => item === account ? { client, subject, email } : item) });
            catalog = null;
          });
          throw new ChatGPTError('ChatGPT 연결이 만료되었습니다. 다시 연결해 주세요.', 401);
        }
        throw error;
      }
    })();
    refresh = { client: account.client, promise };
    try { return await promise; }
    finally { if (refresh?.promise === promise) refresh = null; }
  }

  async function models() {
    const value = await load();
    if (!connected(getActive(value))) return [];
    if (catalog?.client === value.active && catalog.expires > Date.now()) return catalog.models;
    const request = async renew => json(api + '/models', { headers: { Authorization: `Bearer ${await access(renew)}` } });
    let response;
    try { response = await request(false); }
    catch (error) { if (error.status !== 401) throw error; response = await request(true); }
    const models = (response.models || []).filter(item => item.visibility === 'list' && item.slug && item.display_name)
      .map(item => ({ id: item.slug, name: item.display_name }));
    catalog = { client: value.active, expires: Date.now() + 300000, models };
    return models;
  }

  async function disconnect() {
    pending = null;
    if (refresh) await refresh.promise.catch(() => {});
    const value = await load();
    const active = getActive(value);
    let revoked = true;
    if (active?.refresh) {
      try {
        const config = await json(authOrigin + '/.well-known/openid-configuration', { signal: AbortSignal.timeout(4500) });
        const url = new URL(config.revocation_endpoint);
        if (url.origin !== authOrigin) throw new Error('Invalid issuer metadata');
        await json(url, { method: 'POST', signal: AbortSignal.timeout(4500),
          body: new URLSearchParams({ token: active.refresh, token_type_hint: 'refresh_token', client_id: active.client }) });
      } catch { revoked = false; }
      const { client, subject, email } = active;
      await change(async () => {
        const latest = await load();
        if (getActive(latest) !== active) return;
        await save({ ...latest, active: null, accounts: latest.accounts.map(item => item === active ? { client, subject, email } : item) });
      });
    }
    catalog = null;
    lastError = revoked ? '' : '이 PC에서 연결을 해제했습니다. ChatGPT 설정에서 원격 연결 해제 상태를 확인해 주세요.';
    return status();
  }

  async function responses(request, signal) {
    const send = async renew => new OpenAI({ apiKey: await access(renew), baseURL: api, maxRetries: 0, timeout: 90000, fetch })
      .responses.create({ ...request, store: false, stream: true }, { signal });
    try { return await send(false); }
    catch (error) {
      if (error.status !== 401) throw error instanceof ChatGPTError ? error : chatGPTRequestError(error.status, error.code);
      try { return await send(true); }
      catch (retry) { throw retry instanceof ChatGPTError ? retry : chatGPTRequestError(retry.status, retry.code); }
    }
  }

  return { status, start, callback, models, disconnect, responses, cancel() { pending = null; lastError = ''; } };
}
