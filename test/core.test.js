'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Core = require('../src/js/core.js');
const { search } = require('./fake-kintone.js');

const text = (value) => ({ type: 'SINGLE_LINE_TEXT', value });
const ruleOf = (fields, extra = {}) => ({
  fields,
  labels: fields,
  mode: 'block',
  message: '',
  ...extra,
});
const withId = (id, record) => ({ $id: { type: '__ID__', value: String(id) }, ...record });

describe('値の比較', () => {
  test('数値は書き方がちがっても同じ値なら一致する', () => {
    for (const [a, b] of [
      ['1000', '1000.0'],
      ['1000', '1e3'],
      ['0.10', '.1'],
      ['-5', '-5.00'],
      ['+7', '007'],
      ['0', '-0.0'],
    ]) {
      assert.equal(Core.sameValue('NUMBER', a, b), true, `${a} と ${b}`);
    }
    for (const [a, b] of [
      ['1', '-1'],
      ['10', '1'],
      ['0.1', '0.01'],
    ]) {
      assert.equal(Core.sameValue('NUMBER', a, b), false, `${a} と ${b}`);
    }
  });

  test('16桁以上の数値も丸めずに区別する', () => {
    assert.equal(Number('12345678901234567890'), Number('12345678901234567891'));
    assert.equal(Core.sameValue('NUMBER', '12345678901234567890', '12345678901234567891'), false);
  });

  test('数値として読めない値は一致しない', () => {
    assert.equal(Core.sameValue('NUMBER', 'abc', 'abc'), false);
    assert.equal(Core.canonicalNumber('.'), null);
  });

  test('日時は時差の書き方がちがっても同じ時刻なら一致する', () => {
    assert.equal(
      Core.sameValue('DATETIME', '2026-12-24T09:00:00+09:00', '2026-12-24T00:00:00Z'),
      true,
    );
  });

  test('空の値どうしは重複とみなさない', () => {
    for (const v of ['', null, undefined, ' ', '　']) {
      assert.equal(Core.sameValue('SINGLE_LINE_TEXT', v, v), false);
    }
  });

  test('設定しなければ、表記のちがいは別の値になる', () => {
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', 'ＡＢＣ', 'ABC'), false);
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', '03-1234-5678', '0312345678'), false);
  });

  test('全角/半角、大文字/小文字、空白のちがいを無視できる', () => {
    const rule = { ignoreWidth: true };
    for (const [a, b] of [
      ['ＡＢＣ商事', 'abc商事'],
      ['ｶﾞｽﾃｽﾄ', 'ガステスト'],
      ['サンプル　商店', 'サンプル商店'],
    ]) {
      assert.equal(Core.sameValue('SINGLE_LINE_TEXT', a, b, rule), true, `${a} と ${b}`);
    }
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', '03-1234', '031234', rule), false);
  });

  test('ハイフンのありなしを無視できる', () => {
    const rule = { ignoreHyphen: true };
    for (const v of [
      '03-1234-5678',
      '03－1234－5678',
      '03‐1234‐5678',
      '03−1234−5678',
      '03ー1234ー5678',
    ]) {
      assert.equal(Core.sameValue('SINGLE_LINE_TEXT', v, '0312345678', rule), true, v);
    }
  });

  test('長音記号は、数字にはさまれていなければ残す', () => {
    const rule = { ignoreWidth: true, ignoreHyphen: true };
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', 'サーバー', 'サバ', rule), false);
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', 'ｻｰﾊﾞｰ', 'サーバー', rule), true);
  });

  test('そろえると空になる値は、元の値で比べる', () => {
    const rule = { ignoreHyphen: true };
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', '-', '-', rule), true);
    assert.equal(Core.sameValue('SINGLE_LINE_TEXT', '-', '--', rule), false);
  });

  test('表記のちがいを無視する設定は、文字列(1行)以外には効かない', () => {
    const rule = { ignoreWidth: true };
    assert.equal(
      Core.sameValue('LINK', 'https://example.com/A', 'https://example.com/a', rule),
      false,
    );
  });
});

describe('クエリ', () => {
  const record = {
    会社名: text('サンプル"1"\\'),
    区分: { type: 'DROP_DOWN', value: '新規' },
    金額: { type: 'NUMBER', value: '1000' },
  };

  test('型に合う演算子を使い、「"」と「\\」をエスケープする', () => {
    assert.equal(
      Core.buildExactQuery(ruleOf(['会社名', '区分', '金額']), record, null),
      '会社名 = "サンプル\\"1\\"\\\\" and 区分 in ("新規") and 金額 = "1000" order by $id asc limit 500',
    );
  });

  test('編集中のレコード自身を除く', () => {
    assert.match(Core.buildExactQuery(ruleOf(['区分']), record, '12'), / and \$id != 12 order by/);
  });

  test('整数でないIDはクエリに入れない', () => {
    assert.throws(
      () => Core.buildExactQuery(ruleOf(['区分']), record, '1 or $id > 0'),
      /invalid record id/,
    );
  });

  test('表記のちがいを調べるクエリは、文字列(1行)以外の項目だけで絞り込む', () => {
    const rule = ruleOf(['会社名', '区分'], { ignoreWidth: true });
    assert.equal(
      Core.buildScanQuery(rule, record, 12, 900),
      '区分 in ("新規") and $id < 900 and $id != 12 order by $id desc limit 500',
    );
    assert.equal(
      Core.buildScanQuery(ruleOf(['会社名']), record, null, null),
      'order by $id desc limit 500',
    );
  });
});

