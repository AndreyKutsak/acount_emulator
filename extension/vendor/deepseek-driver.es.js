var __defProp = Object.defineProperty;
var __defNormalProp = (obj, key, value) => key in obj ? __defProp(obj, key, { enumerable: true, configurable: true, writable: true, value }) : obj[key] = value;
var __publicField = (obj, key, value) => __defNormalProp(obj, typeof key !== "symbol" ? key + "" : key, value);
const DEFAULT_BASE_URL$1 = "https://chat.deepseek.com";
const CLIENT_HEADERS = {
  "x-client-platform": "web",
  "x-client-version": "2.0.0",
  "x-app-version": "20241129.1",
  "x-client-locale": "zh_CN",
  "x-client-timezone-offset": "28800"
};
async function request(opts) {
  const base = opts.baseUrl ?? DEFAULT_BASE_URL$1;
  const url = base + opts.path;
  const headers = {
    ...CLIENT_HEADERS
  };
  if (opts.token) {
    headers["authorization"] = `Bearer ${opts.token}`;
  }
  if (opts.body !== void 0) {
    headers["content-type"] = "application/json";
  }
  if (opts.extraHeaders) {
    Object.assign(headers, opts.extraHeaders);
  }
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== void 0 ? JSON.stringify(opts.body) : void 0
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`DeepSeekDriver: HTTP ${res.status} ${res.statusText} — ${text}`);
  }
  return res.json();
}
async function requestStream(opts) {
  const base = opts.baseUrl ?? DEFAULT_BASE_URL$1;
  const url = base + opts.path;
  const headers = {
    ...CLIENT_HEADERS
  };
  if (opts.token) {
    headers["authorization"] = `Bearer ${opts.token}`;
  }
  if (opts.body !== void 0) {
    headers["content-type"] = "application/json";
  }
  if (opts.extraHeaders) {
    Object.assign(headers, opts.extraHeaders);
  }
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: opts.body !== void 0 ? JSON.stringify(opts.body) : void 0
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`DeepSeekDriver: HTTP ${res.status} ${res.statusText} — ${text}`);
  }
  if (!res.body) {
    throw new Error("DeepSeekDriver: response body is null");
  }
  return res.body;
}
async function getCurrentUser(baseUrl, token) {
  const res = await request({
    path: "/api/v0/users/current",
    token,
    baseUrl
  });
  const bizData = res.data.biz_data;
  if (!bizData) throw new Error("DeepSeekDriver: failed to get current user");
  return bizData;
}
function getChromeAPI() {
  if (typeof globalThis["chrome"] === "undefined") return null;
  return globalThis["chrome"];
}
function isExtensionContext() {
  const ch = getChromeAPI();
  return ch !== null && ch.runtime !== void 0;
}
function isDeepSeekPage() {
  return typeof location !== "undefined" && location.hostname.endsWith("deepseek.com");
}
async function discoverViaApi(baseUrl) {
  var _a, _b;
  try {
    const res = await request({
      path: "/api/v0/users/current",
      baseUrl
    });
    const token = (_b = (_a = res == null ? void 0 : res.data) == null ? void 0 : _a.biz_data) == null ? void 0 : _b.token;
    if (token) return { token, source: "api" };
    return null;
  } catch {
    return null;
  }
}
function discoverViaCookie() {
  if (typeof document === "undefined") return null;
  try {
    const cookies = parseCookies(document.cookie);
    const token = cookies["userToken"] ?? cookies["user_token"] ?? cookies["Authorization"] ?? cookies["authorization"] ?? cookies["__ds_token"] ?? cookies["ds_token"];
    if (token) return { token: decodeURIComponent(token), source: "cookie" };
    return null;
  } catch {
    return null;
  }
}
async function discoverViaExtensionCookies(url = "https://chat.deepseek.com") {
  const ch = getChromeAPI();
  if (!(ch == null ? void 0 : ch.cookies)) return null;
  const names = ["userToken", "user_token", "__ds_token", "ds_token", "Authorization"];
  for (const name of names) {
    const value = await new Promise((resolve) => {
      ch.cookies.get({ url, name }, (cookie) => resolve((cookie == null ? void 0 : cookie.value) ?? null));
    });
    if (value) return { token: decodeURIComponent(value), source: "extension-cookie" };
  }
  return null;
}
async function discoverViaExtensionStorage() {
  const ch = getChromeAPI();
  if (!(ch == null ? void 0 : ch.storage)) return null;
  const keys = ["deepseekToken", "ds_token", "userToken", "token"];
  for (const area of ["local", "session"]) {
    try {
      const items = await new Promise((resolve) => {
        ch.storage[area].get(keys, resolve);
      });
      for (const key of keys) {
        const v = items[key];
        if (typeof v === "string" && v) return { token: v, source: "extension-storage" };
      }
    } catch {
      continue;
    }
  }
  return null;
}
function discoverViaPageGlobal() {
  var _a, _b;
  if (typeof window === "undefined") return null;
  try {
    const w = window;
    const candidates = [
      w["__DS_TOKEN__"],
      w["__deepseek_token__"],
      w["DS_TOKEN"],
      (_a = w["__DS_USER__"]) == null ? void 0 : _a["token"],
      (_b = w["__USER_INFO__"]) == null ? void 0 : _b["token"]
    ];
    for (const v of candidates) {
      if (typeof v === "string" && v) return { token: v, source: "page-global" };
    }
    return null;
  } catch {
    return null;
  }
}
async function autoDiscover(options = {}) {
  const fromStorage = await discoverViaExtensionStorage();
  if (fromStorage) return fromStorage;
  const fromExtCookie = await discoverViaExtensionCookies(options.baseUrl);
  if (fromExtCookie) return fromExtCookie;
  if (!options.skipApi) {
    const fromApi = await discoverViaApi(options.baseUrl);
    if (fromApi) return fromApi;
  }
  const fromCookie = discoverViaCookie();
  if (fromCookie) return fromCookie;
  const fromGlobal = discoverViaPageGlobal();
  if (fromGlobal) return fromGlobal;
  return null;
}
function cacheTokenToExtensionStorage(token) {
  const ch = getChromeAPI();
  if (!(ch == null ? void 0 : ch.storage)) return;
  ch.storage.local.set({ deepseekToken: token });
}
function extractTokenFromRequestHeaders(headers) {
  var _a;
  if (!headers) return null;
  for (const h of headers) {
    if (h.name.toLowerCase() === "authorization" && ((_a = h.value) == null ? void 0 : _a.startsWith("Bearer "))) {
      return h.value.slice(7).trim();
    }
  }
  return null;
}
function parseCookies(cookieStr) {
  const result = {};
  for (const part of cookieStr.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}
async function createSession(token, baseUrl) {
  const res = await request({
    method: "POST",
    path: "/api/v0/chat_session/create",
    token,
    body: {},
    baseUrl
  });
  return res.data.biz_data.chat_session;
}
async function listSessions(token, cursor, count, baseUrl) {
  const params = new URLSearchParams();
  if ((cursor == null ? void 0 : cursor.pinned) !== void 0) {
    params.set("lte_cursor.pinned", String(cursor.pinned));
  } else {
    params.set("lte_cursor.pinned", "false");
  }
  if ((cursor == null ? void 0 : cursor.updated_at) !== void 0) {
    params.set("lte_cursor.updated_at", String(cursor.updated_at));
  }
  if (count !== void 0) {
    params.set("count", String(count));
  }
  const res = await request({
    path: `/api/v0/chat_session/fetch_page?${params.toString()}`,
    token,
    baseUrl
  });
  return res.data.biz_data;
}
async function renameSession(token, chatSessionId, title, baseUrl) {
  const res = await request({
    method: "POST",
    path: "/api/v0/chat_session/update_title",
    token,
    body: { chat_session_id: chatSessionId, title },
    baseUrl
  });
  return res.data.biz_data;
}
async function deleteSession(token, chatSessionId, baseUrl) {
  await request({
    method: "POST",
    path: "/api/v0/chat_session/delete",
    token,
    body: { chat_session_id: chatSessionId },
    baseUrl
  });
}
async function deleteAllSessions(token, baseUrl) {
  await request({
    method: "POST",
    path: "/api/v0/chat_session/delete_all",
    token,
    body: {},
    baseUrl
  });
}
async function pinSession(token, chatSessionId, pinned, baseUrl) {
  const res = await request({
    method: "POST",
    path: "/api/v0/chat_session/update_pinned",
    token,
    body: { chat_session_id: chatSessionId, pinned },
    baseUrl
  });
  return res.data.biz_data;
}
async function getHistoryMessages(token, chatSessionId, baseUrl) {
  const res = await request({
    path: `/api/v0/chat/history_messages?chat_session_id=${encodeURIComponent(chatSessionId)}`,
    token,
    baseUrl
  });
  return res.data.biz_data;
}
const DEFAULT_WASM_URL = "./sha3_wasm_bg.wasm";
function createWorkerBlob() {
  const workerSrc = `
let wasmExports = null;
let loadedWasmUrl = null;

async function ensureWasm(url) {
  if (wasmExports && loadedWasmUrl === url) return;
  loadedWasmUrl = url;
  try {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(buf, {});
    wasmExports = instance.exports;
  } catch(e) {
    wasmExports = null;
  }
}

function writeStr(str, exp) {
  const bytes = new TextEncoder().encode(str);
  const ptr = exp.__wbindgen_export_0(bytes.length, 1);
  new Uint8Array(exp.memory.buffer).set(bytes, ptr);
  return [ptr, bytes.length];
}

function solveWithWasm(challengeHex, salt, expireAt, difficulty) {
  const exp = wasmExports;
  const prefix = salt + '_' + expireAt + '_';
  const retptr = exp.__wbindgen_add_to_stack_pointer(-16);
  try {
    const [p1, l1] = writeStr(challengeHex, exp);
    const [p2, l2] = writeStr(prefix, exp);
    exp.wasm_solve(retptr, p1, l1, p2, l2, difficulty);
    const view = new DataView(exp.memory.buffer);
    const flag = view.getInt32(retptr + 0, true);
    const answer = view.getFloat64(retptr + 8, true);
    if (flag === 0) throw new Error('PoW: WASM found no solution');
    return answer;
  } finally {
    exp.__wbindgen_add_to_stack_pointer(16);
  }
}

self.addEventListener('message', async (e) => {
  const { challengeHex, salt, expireAt, difficulty, wasmUrl } = e.data;
  try {
    if (wasmUrl) await ensureWasm(wasmUrl);
    const answer = wasmExports
      ? solveWithWasm(challengeHex, salt, expireAt, difficulty)
      : (() => { throw new Error('WASM not loaded'); })();
    self.postMessage({ answer });
  } catch(err) {
    self.postMessage({ answer: -1, error: err instanceof Error ? err.message : String(err) });
  }
});
`;
  const blob = new Blob([workerSrc], { type: "text/javascript" });
  const url = URL.createObjectURL(blob);
  return new Worker(url, { type: "classic" });
}
let _worker = null;
function getInlineWorker() {
  if (!_worker) {
    _worker = createWorkerBlob();
  }
  return _worker;
}
async function fetchChallenge(token, targetPath, baseUrl) {
  const res = await request({
    method: "POST",
    path: "/api/v0/chat/create_pow_challenge",
    token,
    body: { target_path: targetPath },
    baseUrl
  });
  return res.data.biz_data.challenge;
}
function buildPowHeader(challenge, answer) {
  const payload = JSON.stringify({
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: challenge.target_path
  });
  return btoa(payload);
}
async function solvePow(token, targetPath, wasmUrl, baseUrl) {
  const challenge = await fetchChallenge(token, targetPath, baseUrl);
  return new Promise((resolve, reject) => {
    const worker = getInlineWorker();
    const handler = (event) => {
      worker.removeEventListener("message", handler);
      if (event.data.error) {
        reject(new Error(`PoW solve failed: ${event.data.error}`));
        return;
      }
      const header = buildPowHeader(challenge, event.data.answer);
      resolve(header);
    };
    worker.addEventListener("message", handler);
    const rawWasmUrl = wasmUrl ?? DEFAULT_WASM_URL;
    const absoluteWasmUrl = new URL(rawWasmUrl, location.href).href;
    const req = {
      challengeHex: challenge.challenge,
      salt: challenge.salt,
      expireAt: challenge.expire_at,
      difficulty: challenge.difficulty || 144e3,
      wasmUrl: absoluteWasmUrl
    };
    worker.postMessage(req);
  });
}
function destroyPowWorker() {
  if (_worker) {
    _worker.terminate();
    _worker = null;
  }
}
const HIF_LEIM_URL = "https://hif-leim.deepseek.com/query";
const HIF_DLIQ_URL = "https://hif-dliq.deepseek.com/query";
async function fetchHifToken(url) {
  var _a, _b;
  try {
    const res = await fetch(url, { method: "GET" });
    if (!res.ok) return void 0;
    const json = await res.json();
    return (_b = (_a = json == null ? void 0 : json.data) == null ? void 0 : _a.biz_data) == null ? void 0 : _b.value;
  } catch {
    return void 0;
  }
}
async function fetchHifTokens() {
  const [leim, dliq] = await Promise.all([
    fetchHifToken(HIF_LEIM_URL),
    fetchHifToken(HIF_DLIQ_URL)
  ]);
  return { leim, dliq };
}
const SKIP_PATH_CONTAINS = [
  "quasi_status",
  "elapsed_secs",
  "token_usage",
  "pending_fragment",
  "conversation_mode",
  "fragments/-1/status",
  "fragments/-2/status",
  "fragments/-3/status"
];
const SKIP_PATH_EXACT = ["response/search_status"];
function shouldSkipPath(path) {
  if (SKIP_PATH_EXACT.includes(path)) return true;
  for (const s of SKIP_PATH_CONTAINS) {
    if (path.includes(s)) return true;
  }
  return false;
}
function applyPatch(state, path, op, value) {
  const parts = path.split("/");
  if (parts[0] === "response") parts.shift();
  if (parts.length === 0) {
    if (typeof value === "object" && value !== null) {
      const v = value;
      if (v.fragments) state.fragments = v.fragments;
      if (v.message_id !== void 0) state.message_id = v.message_id;
      if (v.status !== void 0) state.status = v.status;
    }
    return;
  }
  if (parts[0] === "fragments") {
    if (parts.length === 1) {
      if (op === "APPEND") {
        const toAppend = Array.isArray(value) ? value : [value];
        state.fragments.push(...toAppend);
      }
      return;
    }
    const idxStr = parts[1];
    let idx;
    if (idxStr === "-1") {
      idx = state.fragments.length - 1;
    } else if (idxStr === "-2") {
      idx = state.fragments.length - 2;
    } else {
      idx = parseInt(idxStr, 10);
    }
    if (idx < 0 || idx >= state.fragments.length) return;
    if (parts.length === 2) {
      return;
    }
    const field = parts[2];
    if (field === "content") {
      if (op === "APPEND") {
        state.fragments[idx].content = (state.fragments[idx].content ?? "") + String(value);
      } else if (op === "SET") {
        state.fragments[idx].content = String(value);
      }
    } else if (field === "results") {
      if (op === "SET" || op === "APPEND") {
        state.fragments[idx].results = value;
      }
    } else if (field === "queries") {
      state.fragments[idx].queries = value;
    } else if (field === "status") {
      state.fragments[idx].status = String(value);
    } else if (field === "elapsed_secs") {
      state.fragments[idx].elapsed_secs = value;
    }
    return;
  }
  if (parts[0] === "status") {
    state.status = value;
  }
}
async function* parseSSEStream(stream) {
  const decoder = new TextDecoder();
  const reader = stream.getReader();
  let buffer = "";
  let currentEvent = "";
  let lastPath = "";
  let lastOp = "APPEND";
  const state = { fragments: [] };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trimEnd();
        if (trimmed.startsWith("event:")) {
          currentEvent = trimmed.slice(6).trim();
          continue;
        }
        if (trimmed.startsWith("data:")) {
          const raw = trimmed.slice(5).trim();
          if (!raw) continue;
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch {
            continue;
          }
          if (currentEvent === "ready") {
            const ev = {
              type: "ready",
              requestMessageId: parsed["request_message_id"],
              responseMessageId: parsed["response_message_id"],
              modelType: parsed["model_type"]
            };
            yield ev;
            currentEvent = "";
            continue;
          }
          if (currentEvent === "close" || currentEvent === "finish") {
            const ev = {
              type: "done",
              autoResume: parsed["auto_resume"] ?? false
            };
            yield ev;
            currentEvent = "";
            continue;
          }
          if (currentEvent === "title") {
            const ev = {
              type: "title",
              title: parsed["content"] ?? parsed["title"]
            };
            yield ev;
            currentEvent = "";
            continue;
          }
          currentEvent = "";
          if (!("p" in parsed) && "v" in parsed && typeof parsed["v"] === "object" && parsed["v"] !== null) {
            const v = parsed["v"];
            if ("response" in v) {
              const resp = v["response"];
              if (resp.message_id !== void 0) state.message_id = resp.message_id;
              if (resp.status !== void 0) state.status = resp.status;
              if (resp.fragments) {
                state.fragments = resp.fragments;
                for (const frag of resp.fragments) {
                  yield* yieldFragmentContent(frag, state);
                }
              }
              continue;
            }
            if (Array.isArray(v)) {
              for (const sub of v) {
                const subPath = sub["p"];
                const subOp = sub["o"] ?? "SET";
                const subVal = sub["v"];
                if (subPath && !shouldSkipPath(subPath)) {
                  const prevFragCount = state.fragments.length;
                  applyPatch(state, subPath, subOp, subVal);
                  yield* yieldNewFragmentContent(state, prevFragCount);
                }
              }
              continue;
            }
          }
          if ("v" in parsed && !("p" in parsed) && !("o" in parsed)) {
            const v = parsed["v"];
            if (typeof v === "string") {
              if (state.fragments.length > 0 && !shouldSkipPath(lastPath)) {
                const idx = state.fragments.length - 1;
                const frag = state.fragments[idx];
                frag.content = (frag.content ?? "") + v;
                yield* yieldFragmentDelta(frag, v);
              }
              continue;
            }
          }
          if ("p" in parsed) {
            const path = parsed["p"];
            const op = parsed["o"] ?? lastOp;
            const val = parsed["v"];
            lastPath = path;
            lastOp = op;
            if (op === "BATCH" && Array.isArray(val)) {
              const basePath = path === "response" ? "" : path;
              for (const sub of val) {
                const subPathRel = sub["p"];
                if (!subPathRel) continue;
                const subPath = basePath ? `${basePath}/${subPathRel}` : `response/${subPathRel}`;
                const subOp = sub["o"] ?? "SET";
                const subVal = sub["v"];
                if (shouldSkipPath(subPath)) continue;
                const prevFragCount2 = state.fragments.length;
                applyPatch(state, subPath, subOp, subVal);
                yield* yieldNewFragmentContent(state, prevFragCount2);
                if (subPath.includes("status") && !subPath.includes("fragments")) {
                  const ev = { type: "status", status: state.status ?? "FINISHED" };
                  yield ev;
                }
              }
              continue;
            }
            if (shouldSkipPath(path)) continue;
            const prevFragCount = state.fragments.length;
            applyPatch(state, path, op, val);
            if (path.includes("/content") && typeof val === "string" && op === "APPEND") {
              const idx = state.fragments.length - 1;
              if (idx >= 0) {
                yield* yieldFragmentDelta(state.fragments[idx], val);
              }
            } else if (path.includes("/content") && typeof val === "string" && op === "SET") {
              const idx = state.fragments.length - 1;
              if (idx >= 0) {
                yield* yieldFragmentDelta(state.fragments[idx], val);
              }
            }
            yield* yieldNewFragmentContent(state, prevFragCount);
            if (path.includes("status") && !path.includes("fragments")) {
              const ev = { type: "status", status: state.status ?? "FINISHED" };
              yield ev;
            }
            if (path.includes("fragments") && path.includes("results")) {
              const idx = state.fragments.length - 1;
              if (idx >= 0 && state.fragments[idx].type === "SEARCH") {
                const ev = {
                  type: "search",
                  results: state.fragments[idx].results
                };
                yield ev;
              }
            }
            continue;
          }
        }
        if (trimmed === "") {
          currentEvent = "";
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
function* yieldFragmentContent(frag, _state) {
  if (frag.type === "SEARCH") {
    if (frag.queries && frag.queries.length > 0) {
      const ev = { type: "search", queries: frag.queries };
      yield ev;
    }
    return;
  }
  if (!frag.content) return;
  yield* yieldFragmentDelta(frag, frag.content);
}
function* yieldFragmentDelta(frag, delta) {
  if (!delta) return;
  const type = frag.type;
  if (type === "THINKING" || type === "THINK") {
    const ev = { type: "thinking", content: delta };
    yield ev;
  } else if (type === "RESPONSE") {
    const ev = { type: "response", content: delta };
    yield ev;
  } else if (type === "SEARCH") {
    if (frag.queries && frag.queries.length > 0) {
      const ev = { type: "search", queries: frag.queries };
      yield ev;
    }
  }
}
function* yieldNewFragmentContent(state, prevCount) {
  for (let i = prevCount; i < state.fragments.length; i++) {
    const frag = state.fragments[i];
    if (frag.type === "SEARCH" && frag.queries && frag.queries.length > 0) {
      const ev = { type: "search", queries: frag.queries };
      yield ev;
    } else if (frag.content) {
      yield* yieldFragmentDelta(frag, frag.content);
    }
  }
}
const COMPLETION_PATH = "/api/v0/chat/completion";
const EDIT_PATH = "/api/v0/chat/edit_message";
const REGENERATE_PATH = "/api/v0/chat/regenerate";
async function buildStreamHeaders(token, wasmUrl, baseUrl, targetPath) {
  const [powHeader, hifTokens] = await Promise.all([
    solvePow(token, targetPath, wasmUrl, baseUrl),
    fetchHifTokens()
  ]);
  const headers = {
    "x-ds-pow-response": powHeader
  };
  if (hifTokens.leim) headers["x-hif-leim"] = hifTokens.leim;
  if (hifTokens.dliq) headers["x-hif-dliq"] = hifTokens.dliq;
  return headers;
}
async function* sendMessage(token, params, wasmUrl, baseUrl) {
  const extraHeaders = await buildStreamHeaders(token, wasmUrl, baseUrl, COMPLETION_PATH);
  const body = {
    chat_session_id: params.chatSessionId,
    parent_message_id: params.parentMessageId ?? null,
    model_type: params.modelType ?? null,
    prompt: params.prompt,
    ref_file_ids: params.refFileIds ?? [],
    thinking_enabled: params.thinkingEnabled ?? false,
    search_enabled: params.searchEnabled ?? true,
    preempt: params.preempt ?? false
  };
  const stream = await requestStream({
    path: COMPLETION_PATH,
    token,
    body,
    extraHeaders,
    baseUrl
  });
  yield* parseSSEStream(stream);
}
async function* editMessage(token, params, wasmUrl, baseUrl) {
  const extraHeaders = await buildStreamHeaders(token, wasmUrl, baseUrl, COMPLETION_PATH);
  const body = {
    chat_session_id: params.chatSessionId,
    message_id: params.messageId,
    prompt: params.prompt,
    search_enabled: params.searchEnabled ?? true,
    thinking_enabled: params.thinkingEnabled ?? false
  };
  const stream = await requestStream({
    path: EDIT_PATH,
    token,
    body,
    extraHeaders,
    baseUrl
  });
  yield* parseSSEStream(stream);
}
async function* regenerate(token, params, wasmUrl, baseUrl) {
  const extraHeaders = await buildStreamHeaders(token, wasmUrl, baseUrl, COMPLETION_PATH);
  const body = {
    chat_session_id: params.chatSessionId,
    child_message_id: params.childMessageId,
    search_enabled: params.searchEnabled ?? true,
    thinking_enabled: params.thinkingEnabled ?? false,
    user_options: params.userOptions ?? null
  };
  const stream = await requestStream({
    path: REGENERATE_PATH,
    token,
    body,
    extraHeaders,
    baseUrl
  });
  yield* parseSSEStream(stream);
}
async function continueMessage(token, params, baseUrl) {
  await request({
    method: "POST",
    path: "/api/v0/chat/continue",
    token,
    body: {
      session_id: params.sessionId,
      message_id: params.messageId,
      continue_type: params.continueType ?? "manual",
      fallback_to_resume: params.fallbackToResume ?? true
    },
    baseUrl
  });
}
async function messageFeedback(token, chatSessionId, messageId, feedbackType, baseUrl) {
  await request({
    method: "POST",
    path: "/api/v0/chat/message_feedback",
    token,
    body: {
      chat_session_id: chatSessionId,
      message_id: messageId,
      feedback_type: feedbackType
    },
    baseUrl
  });
}
const UPLOAD_PATH = "/api/v0/file/upload_file";
const FETCH_FILES_PATH = "/api/v0/file/fetch_files";
const DEFAULT_BASE_URL = "https://chat.deepseek.com";
const POLL_INTERVAL_MS = 1e3;
const POLL_MAX_ATTEMPTS = 60;
async function uploadFile(token, file, options, wasmUrl, baseUrl) {
  const powHeader = await solvePow(token, UPLOAD_PATH, wasmUrl, baseUrl);
  const fileName = file instanceof File ? file.name : "upload";
  const formData = new FormData();
  formData.append("file", file, fileName);
  const headers = {
    ...CLIENT_HEADERS,
    authorization: `Bearer ${token}`,
    "x-ds-pow-response": powHeader,
    "x-file-size": String(file.size),
    "x-thinking-enabled": (options == null ? void 0 : options.thinkingEnabled) ? "1" : "0",
    "x-model-type": (options == null ? void 0 : options.modelType) ?? "default"
  };
  const url = (baseUrl ?? DEFAULT_BASE_URL) + UPLOAD_PATH;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: formData
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`DeepSeekDriver: upload failed HTTP ${res.status} — ${text}`);
  }
  const json = await res.json();
  const uploaded = json.data.biz_data;
  return pollFileStatus(token, uploaded.id, baseUrl);
}
const SUCCESS_STATUSES = /* @__PURE__ */ new Set(["SUCCESS", "processed", "ready"]);
const FAILED_STATUSES = /* @__PURE__ */ new Set(["FAILED", "failed"]);
async function pollFileStatus(token, fileId, baseUrl) {
  for (let attempt = 0; attempt < POLL_MAX_ATTEMPTS; attempt++) {
    const file = await fetchFile(token, fileId, baseUrl);
    if (SUCCESS_STATUSES.has(file.status)) {
      return file;
    }
    if (FAILED_STATUSES.has(file.status)) {
      throw new Error(`DeepSeekDriver: file processing failed (id=${fileId}, error_code=${file.error_code})`);
    }
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`DeepSeekDriver: file processing timed out after ${POLL_MAX_ATTEMPTS}s (id=${fileId})`);
}
async function fetchFile(token, fileId, baseUrl) {
  const files = await fetchFiles(token, [fileId], baseUrl);
  if (files.length === 0) throw new Error(`DeepSeekDriver: file not found (id=${fileId})`);
  return files[0];
}
async function fetchFiles(token, fileIds, baseUrl) {
  const res = await request({
    path: `${FETCH_FILES_PATH}?file_ids=${fileIds.map(encodeURIComponent).join(",")}`,
    token,
    baseUrl
  });
  return res.data.biz_data.files;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function getMainSettings(token, deviceId, baseUrl) {
  const did = deviceId ?? "";
  const res = await request({
    path: `/api/v0/client/settings?did=${encodeURIComponent(did)}&scope=main`,
    token,
    baseUrl
  });
  return res.data.biz_data.settings;
}
async function getModelConfigs(token, deviceId, baseUrl) {
  const did = deviceId ?? "";
  const res = await request({
    path: `/api/v0/client/settings?did=${encodeURIComponent(did)}&scope=model`,
    token,
    baseUrl
  });
  return res.data.biz_data.model_configs;
}
class DeepSeekDriver {
  constructor(options = {}) {
    __publicField(this, "_token");
    __publicField(this, "_wasmUrl");
    __publicField(this, "_baseUrl");
    __publicField(this, "_skipApiDiscover");
    this._token = options.token;
    this._wasmUrl = options.wasmUrl;
    this._baseUrl = options.baseUrl ?? "https://chat.deepseek.com";
    this._skipApiDiscover = options.skipApiDiscover ?? false;
  }
  // ── 内部 ──────────────────────────────────────────────
  async resolveToken() {
    if (this._token) return this._token;
    const creds = await autoDiscover({
      baseUrl: this._baseUrl,
      skipApi: this._skipApiDiscover
    });
    if (!creds) throw new Error("DeepSeekDriver: 无法自动获取 token，请手动传入 token 或确保已登录 DeepSeek");
    this._token = creds.token;
    return this._token;
  }
  // ── 认证 ──────────────────────────────────────────────────
  /** 获取当前登录用户信息，并自动缓存 token */
  async getCurrentUser() {
    const user = await getCurrentUser(this._baseUrl, this._token);
    this._token = user.token;
    return user;
  }
  /** 手动设置 token */
  setToken(token) {
    this._token = token;
  }
  /** 获取当前缓存的 token */
  getToken() {
    return this._token;
  }
  // ── 会话管理 ───────────────────────────────────────────────
  /** 创建新会话 */
  async createSession() {
    return createSession(await this.resolveToken(), this._baseUrl);
  }
  /** 获取会话列表（分页） */
  async listSessions(cursor, count) {
    return listSessions(await this.resolveToken(), cursor, count, this._baseUrl);
  }
  /** 获取所有会话（自动翻页） */
  async listAllSessions() {
    const all = [];
    let cursor;
    while (true) {
      const result = await this.listSessions(cursor);
      all.push(...result.chat_sessions);
      if (!result.has_more) break;
      const last = result.chat_sessions[result.chat_sessions.length - 1];
      cursor = { pinned: last.pinned, updated_at: last.updated_at };
    }
    return all;
  }
  /** 重命名会话 */
  async renameSession(chatSessionId, title) {
    return renameSession(await this.resolveToken(), chatSessionId, title, this._baseUrl);
  }
  /** 删除会话 */
  async deleteSession(chatSessionId) {
    return deleteSession(await this.resolveToken(), chatSessionId, this._baseUrl);
  }
  /** 删除全部会话 */
  async deleteAllSessions() {
    return deleteAllSessions(await this.resolveToken(), this._baseUrl);
  }
  /** 置顶/取消置顶会话 */
  async pinSession(chatSessionId, pinned) {
    return pinSession(await this.resolveToken(), chatSessionId, pinned, this._baseUrl);
  }
  /** 获取历史消息 */
  async getHistoryMessages(chatSessionId) {
    return getHistoryMessages(await this.resolveToken(), chatSessionId, this._baseUrl);
  }
  // ── 消息收发 ───────────────────────────────────────────────
  /** 发送消息，返回 AsyncIterator 逐 token 流式输出 */
  sendMessage(params) {
    return this._sendMessage(params);
  }
  async *_sendMessage(params) {
    const token = await this.resolveToken();
    yield* sendMessage(token, params, this._wasmUrl, this._baseUrl);
  }
  /** 编辑消息，返回 SSE 流 */
  editMessage(params) {
    return this._editMessage(params);
  }
  async *_editMessage(params) {
    const token = await this.resolveToken();
    yield* editMessage(token, params, this._wasmUrl, this._baseUrl);
  }
  /** 重新生成，返回 SSE 流 */
  regenerate(params) {
    return this._regenerate(params);
  }
  async *_regenerate(params) {
    const token = await this.resolveToken();
    yield* regenerate(token, params, this._wasmUrl, this._baseUrl);
  }
  /** 续写 */
  async continueMessage(params) {
    return continueMessage(await this.resolveToken(), params, this._baseUrl);
  }
  /** 消息反馈（点赞/踩/取消） */
  async messageFeedback(chatSessionId, messageId, feedbackType) {
    return messageFeedback(await this.resolveToken(), chatSessionId, messageId, feedbackType, this._baseUrl);
  }
  // ── 文件 ───────────────────────────────────────────────────
  /** 上传文件，自动轮询直到处理完成，返回文件信息（含 id） */
  async uploadFile(file, options) {
    return uploadFile(await this.resolveToken(), file, options, this._wasmUrl, this._baseUrl);
  }
  /** 获取文件状态 */
  async fetchFile(fileId) {
    return fetchFile(await this.resolveToken(), fileId, this._baseUrl);
  }
  /** 批量获取文件状态 */
  async fetchFiles(fileIds) {
    return fetchFiles(await this.resolveToken(), fileIds, this._baseUrl);
  }
  /** 轮询文件状态直到成功 */
  async pollFileStatus(fileId) {
    return pollFileStatus(await this.resolveToken(), fileId, this._baseUrl);
  }
  // ── 设置 ───────────────────────────────────────────────────
  /** 获取主要客户端设置 */
  async getMainSettings(deviceId) {
    return getMainSettings(await this.resolveToken(), deviceId, this._baseUrl);
  }
  /** 获取模型配置列表 */
  async getModelConfigs(deviceId) {
    return getModelConfigs(await this.resolveToken(), deviceId, this._baseUrl);
  }
  // ── 便捷方法 ───────────────────────────────────────────────
  /**
   * 快速发送消息并返回完整响应文本
   * @param sessionId 会话 ID
   * @param prompt 用户消息
   * @param opts 可选参数
   */
  async chat(sessionId, prompt, opts) {
    let thinking = "";
    let response = "";
    for await (const event of this.sendMessage({
      chatSessionId: sessionId,
      prompt,
      modelType: opts == null ? void 0 : opts.modelType,
      thinkingEnabled: opts == null ? void 0 : opts.thinkingEnabled,
      searchEnabled: opts == null ? void 0 : opts.searchEnabled,
      parentMessageId: opts == null ? void 0 : opts.parentMessageId,
      refFileIds: opts == null ? void 0 : opts.refFileIds
    })) {
      if (event.type === "thinking") {
        thinking += event.content;
      } else if (event.type === "response") {
        response += event.content;
      }
    }
    return { thinking, response };
  }
  /** 释放内部 Web Worker 资源 */
  destroy() {
    destroyPowWorker();
  }
}
const CSS = {
  // ── 布局 ────────────────────────────────────────────────────
  root: "#root",
  themeRoot: ".ds-theme",
  mainLayout: ".c3ecdb44",
  sidebar: ".b8812f16.a2f3d50e",
  mainContent: "._7780f2e",
  chatScrollArea: "._765a5cd.ds-scroll-area",
  chatContent: "._2be88ba",
  // ── Logo ─────────────────────────────────────────────────
  /** 侧边栏顶部区域（含 logo SVG + 折叠按钮） */
  sidebarHeader: "._262baab",
  /** DeepSeek logo SVG 的直接父容器 */
  logoWrap: ".e066abb8",
  /** logo SVG 元素本身 */
  logoSvg: ".e066abb8 svg",
  // ── 顶部导航栏（聊天页 header）────────────────────────────
  /** 聊天页顶部整条 navbar（含会话名 + 模式徽章 + 分享按钮） */
  chatNavbar: ".f8d1e4c0",
  /** 会话名 + 模式徽章的左侧组合容器 */
  chatNavLeft: "._9fcbeda._7ee190f",
  /** 顶部可编辑会话标题（tabindex="0"） */
  chatSessionTitle: ".afa34042.e0a1edb7.e37a04e4._5a50d80",
  /** 模式徽章容器（含闪电图标 + "快速模式"/"专家模式" 文字） */
  modeBadgeWrap: ".c03d486a",
  /** 模式徽章文字 span */
  modeBadgeText: "._46a12ab",
  /** 顶部右侧分享/导出区域 */
  chatNavRight: "._1aa2651",
  // ── 侧边栏 ────────────────────────────────────────────────
  newChatBtn: "._5a8ac7a",
  collapseBtn: "._7d1f5e2.ds-icon-button",
  sessionScrollArea: "._3586175.ds-scroll-area",
  /** 会话列表分组标签的外层容器（含"今天"/"昨天"等分组 label） */
  sessionGroupWrap: "._3098d02",
  /** 分组 label 文字（"今天"、"昨天"、"上个月"…） */
  sessionGroupLabel: ".f3d18f6a",
  /** 单条会话 <a> 链接 */
  sessionLink: 'a._546d736[href*="/a/chat/s/"]',
  /** 活跃（当前选中）会话链接（额外 active 类） */
  sessionLinkActive: "a._546d736.b64fb9ae",
  /** 会话标题文字 */
  sessionTitle: ".c08e6e93",
  /** 会话悬停时出现的操作按钮区（更多/删除/重命名） */
  sessionActions: "._254829d",
  /** 侧边栏底部用户区 */
  userArea: "._2afd28d",
  /** 用户头像首字母圆圈 */
  userAvatar: ".ede5bc47",
  /** 用户邮箱文字 */
  userEmail: "._9d8da05",
  /** 用户区展开菜单图标 */
  userMenuIcon: "._39cc453",
  // ── 消息容器 ─────────────────────────────────────────────
  messageList: ".ds-virtual-list-visible-items",
  userBubble: "._9663006._2c189bc",
  userBubbleText: ".fbb737a4",
  aiBubble: "._4f9bf79.d7dc56a8",
  aiMarkdown: ".ds-markdown",
  /** AI 消息底部操作栏（复制/重新生成/反馈等按钮） */
  aiActionBar: "._0a3d93b",
  /** AI 操作栏左侧按钮组 */
  aiActionBarLeft: "._965abe9",
  // ── 深度思考块 ────────────────────────────────────────────
  /** 思考块可折叠外层容器 */
  thinkingOuter: "._74c0879",
  /** 思考块标题行（"已思考 N 秒"） */
  thinkingTitle: "._245c867",
  /** 思考块内容区（展开后可见） */
  thinkingContent: ".e1675d8b.ds-think-content",
  // ── 联网搜索结果区 ────────────────────────────────────────
  /** 搜索结果汇总卡片（含来源图标 + "N 个网页"文字） */
  searchResultCard: ".f93f59e4",
  /** 来源站点图标列表容器 */
  searchSourceIcons: "._287b564",
  /** 单个来源站点图标容器 */
  searchSourceIcon: "._8e95474.site_logo_back",
  /** 来源站点图标 <img> */
  searchSourceImg: "._8e95474 .site_logo_img",
  /** 引用角标 <span>（正文中的 [1][2] 上标） */
  citationMark: ".ds-markdown-cite",
  // ── 文件附件卡片（用户上传的文件预览） ──────────────────────
  /** 文件附件外层容器 */
  fileAttachWrap: "._789aea7",
  /** 文件名行 */
  fileAttachName: ".f3a54b52",
  /** 文件内容/图片预览区 */
  fileAttachBody: "._7e13492",
  /** 文件大小/类型徽章 */
  fileAttachMeta: "._5119742.dc832104",
  // ── 输入区 ────────────────────────────────────────────────
  inputArea: "._020ab5b",
  /** 输入框滚动容器 */
  inputScrollWrap: "._24fad49",
  textarea: "textarea._27c9245",
  textareaFallback: 'textarea[placeholder*="DeepSeek"]',
  /** 输入区工具栏（含深度思考/联网搜索/上传/发送按钮） */
  inputToolbar: ".ec4f5d61",
  sendBtn: "._52c986b.bd74640a",
  uploadBtn: ".f02f0e25.ds-icon-button--l",
  // ── 工具按钮 ─────────────────────────────────────────────
  toggleBtn: ".ds-atom-button.ds-toggle-button.ds-toggle-button--md",
  modeRadio: '[role="radio"]',
  // ── 状态类名（不含前缀点，用于 classList 检测）────────────
  toggleSelected: "ds-toggle-button--selected",
  sendBtnDisabled: "ds-icon-button--disabled",
  modeActive: "_31a22b0",
  /** 当前活跃会话 link 的额外类 */
  sessionActive: "b64fb9ae"
};
const _overrides = {};
function patchSelector(key, selector) {
  _overrides[key] = selector;
}
function sel(key) {
  return _overrides[key] ?? CSS[key];
}
function query(key, root = document) {
  return root.querySelector(sel(key));
}
function queryAll(key, root = document) {
  return root.querySelectorAll(sel(key));
}
function queryRaw(selector, root = document) {
  return root.querySelector(selector);
}
function queryAllRaw(selector, root = document) {
  return root.querySelectorAll(selector);
}
function cached(store, ttlMs, fn) {
  const now = Date.now();
  if (store.entry && now - store.entry.ts < ttlMs) return store.entry.value;
  const value = fn();
  store.entry = { value, ts: now };
  return value;
}
function clickNewChat() {
  var _a;
  const btn = query("newChatBtn");
  if (!btn) {
    const all = document.querySelectorAll('[tabindex="0"]');
    for (const el of all) {
      if ((_a = el.textContent) == null ? void 0 : _a.includes("开启新对话")) {
        el.click();
        return true;
      }
    }
    return false;
  }
  btn.click();
  return true;
}
function toggleSidebar() {
  const btn = query("collapseBtn");
  if (!btn) return false;
  btn.click();
  return true;
}
function _setToggle(index, enabled) {
  const buttons = queryAll("toggleBtn");
  const btn = buttons[index];
  if (!btn) return false;
  const isSelected = btn.classList.contains(CSS.toggleSelected);
  if (enabled === void 0) {
    btn.click();
    return true;
  }
  if (enabled && !isSelected) {
    btn.click();
    return true;
  }
  if (!enabled && isSelected) {
    btn.click();
    return true;
  }
  return false;
}
function toggleThinking(enabled) {
  return _setToggle(0, enabled);
}
function toggleSearch(enabled) {
  return _setToggle(1, enabled);
}
function isThinkingEnabled() {
  var _a;
  return ((_a = queryAll("toggleBtn")[0]) == null ? void 0 : _a.classList.contains(CSS.toggleSelected)) ?? false;
}
function isSearchEnabled() {
  var _a;
  return ((_a = queryAll("toggleBtn")[1]) == null ? void 0 : _a.classList.contains(CSS.toggleSelected)) ?? false;
}
function selectMode(mode) {
  var _a;
  const radios = queryAll("modeRadio");
  for (const radio of radios) {
    const text = ((_a = radio.textContent) == null ? void 0 : _a.trim()) ?? "";
    if (mode === "default" && (text === "快速模式" || text.includes("快速"))) {
      radio.click();
      return true;
    }
    if (mode === "expert" && (text === "专家模式" || text.includes("专家"))) {
      radio.click();
      return true;
    }
  }
  return false;
}
function getInputTextarea() {
  return query("textarea") ?? query("textareaFallback");
}
function setInputText(text) {
  var _a;
  const ta = getInputTextarea();
  if (!ta) return false;
  const nativeSetter = (_a = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")) == null ? void 0 : _a.set;
  if (nativeSetter) {
    nativeSetter.call(ta, text);
  } else {
    ta.value = text;
  }
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  ta.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
function clickSend() {
  const btn = query("sendBtn");
  if (!btn || btn.classList.contains(CSS.sendBtnDisabled)) return false;
  btn.click();
  return true;
}
const _sessionListCache = { entry: null };
const _messagesCache = { entry: null };
function getSessionList(limit) {
  const result = cached(_sessionListCache, 50, () => {
    var _a, _b;
    const links = queryAll("sessionLink");
    const items = [];
    for (const link of links) {
      const href = link.getAttribute("href") ?? "";
      const id = href.split("/a/chat/s/")[1] ?? "";
      const titleEl = link.querySelector(sel("sessionTitle"));
      const title = ((_a = titleEl == null ? void 0 : titleEl.textContent) == null ? void 0 : _a.trim()) ?? ((_b = link.textContent) == null ? void 0 : _b.trim()) ?? "";
      if (id) items.push({ id, title, href });
    }
    return items;
  });
  return limit !== void 0 ? result.slice(0, limit) : result;
}
function getMessages() {
  return cached(_messagesCache, 50, () => {
    const userSel = sel("userBubble");
    const aiSel = sel("aiBubble");
    const allBubbles = document.querySelectorAll(`${userSel}, ${aiSel}`);
    const ordered = [];
    for (const bubble of allBubbles) {
      if (bubble.matches(userSel)) {
        const contentEl = bubble.querySelector(sel("userBubbleText"));
        const content = ((contentEl == null ? void 0 : contentEl.innerText) ?? (contentEl == null ? void 0 : contentEl.textContent) ?? "").trim();
        if (content) ordered.push({ role: "user", content });
      } else {
        const contentEl = bubble.querySelector(sel("aiMarkdown"));
        const content = ((contentEl == null ? void 0 : contentEl.innerText) ?? (contentEl == null ? void 0 : contentEl.textContent) ?? "").trim();
        if (content) ordered.push({ role: "assistant", content });
      }
    }
    return ordered;
  });
}
function getCurrentSessionId() {
  const match = window.location.pathname.match(/\/a\/chat\/s\/([^/?#]+)/);
  return match ? match[1] : null;
}
function getUserEmail() {
  var _a, _b;
  return ((_b = (_a = query("userEmail")) == null ? void 0 : _a.textContent) == null ? void 0 : _b.trim()) ?? null;
}
function setTheme(theme) {
  document.body.classList.remove("dark", "light");
  document.body.classList.add(theme);
}
function getTheme() {
  if (document.body.classList.contains("dark")) return "dark";
  if (document.body.classList.contains("light")) return "light";
  return "unknown";
}
function getLogoSvg() {
  return query("logoSvg");
}
function getLogoWrap() {
  return query("logoWrap");
}
function getSidebarHeader() {
  return query("sidebarHeader");
}
function getChatNavbar() {
  return query("chatNavbar");
}
function getChatSessionTitle() {
  return query("chatSessionTitle");
}
function getChatSessionTitleText() {
  var _a, _b;
  return ((_b = (_a = query("chatSessionTitle")) == null ? void 0 : _a.textContent) == null ? void 0 : _b.trim()) ?? null;
}
function getModeBadgeText() {
  var _a, _b;
  return ((_b = (_a = query("modeBadgeText")) == null ? void 0 : _a.textContent) == null ? void 0 : _b.trim()) ?? null;
}
function getChatNavRight() {
  return query("chatNavRight");
}
function getUserAvatar() {
  return query("userAvatar");
}
function getUserAvatarText() {
  var _a, _b;
  return ((_b = (_a = query("userAvatar")) == null ? void 0 : _a.textContent) == null ? void 0 : _b.trim()) ?? null;
}
function getSessionGroupLabels() {
  return queryAll("sessionGroupLabel");
}
function getActiveSessionLink() {
  return query("sessionLinkActive");
}
function isSessionActive(link) {
  return link.classList.contains(CSS.sessionActive);
}
function getThinkingBlocks() {
  var _a, _b;
  const outers = queryAll("thinkingOuter");
  const result = [];
  for (const outer of outers) {
    const titleEl = outer.querySelector(sel("thinkingTitle"));
    const contentEl = outer.querySelector(sel("thinkingContent"));
    result.push({
      title: ((_a = titleEl == null ? void 0 : titleEl.textContent) == null ? void 0 : _a.trim()) ?? "",
      content: ((_b = contentEl == null ? void 0 : contentEl.textContent) == null ? void 0 : _b.trim()) ?? "",
      isExpanded: contentEl !== null && window.getComputedStyle(contentEl).display !== "none"
    });
  }
  return result;
}
function toggleThinkingBlock(index = 0) {
  const outer = queryAll("thinkingOuter")[index];
  const titleEl = outer == null ? void 0 : outer.querySelector(sel("thinkingTitle"));
  if (!titleEl) return false;
  titleEl.click();
  return true;
}
function getSearchSourceInfo() {
  var _a, _b;
  const cards = queryAll("searchResultCard");
  const result = [];
  for (const card of cards) {
    const imgs = card.querySelectorAll(sel("searchSourceImg"));
    const firstIcon = ((_a = imgs[0]) == null ? void 0 : _a.src) ?? null;
    card.querySelector("span, div");
    const countText = ((_b = card.textContent) == null ? void 0 : _b.trim()) ?? "";
    result.push({ iconUrl: firstIcon, countText });
  }
  return result;
}
function getCitationMarks() {
  return queryAll("citationMark");
}
function getFileAttachments() {
  var _a, _b;
  const wraps = queryAll("fileAttachWrap");
  const result = [];
  for (const wrap of wraps) {
    const nameEl = wrap.querySelector(sel("fileAttachName"));
    const metaEl = wrap.querySelector(sel("fileAttachMeta"));
    result.push({
      name: ((_a = nameEl == null ? void 0 : nameEl.textContent) == null ? void 0 : _a.trim()) ?? "",
      meta: ((_b = metaEl == null ? void 0 : metaEl.textContent) == null ? void 0 : _b.trim()) ?? ""
    });
  }
  return result;
}
function delegate(selector, eventType, cb, root = document) {
  const handler = (e) => {
    const target = e.target.closest(selector);
    if (target) cb(e, target);
  };
  root.addEventListener(eventType, handler, true);
  return () => root.removeEventListener(eventType, handler, true);
}
function onNewChat(cb) {
  return delegate(sel("newChatBtn"), "click", cb);
}
function onSendClick(cb) {
  return delegate(sel("sendBtn"), "click", cb);
}
function onInputChange(cb, delay = 0) {
  let timer = null;
  const fire = (e) => {
    const ta = e.target;
    if (delay > 0) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => cb(ta.value), delay);
    } else {
      cb(ta.value);
    }
  };
  const combined = `${sel("textarea")}, ${sel("textareaFallback")}`;
  return delegate(combined, "input", fire);
}
function throttle(fn, ms) {
  let last = 0;
  let timer = null;
  return (...args) => {
    const now = Date.now();
    const remaining = ms - (now - last);
    if (remaining <= 0) {
      last = now;
      fn(...args);
    } else {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        last = Date.now();
        fn(...args);
      }, remaining);
    }
  };
}
function waitForElement(selector, cb, maxMs = 5e3, intervalMs = 100) {
  let elapsed = 0;
  const id = setInterval(() => {
    const el = document.querySelector(selector);
    if (el) {
      clearInterval(id);
      cb(el);
      return;
    }
    elapsed += intervalMs;
    if (elapsed >= maxMs) clearInterval(id);
  }, intervalMs);
  return () => clearInterval(id);
}
class ListenerSet {
  constructor() {
    __publicField(this, "_set", /* @__PURE__ */ new Set());
  }
  add(fn) {
    this._set.add(fn);
    return () => this._set.delete(fn);
  }
  emit(arg) {
    for (const fn of this._set) {
      try {
        fn(arg);
      } catch {
      }
    }
  }
  get size() {
    return this._set.size;
  }
}
const _newMessageListeners = new ListenerSet();
const _messageUpdateListeners = new ListenerSet();
const _messageDoneListeners = new ListenerSet();
const _sessionChangeListeners = new ListenerSet();
const _sessionListChangeListeners = new ListenerSet();
let _messageListObserver = null;
let _messageListBodyObserver = null;
let _messageListWaitCancel = null;
let _aiContentObserver = null;
let _sidebarObserver = null;
let _sidebarWaitCancel = null;
let _aiContentWaitCancel = null;
let _urlObserver = null;
let _lastUrl = null;
function _startMessageListObserver() {
  if (_messageListObserver) return;
  const start = (container) => {
    if (_messageListObserver) return;
    _messageListObserver = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        for (const node of mut.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          const userSel = sel("userBubble");
          const aiSel = sel("aiBubble");
          if (node.matches(userSel)) {
            _newMessageListeners.emit({ role: "user", el: node });
          } else if (node.matches(aiSel)) {
            _newMessageListeners.emit({ role: "assistant", el: node });
            _watchAiBubble(node);
          } else {
            const userEl = node.querySelector(userSel);
            if (userEl) _newMessageListeners.emit({ role: "user", el: userEl });
            const aiEl = node.querySelector(aiSel);
            if (aiEl) {
              _newMessageListeners.emit({ role: "assistant", el: aiEl });
              _watchAiBubble(aiEl);
            }
          }
        }
      }
    });
    _messageListObserver.observe(container, { childList: true, subtree: true });
    _messageListBodyObserver == null ? void 0 : _messageListBodyObserver.disconnect();
    _messageListBodyObserver = null;
    if (_messageListWaitCancel) {
      _messageListWaitCancel();
      _messageListWaitCancel = null;
    }
  };
  const existing = document.querySelector(sel("messageList"));
  if (existing) {
    start(existing);
    return;
  }
  _messageListWaitCancel = waitForElement(sel("messageList"), (el) => start(el));
  _messageListBodyObserver = new MutationObserver(() => {
    if (!_messageListObserver) {
      const el = document.querySelector(sel("messageList"));
      if (el) start(el);
    }
  });
  _messageListBodyObserver.observe(document.body, { childList: true, subtree: true });
}
const _watchedBubbles = /* @__PURE__ */ new WeakSet();
function _watchAiBubble(bubble) {
  if (_watchedBubbles.has(bubble)) return;
  _watchedBubbles.add(bubble);
  const emitUpdate = throttle((el) => {
    _messageUpdateListeners.emit(el);
  }, 100);
  const obs = new MutationObserver(() => {
    emitUpdate(bubble);
    if (bubble.querySelector(sel("aiActionBar"))) {
      _messageDoneListeners.emit(bubble);
      obs.disconnect();
    }
  });
  const markdownEl = bubble.querySelector(sel("aiMarkdown"));
  if (markdownEl) {
    obs.observe(markdownEl, { childList: true, subtree: true, characterData: true });
  } else {
    obs.observe(bubble, { childList: true, subtree: true, characterData: true });
  }
}
function _startSessionChangeObserver() {
  if (_urlObserver) return;
  _lastUrl = window.location.pathname;
  const _origPush = history.pushState.bind(history);
  const _origReplace = history.replaceState.bind(history);
  const checkUrl = () => {
    const cur = window.location.pathname;
    if (cur !== _lastUrl) {
      _lastUrl = cur;
      const match = cur.match(/\/a\/chat\/s\/([^/?#]+)/);
      _sessionChangeListeners.emit(match ? match[1] : null);
    }
  };
  history.pushState = (...args) => {
    _origPush(...args);
    checkUrl();
  };
  history.replaceState = (...args) => {
    _origReplace(...args);
    checkUrl();
  };
  window.addEventListener("popstate", checkUrl);
  _urlObserver = new MutationObserver(checkUrl);
  _urlObserver.observe(document.querySelector("head title") ?? document.head, {
    childList: true,
    characterData: true,
    subtree: true
  });
}
function _startSidebarObserver() {
  if (_sidebarObserver) return;
  const start = (container) => {
    if (_sidebarObserver) return;
    if (_sidebarWaitCancel) {
      _sidebarWaitCancel();
      _sidebarWaitCancel = null;
    }
    const emitChange = throttle(() => {
      _sessionListChangeListeners.emit(getSessionList());
    }, 200);
    _sidebarObserver = new MutationObserver(emitChange);
    _sidebarObserver.observe(container, { childList: true, subtree: true });
  };
  const existing = document.querySelector(sel("sessionScrollArea"));
  if (existing) {
    start(existing);
    return;
  }
  _sidebarWaitCancel = waitForElement(sel("sessionScrollArea"), (el) => start(el));
}
function _startAiContentObserver() {
  if (_aiContentObserver) return;
  const emitUpdate = throttle((el) => {
    _messageUpdateListeners.emit(el);
  }, 100);
  const start = (container) => {
    if (_aiContentObserver) return;
    if (_aiContentWaitCancel) {
      _aiContentWaitCancel();
      _aiContentWaitCancel = null;
    }
    _aiContentObserver = new MutationObserver((mutations) => {
      for (const mut of mutations) {
        const bubble = mut.target.closest(sel("aiBubble"));
        if (bubble) {
          emitUpdate(bubble);
          if (bubble.querySelector(sel("aiActionBar"))) {
            _messageDoneListeners.emit(bubble);
          }
        }
      }
    });
    _aiContentObserver.observe(container, {
      childList: true,
      subtree: true,
      characterData: true
    });
  };
  const existing = document.querySelector(sel("mainContent"));
  if (existing) {
    start(existing);
    return;
  }
  _aiContentWaitCancel = waitForElement(sel("mainContent"), (el) => start(el));
}
function onNewMessage(cb) {
  _startMessageListObserver();
  return _newMessageListeners.add(cb);
}
function onMessageUpdate(cb) {
  _startAiContentObserver();
  _startMessageListObserver();
  return _messageUpdateListeners.add(cb);
}
function onMessageDone(cb) {
  _startAiContentObserver();
  _startMessageListObserver();
  return _messageDoneListeners.add(cb);
}
function onSessionChange(cb) {
  _startSessionChangeObserver();
  return _sessionChangeListeners.add(cb);
}
function onSessionListChange(cb) {
  _startSidebarObserver();
  return _sessionListChangeListeners.add(cb);
}
function disconnectAll() {
  _messageListObserver == null ? void 0 : _messageListObserver.disconnect();
  _messageListObserver = null;
  _messageListBodyObserver == null ? void 0 : _messageListBodyObserver.disconnect();
  _messageListBodyObserver = null;
  if (_messageListWaitCancel) {
    _messageListWaitCancel();
    _messageListWaitCancel = null;
  }
  _aiContentObserver == null ? void 0 : _aiContentObserver.disconnect();
  _aiContentObserver = null;
  if (_aiContentWaitCancel) {
    _aiContentWaitCancel();
    _aiContentWaitCancel = null;
  }
  _sidebarObserver == null ? void 0 : _sidebarObserver.disconnect();
  _sidebarObserver = null;
  if (_sidebarWaitCancel) {
    _sidebarWaitCancel();
    _sidebarWaitCancel = null;
  }
  _urlObserver == null ? void 0 : _urlObserver.disconnect();
  _urlObserver = null;
}
export {
  CSS,
  DeepSeekDriver,
  autoDiscover,
  cacheTokenToExtensionStorage,
  clickNewChat,
  clickSend,
  delegate,
  destroyPowWorker,
  disconnectAll,
  discoverViaApi,
  discoverViaCookie,
  discoverViaExtensionCookies,
  discoverViaExtensionStorage,
  discoverViaPageGlobal,
  extractTokenFromRequestHeaders,
  fetchHifTokens,
  getActiveSessionLink,
  getChatNavRight,
  getChatNavbar,
  getChatSessionTitle,
  getChatSessionTitleText,
  getCitationMarks,
  getCurrentSessionId,
  getFileAttachments,
  getInputTextarea,
  getLogoSvg,
  getLogoWrap,
  getMessages,
  getModeBadgeText,
  getSearchSourceInfo,
  getSessionGroupLabels,
  getSessionList,
  getSidebarHeader,
  getTheme,
  getThinkingBlocks,
  getUserAvatar,
  getUserAvatarText,
  getUserEmail,
  isDeepSeekPage,
  isExtensionContext,
  isSearchEnabled,
  isSessionActive,
  isThinkingEnabled,
  onInputChange,
  onMessageDone,
  onMessageUpdate,
  onNewChat,
  onNewMessage,
  onSendClick,
  onSessionChange,
  onSessionListChange,
  parseSSEStream,
  patchSelector,
  query,
  queryAll,
  queryAllRaw,
  queryRaw,
  sel,
  selectMode,
  setInputText,
  setTheme,
  solvePow,
  toggleSearch,
  toggleSidebar,
  toggleThinking,
  toggleThinkingBlock
};
//# sourceMappingURL=deepseek-driver.es.js.map
