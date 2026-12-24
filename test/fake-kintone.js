'use strict';
/*
 * テスト用のkintoneの代わり。
 * プラグインが使うクエリ(= / in / $id != / $id < / order by $id / limit)だけを解釈し、
 * それ以外の書き方はエラーにする。本物のkintoneの動作を保証するものではない。
 */
const TOKEN = /\s*(\$id|"(?:[^"\\]|\\.)*"|[(),]|!=|=|<|[^\s(),"=<!]+)/y;

const tokenize = (query) => {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < query.trimEnd().length) {
    const at = TOKEN.lastIndex;
    const m = TOKEN.exec(query);
    if (!m) throw new Error(`query error at ${at}: ${query}`);
    tokens.push(m[1]);
  }
  return tokens;
};

const unquote = (token) => {
  if (!/^".*"$/s.test(token || '')) throw new Error(`string expected: ${token}`);
  return token.slice(1, -1).replace(/\\(.)/g, '$1');
};

const parseQuery = (query) => {
  const t = tokenize(query);
  const next = (expected) => {
    const token = t.shift();
    if (expected && token !== expected) throw new Error(`expected ${expected}, got ${token}`);
    return token;
  };
  const conds = [];
  while (t.length > 0 && t[0] !== 'order') {
    if (conds.length > 0) next('and');
    const code = next();
    const op = next();
    if (code === '$id') {
      if (op !== '!=' && op !== '<') throw new Error(`unsupported operator for $id: ${op}`);
      conds.push({ code, op, value: Number(next()) });
    } else if (op === '=') {
      conds.push({ code, op, value: unquote(next()) });
    } else if (op === 'in') {
      next('(');
      conds.push({ code, op, value: unquote(next()) });
      next(')');
    } else {
      throw new Error(`unsupported operator: ${op}`);
    }
  }
  next('order');
  next('by');
  next('$id');
  const direction = next();
  next('limit');
  const limit = Number(next());
  if (limit > 500) throw new Error('limit must be 500 or less');
  if (t.length > 0) throw new Error(`unexpected token: ${t[0]}`);
  return { conds, direction, limit };
};

// 演算子ごとに使える型(https://cybozu.dev/ja/kintone/docs/overview/query/)
const EQ_TYPES = ['SINGLE_LINE_TEXT', 'LINK', 'NUMBER', 'DATE', 'TIME', 'DATETIME'];
const IN_ONLY_TYPES = ['DROP_DOWN', 'RADIO_BUTTON'];

const matches = (record, { code, op, value }) => {
  if (code === '$id') {
    const id = Number(record.$id.value);
    return op === '<' ? id < value : id !== value;
  }
  const field = record[code];
  if (!field) throw new Error(`field not found: ${code}`);
  if (op === '=' && !EQ_TYPES.includes(field.type))
    throw new Error(`= is not allowed: ${field.type}`);
  if (op === 'in' && !IN_ONLY_TYPES.includes(field.type))
    throw new Error(`in is not expected: ${field.type}`);
  if (field.type === 'NUMBER') return field.value !== '' && Number(field.value) === Number(value);
  if (field.type === 'DATETIME') return Date.parse(field.value) === Date.parse(value);
  return field.value === value;
};

const search = (records, query) => {
  const { conds, direction, limit } = parseQuery(query);
  return records
    .filter((r) => conds.every((c) => matches(r, c)))
    .sort((a, b) => (direction === 'asc' ? 1 : -1) * (Number(a.$id.value) - Number(b.$id.value)))
    .slice(0, limit);
};

const createFakeKintone = ({ config = {}, records = [], properties = {}, answer = 'OK' } = {}) => {
  const handlers = {};
  const calls = { api: [], dialogs: [], sheets: [], saved: [] };
  const kintone = {
    $PLUGIN_ID: 'testplugin',
    events: {
      on: (types, handler) =>
        [].concat(types).forEach((type) => {
          (handlers[type] ||= []).push(handler);
        }),
    },
    plugin: {
      app: {
        getConfig: () => config,
        setConfig: (value) => calls.saved.push(value),
      },
    },
    app: { getId: () => 7, getFormFields: async () => properties },
    mobile: {
      showConfirmBottomSheet: async (options) => {
        calls.sheets.push(options);
        return kintone.answer;
      },
    },
    showConfirmDialog: async (options) => {
      calls.dialogs.push(options);
      return kintone.answer;
    },
    answer,
    failApi: false,
  };
  kintone.api = async (url, method, params) => {
    calls.api.push({ url, method, params });
    if (kintone.failApi) throw new Error('network error');
    return { records: search(records, params.query) };
  };
  kintone.api.url = (path) => path;

  const fire = async (type, props) => {
    let event = { type, appId: 7, ...props };
    for (const handler of handlers[type] || []) event = await handler(event);
    return event;
  };
  return { kintone, calls, fire, handlers };
};

module.exports = { createFakeKintone, parseQuery, search };