describe('重複を探す', () => {
  const run = async (records, rule, record, excludeId) => {
    const queries = [];
    const id = await Core.findDuplicate({
      rule,
      record,
      excludeId,
      fetchRecords: async (query) => {
        queries.push(query);
        return search(records, query);
      },
    });
    return { id, count: queries.length };
  };
  const customer = (name, tel) => ({ 会社名: text(name), 電話番号: text(tel) });
  const rule = ruleOf(['会社名', '電話番号']);

  test('すべての項目が一致したときだけ見つける', async () => {
    const records = [withId(1, customer('A社', '111')), withId(2, customer('B社', '222'))];
    assert.deepEqual(await run(records, rule, customer('B社', '222')), { id: '2', count: 1 });
    assert.deepEqual(await run(records, rule, customer('A社', '222')), { id: null, count: 1 });
  });

  test('編集中のレコード自身は重複にしない', async () => {
    const records = [withId(1, customer('A社', '111'))];
    assert.equal((await run(records, rule, customer('A社', '111'), 1)).id, null);
  });

  test('検索が大文字と小文字を区別せずに返しても、値を比べ直して除く', async () => {
    const id = await Core.findDuplicate({
      rule: ruleOf(['会社名']),
      record: { 会社名: text('ABC') },
      fetchRecords: async () => [withId(5, { 会社名: text('abc') })],
    });
    assert.equal(id, null);
  });

  test('表記のちがいを無視すると、書き方がちがうレコードも見つける', async () => {
    const records = [withId(3, customer('ＡＢＣ商事', '03-1234-5678'))];
    const loose = { ...rule, ignoreWidth: true, ignoreHyphen: true };
    assert.equal((await run(records, loose, customer('abc商事', '0312345678'))).id, '3');
    assert.equal((await run(records, rule, customer('abc商事', '0312345678'))).id, null);
  });

  test('500件を超えても続きを読み、最後まで読んだら終わる', async () => {
    const records = Array.from({ length: 1200 }, (_, i) =>
      withId(i + 1, customer(`会社${i + 1}`, '1')),
    );
    records[0] = withId(1, customer('ＡＢＣ', '1'));
    const loose = { ...rule, ignoreWidth: true };
    assert.deepEqual(await run(records, loose, customer('abc', '1')), { id: '1', count: 4 });
    assert.deepEqual(await run(records, loose, customer('xyz', '1')), { id: null, count: 4 });
  });

  test('表記のちがいは新しい5,000件まで調べ、まったく同じ値は全件から見つける', async () => {
    const records = Array.from({ length: 5600 }, (_, i) =>
      withId(i + 1, customer(`会社${i + 1}`, '1')),
    );
    records[0] = withId(1, customer('ＡＢＣ', '1'));
    const loose = { ...rule, ignoreWidth: true };
    assert.deepEqual(await run(records, loose, customer('abc', '1')), { id: null, count: 11 });
    assert.deepEqual(await run(records, loose, customer('ＡＢＣ', '1')), { id: '1', count: 1 });
  });
});

describe('設定', () => {
  test('読めない設定は無視する', () => {
    for (const raw of [
      undefined,
      '',
      '{',
      'null',
      '{}',
      '[null]',
      '[{"fields":[]}]',
      '[{"fields":["a",""]}]',
    ]) {
      assert.deepEqual(Core.parseRules(raw), [], String(raw));
    }
  });

  test('足りない値は標準の値で補う', () => {
    assert.deepEqual(Core.parseRules('[{"fields":["a"],"labels":["x","y"],"mode":"?"}]'), [
      {
        fields: ['a'],
        labels: ['a'],
        mode: 'block',
        ignoreWidth: false,
        ignoreHyphen: false,
        message: '',
      },
    ]);
  });

  test('入力のまちがいを知らせる', () => {
    const codes = ['a', 'b', 'c', 'd', 'e', 'f'];
    const errors = (...rules) =>
      Core.validateRules(
        rules.map((f) => ruleOf(f)),
        codes,
      ).join('\n');
    assert.equal(errors(['a', 'b']), '');
    assert.match(errors(), /1つ以上/);
    assert.match(errors(['a', '']), /ルール1: 項目を選んで/);
    assert.match(errors(['a', 'a']), /2回/);
    assert.match(errors(['a', 'z']), /アプリにない項目があります\(z\)/);
    assert.match(errors(['a', 'b'], ['b', 'a']), /ルール2: ルール1と同じ/);
    assert.match(errors(codes), /5個まで/);
  });

  test('1つの値に入る65,535文字を超えたら保存させない', () => {
    const rules = [ruleOf(['a'], { message: 'あ'.repeat(65535) })];
    assert.match(Core.validateRules(rules, ['a']).join(), /長すぎ/);
  });

  test('対応する項目だけを選べる', () => {
    const properties = {
      a: { type: 'SINGLE_LINE_TEXT', code: 'a', label: '会社名' },
      b: {
        type: 'SUBTABLE',
        code: 'b',
        label: '明細',
        fields: { c: { type: 'NUMBER', code: 'c', label: '数量' } },
      },
      d: { type: 'CALC', code: 'd', label: '合計' },
      e: { type: 'CHECK_BOX', code: 'e', label: '種類' },
    };
    assert.deepEqual(
      Core.selectableFields(properties).map((f) => f.code),
      ['a'],
    );
  });

  test('メッセージの{fields}と{id}を置き換える', () => {
    const rule = { ...ruleOf(['a', 'b']), labels: ['会社名', '{id}'] };
    assert.equal(
      Core.formatMessage(rule, 5),
      '「会社名・{id}」が同じレコードがあります(レコードID: 5)。',
    );
    assert.equal(Core.formatMessage({ ...rule, message: '$& {id}番と{id}番' }, 5), '$& 5番と5番');
  });
});
