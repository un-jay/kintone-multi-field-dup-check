'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Core = require('../src/js/core.js');
const { createFakeKintone } = require('./fake-kintone.js');

const source = fs.readFileSync(path.join(__dirname, '../src/js/events.js'), 'utf8');

const text = (value) => ({ type: 'SINGLE_LINE_TEXT', value });
const customer = (name, tel, memo = '') => ({
  会社名: text(name),
  電話番号: text(tel),
  メモ: text(memo),
});
const saved = [
  { $id: { value: '1' }, ...customer('A社', '111') },
  { $id: { value: '2' }, ...customer('A社', '111') },
  { $id: { value: '3' }, ...customer('B社', '222') },
];
const rule = {
  fields: ['会社名', '電話番号'],
  labels: ['会社名', '電話番号'],
  mode: 'block',
  message: '',
};

const setup = (rules, options = {}) => {
  const fake = createFakeKintone({
    config: { rules: JSON.stringify(rules) },
    records: saved,
    ...options,
  });
  const quiet = { warn: () => {}, error: () => {} };
  vm.runInNewContext(source, {
    window: { DupCheckCore: Core },
    kintone: fake.kintone,
    console: quiet,
  });
  return fake;
};

describe('追加するとき', () => {
  for (const type of ['app.record.create.submit', 'mobile.app.record.create.submit']) {
    test(`重複があれば保存を止める: ${type}`, async () => {
      const { fire } = setup([rule]);
      const event = await fire(type, { record: customer('B社', '222') });
      assert.equal(
        event.error,
        '保存できません。「会社名・電話番号」が同じレコードがあります(レコードID: 3)。',
      );
    });
  }

  test('重複がなければそのまま保存する', async () => {
    const { fire, calls } = setup([rule]);
    const event = await fire('app.record.create.submit', { record: customer('B社', '999') });
    assert.equal(event.error, undefined);
    assert.equal(calls.api[0].params.app, 7);
    assert.equal(calls.api[0].method, 'GET');
  });

  test('空の項目があれば確認しない(未入力はundefinedで渡される)', async () => {
    const { fire, calls } = setup([rule]);
    const event = await fire('app.record.create.submit', { record: customer('B社', undefined) });
    assert.equal(event.error, undefined);
    assert.equal(calls.api.length, 0);
  });

  test('項目がなくなっていたら、そのルールだけを飛ばす', async () => {
    const { fire } = setup([{ ...rule, fields: ['会社名', '削除済み'] }, rule]);
    const event = await fire('app.record.create.submit', { record: customer('B社', '222') });
    assert.match(event.error, /レコードID: 3/);
  });
});

describe('編集するとき', () => {
  const edit = async (fake, prefix, id, before, after) => {
    await fake.fire(`${prefix}.edit.show`, { recordId: id, record: before });
    return fake.fire(`${prefix}.edit.submit`, { recordId: id, record: after });
  };

  for (const prefix of ['app.record', 'app.record.index', 'mobile.app.record']) {
    test(`値を変えて重複したら保存を止める: ${prefix}`, async () => {
      const event = await edit(
        setup([rule]),
        prefix,
        3,
        customer('B社', '222'),
        customer('A社', '111'),
      );
      assert.match(event.error, /レコードID: 1/);
    });
  }

  test('すでに重複しているレコードでも、ほかの項目だけの編集は止めない', async () => {
    const fake = setup([rule]);
    const event = await edit(
      fake,
      'app.record',
      2,
      customer('A社', '111'),
      customer('A社', '111', '追記'),
    );
    assert.equal(event.error, undefined);
    assert.equal(fake.calls.api.length, 0);
  });

  test('止められたあと、値を戻さずにもう一度保存しても止める', async () => {
    const fake = setup([rule]);
    const after = customer('A社', '111');
    await edit(fake, 'app.record', 3, customer('B社', '222'), after);
    const event = await fake.fire('app.record.edit.submit', { recordId: 3, record: after });
    assert.match(event.error, /レコードID: 1/);
  });

  test('自分自身は重複にしない', async () => {
    const { fire } = setup([rule]);
    const event = await fire('app.record.edit.submit', {
      recordId: 3,
      record: customer('B社', '222'),
    });
    assert.equal(event.error, undefined);
  });
});

describe('確認を表示するルール', () => {
  const warn = { ...rule, mode: 'warn' };
  const record = customer('B社', '222');

  test('「保存する」なら保存し、「保存しない」や閉じるなら止める', async () => {
    for (const [answer, stopped] of [
      ['OK', false],
      ['CANCEL', true],
      ['CLOSE', true],
    ]) {
      const { fire, calls } = setup([warn], { answer });
      const event = await fire('app.record.create.submit', { record });
      assert.equal(Boolean(event.error), stopped, answer);
      assert.equal(calls.dialogs.length, 1);
    }
  });

  test('モバイルではボトムシートを使う', async () => {
    const { fire, calls } = setup([warn]);
    await fire('mobile.app.record.create.submit', { record });
    assert.equal(calls.sheets.length, 1);
    assert.equal(calls.dialogs.length, 0);
  });

  test('保存を止めるルールを先に調べ、止めるときは確認を出さない', async () => {
    const { fire, calls } = setup([{ ...warn, fields: ['会社名'], labels: ['会社名'] }, rule]);
    const event = await fire('app.record.create.submit', { record });
    assert.match(event.error, /^保存できません/);
    assert.equal(calls.dialogs.length, 0);
  });
});

describe('エラーが起きたとき', () => {
  const record = customer('Z社', '999');

  test('検索に失敗したら、止めるルールでは保存を止める', async () => {
    const { fire, kintone } = setup([rule]);
    kintone.failApi = true;
    assert.match(
      (await fire('app.record.create.submit', { record })).error,
      /確認できませんでした/,
    );
  });

  test('検索に失敗したら、確認するルールでは保存するかを選んでもらう', async () => {
    const { fire, kintone, calls } = setup([{ ...rule, mode: 'warn' }]);
    kintone.failApi = true;
    assert.equal((await fire('app.record.create.submit', { record })).error, undefined);
    assert.match(calls.dialogs[0].body, /確認できませんでした/);
  });

  test('確認の表示に失敗したら保存を止める', async () => {
    const { fire, kintone } = setup([{ ...rule, mode: 'warn' }]);
    kintone.showConfirmDialog = undefined;
    const event = await fire('app.record.create.submit', { record: customer('B社', '222') });
    assert.match(event.error, /保存を止めました/);
  });
});

test('ルールがなければイベントを登録しない', () => {
  assert.deepEqual(setup([]).handlers, {});
});
