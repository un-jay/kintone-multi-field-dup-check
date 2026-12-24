/*
 * 判定ロジック。画面にもkintone APIにも依存しない関数だけを置く。
 * ブラウザーでは window.DupCheckCore、Node.js(テスト)では module.exports で使う。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DupCheckCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';

  // 対応フィールドと、クエリで使う演算子
  // https://cybozu.dev/ja/kintone/docs/overview/query/
  const SUPPORTED_TYPES = Object.freeze({
    SINGLE_LINE_TEXT: '=',
    LINK: '=',
    NUMBER: '=',
    DATE: '=',
    TIME: '=',
    DATETIME: '=',
    DROP_DOWN: 'in',
    RADIO_BUTTON: 'in',
  });

  // 表記のちがいを無視する設定の対象になる型
  const LOOSE_TYPE = 'SINGLE_LINE_TEXT';

  const PAGE_SIZE = 500; // 1回のGETで取得できる上限
  const MAX_SCAN = 5000; // 表記のちがいを調べるレコード数の上限(新しい順)
  const MAX_FIELDS = 5;
  const MAX_CONFIG_LENGTH = 65535; // setConfigの1つの値に入る文字数

  const DEFAULT_MESSAGE = '「{fields}」が同じレコードがあります(レコードID: {id})。';

  const isSupportedType = (type) => Object.hasOwn(SUPPORTED_TYPES, type);

  const isEmpty = (value) => value === undefined || value === null || String(value).trim() === '';

  const escapeValue = (value) => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

  // --- 値の比較 -----------------------------------------------------------

  // 数値を「符号 有効数字 指数」の文字列にそろえる。Numberに変換すると
  // 16桁以上の値が丸められ、ちがう値を同じと判定するため、文字列のまま扱う。
  const canonicalNumber = (value) => {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(String(value).trim());
    if (!m || (!m[2] && !m[3])) return null;
    const fraction = m[3] || '';
    const digits = (m[2] + fraction).replace(/^0+/, '');
    if (digits === '') return '0';
    const significant = digits.replace(/0+$/, '');
    const exponent = Number(m[4] || 0) - fraction.length + (digits.length - significant.length);
    return `${m[1] === '-' ? '-' : ''}${significant}e${exponent}`;
  };

  const isLoose = (rule) => Boolean(rule.ignoreWidth || rule.ignoreHyphen);

  // 全角/半角、大文字/小文字、空白、ハイフンのちがいをそろえる
  const normalizeText = (value, rule) => {
    let text = String(value);
    if (rule.ignoreWidth) {
      text = text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    }
    if (rule.ignoreHyphen) {
      text = text
        .replace(/[-\u2010-\u2015\u2212\uFF0D]/g, '')
        // 長音記号は、数字にはさまれているときだけハイフンとみなす(「サーバー」は変えない)
        .replace(/([0-9０-９])[ー\uFF70](?=[0-9０-９])/g, '$1');
    }
    return text;
  };

  const sameValue = (type, a, b, rule = {}) => {
    if (isEmpty(a) || isEmpty(b)) return false;
    if (type === 'NUMBER') {
      const x = canonicalNumber(a);
      return x !== null && x === canonicalNumber(b);
    }
    if (type === 'DATETIME') {
      return Date.parse(a) === Date.parse(b);
    }
    if (type === LOOSE_TYPE && isLoose(rule)) {
      const x = normalizeText(a, rule);
      // 「-」だけの値などは、そろえると空になるため、元の値で比べる
      if (x !== '') return x === normalizeText(b, rule);
    }
    return String(a) === String(b);
  };

  const isSameRecordValues = (candidate, record, rule) =>
    rule.fields.every((code) => {
      const c = candidate[code];
      const r = record[code];
      return Boolean(c && r) && sameValue(r.type, c.value, r.value, rule);
    });

  // --- チェックの対象かどうか ---------------------------------------------

  // ready: チェックする / empty: 空の項目がある / invalid: 項目がない、対応していない型
  const inspectRecord = (rule, record) => {
    const fields = rule.fields.map((code) => record[code]);
    if (fields.some((f) => !f || !isSupportedType(f.type))) return 'invalid';
    if (fields.some((f) => isEmpty(f.value))) return 'empty';
    return 'ready';
  };

  // 編集を始めたときの値から、ルールの項目が1つでも変わったか
  const hasChanged = (rule, before, record) =>
    rule.fields.some((code) => {
      const a = before[code];
      const b = record[code];
      if (!a || !b) return true;
      if (isEmpty(a.value) && isEmpty(b.value)) return false;
      // 表記だけの変更も「変更」として扱うため、ルールは渡さない
      return !sameValue(b.type, a.value, b.value);
    });

  // --- クエリ -------------------------------------------------------------

  const toRecordId = (id) => {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid record id: ${id}`);
    return n;
  };

  const condition = (code, field) => {
    const value = `"${escapeValue(field.value)}"`;
    return SUPPORTED_TYPES[field.type] === 'in' ? `${code} in (${value})` : `${code} = ${value}`;
  };

  const withExclude = (conds, excludeId) =>
    excludeId === null || excludeId === undefined || excludeId === ''
      ? conds
      : [...conds, `$id != ${toRecordId(excludeId)}`];

  // すべての項目が一致するレコードを探すクエリ
  const buildExactQuery = (rule, record, excludeId) => {
    const conds = rule.fields.map((code) => condition(code, record[code]));
    return `${withExclude(conds, excludeId).join(' and ')} order by $id asc limit ${PAGE_SIZE}`;
  };

  // 表記のちがいを調べる候補を、新しい順に取り出すクエリ。文字列(1行)以外の項目で絞り込む。
  const buildScanQuery = (rule, record, excludeId, beforeId) => {
    const conds = rule.fields
      .filter((code) => record[code].type !== LOOSE_TYPE)
      .map((code) => condition(code, record[code]));
    if (beforeId) conds.push(`$id < ${toRecordId(beforeId)}`);
    return `${withExclude(conds, excludeId).join(' and ')} order by $id desc limit ${PAGE_SIZE}`.trim();
  };

  const needsScan = (rule, record) =>
    isLoose(rule) && rule.fields.some((code) => record[code].type === LOOSE_TYPE);

  // 重複レコードのIDを返す。なければ null。
  // fetchRecords(query, fields) は、レコードの配列で解決するPromiseを返す関数。
  const findDuplicate = async ({ rule, record, excludeId = null, fetchRecords }) => {
    const fields = ['$id', ...rule.fields];
    const match = (records) => records.find((r) => isSameRecordValues(r, record, rule));

    const exact = match(await fetchRecords(buildExactQuery(rule, record, excludeId), fields));
    if (exact) return exact.$id.value;
    if (!needsScan(rule, record)) return null;

    let beforeId = null;
    for (let scanned = 0; scanned < MAX_SCAN; scanned += PAGE_SIZE) {
      const query = buildScanQuery(rule, record, excludeId, beforeId);
      const records = await fetchRecords(query, fields);
      const hit = match(records);
      if (hit) return hit.$id.value;
      if (records.length < PAGE_SIZE) return null;
      beforeId = records[records.length - 1].$id.value;
    }
    return null;
  };

  // --- 設定 ---------------------------------------------------------------

  const formatMessage = (rule, duplicateId) => {
    const values = { fields: rule.labels.join('・'), id: String(duplicateId) };
    // 項目名に「{id}」が含まれていても置き換えないよう、1回で置換する
    return (isEmpty(rule.message) ? DEFAULT_MESSAGE : rule.message).replace(
      /\{(fields|id)\}/g,
      (_, key) => values[key],
    );
  };

  const isFieldCode = (value) => typeof value === 'string' && value !== '';

  // 保存した文字列をルールの配列に戻す。読めない設定は無視する。
  const parseRules = (raw) => {
    let parsed;
    try {
      parsed = JSON.parse(raw || '[]');
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r) => r && Array.isArray(r.fields) && r.fields.length > 0 && r.fields.every(isFieldCode),
      )
      .map((r) => ({
        fields: r.fields,
        labels:
          Array.isArray(r.labels) && r.labels.length === r.fields.length
            ? r.labels.map(String)
            : r.fields,
        mode: r.mode === 'warn' ? 'warn' : 'block',
        ignoreWidth: r.ignoreWidth === true,
        ignoreHyphen: r.ignoreHyphen === true,
        message: typeof r.message === 'string' ? r.message : '',
      }));
  };

  // 設定画面の入力を確かめ、エラー文の配列を返す(問題がなければ空)
  const validateRules = (rules, availableCodes) => {
    const errors = [];
    if (rules.length === 0) errors.push('ルールを1つ以上追加してください。');
    const seen = new Map();
    rules.forEach((rule, i) => {
      const name = `ルール${i + 1}`;
      if (rule.fields.length === 0 || rule.fields.some((code) => !isFieldCode(code))) {
        errors.push(`${name}: 項目を選んでください。`);
        return;
      }
      if (rule.fields.length > MAX_FIELDS) {
        errors.push(`${name}: 項目は${MAX_FIELDS}個までです。`);
      }
      if (new Set(rule.fields).size !== rule.fields.length) {
        errors.push(`${name}: 同じ項目が2回選ばれています。`);
      }
      const missing = rule.fields.filter((code) => !availableCodes.includes(code));
      if (missing.length > 0) {
        errors.push(
          `${name}: アプリにない項目があります(${missing.join('、')})。選び直してください。`,
        );
      }
      const key = JSON.stringify([...rule.fields].sort());
      if (seen.has(key)) {
        errors.push(`${name}: ルール${seen.get(key)}と同じ組み合わせです。`);
      } else {
        seen.set(key, i + 1);
      }
    });
    if (errors.length === 0 && JSON.stringify(rules).length > MAX_CONFIG_LENGTH) {
      errors.push('設定が長すぎて保存できません。ルールかメッセージを減らしてください。');
    }
    return errors;
  };

  // 設定画面で選べる項目。テーブルの中の項目は、kintoneの返す形では内側に入るため含まれない。
  const selectableFields = (properties) =>
    Object.values(properties)
      .filter((f) => isSupportedType(f.type))
      .map((f) => ({ code: f.code, label: f.label, type: f.type }))
      .sort((a, b) => a.label.localeCompare(b.label, 'ja'));

  return {
    PAGE_SIZE,
    MAX_SCAN,
    MAX_FIELDS,
    DEFAULT_MESSAGE,
    buildExactQuery,
    buildScanQuery,
    canonicalNumber,
    findDuplicate,
    formatMessage,
    hasChanged,
    inspectRecord,
    normalizeText,
    parseRules,
    sameValue,
    selectableFields,
    validateRules,
  };
});
