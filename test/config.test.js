'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const Core = require('../src/js/core.js');
const { createFakeKintone } = require('./fake-kintone.js');

const read = (file) => fs.readFileSync(path.join(__dirname, '../src', file), 'utf8');
const field = (code, label, type = 'SINGLE_LINE_TEXT') => ({ code, label, type });
const properties = {
  company: field('company', '会社名'),
  tel: field('tel', '電話番号'),
  total: field('total', '合計', 'CALC'),
};

const open = async (config = {}, options = {}) => {
  const fake = createFakeKintone({ config, properties, ...options });
  const { window } = new JSDOM(read('html/config.html'), { runScripts: 'outside-only' });
  window.kintone = fake.kintone;
  window.console.error = () => {};
  Object.assign(fake.kintone.app, options.app);
  window.DupCheckCore = Core;
  window.eval(read('js/config.js'));
  await new Promise((resolve) => setImmediate(resolve));
  const { document } = window;
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const click = (label) =>
    $$('button')
      .find((b) => b.textContent.trim() === label || b.ariaLabel === label)
      .click();
  const choose = (index, value) => {
    const select = $$('select')[index];
    select.value = value;
    select.dispatchEvent(new window.Event('change'));
  };
  const check = (selector) => {
    document.querySelector(selector).click();
  };
  const type = (value) => {
    const input = document.querySelector('.dupcheck-text');
    input.value = value;
    input.dispatchEvent(new window.Event('input'));
  };
  const errors = () => document.getElementById('dupcheck-errors').textContent;
  return { ...fake, document, $$, click, choose, check, type, errors };
};

describe('設定画面', () => {
  test('対応する項目だけを選択肢に出す', async () => {
    const { $$ } = await open();
    const options = [...$$('select')[0].options].map((o) => o.textContent);
    assert.deepEqual(options, ['項目を選ぶ', '会社名(company)', '電話番号(tel)']);
  });

  test('表示の例は、項目を選ぶ前も選んだあとも項目名の部分が空にならない', async () => {
    const page = await open();
    const example = () =>
      page.$$('div, p').find((e) => /^表示の例: /.test(e.textContent)).textContent;
    assert.match(example(), /「選んだ項目」/);
    page.choose(0, 'company');
    page.choose(1, 'tel');
    assert.match(example(), /「会社名・電話番号」/);
  });

  test('選んだ内容を保存し、開き直すと同じ内容を表示する', async () => {
    const page = await open();
    page.choose(0, 'company');
    page.choose(1, 'tel');
    page.check('input[value=warn]');
    page.check('input[name=ignoreHyphen]');
    page.type('登録済みです(ID {id})');
    page.click('保存する');
    assert.equal(page.errors(), '');
    assert.deepEqual(Core.parseRules(page.calls.saved[0].rules), [
      {
        fields: ['company', 'tel'],
        labels: ['会社名', '電話番号'],
        mode: 'warn',
        ignoreWidth: false,
        ignoreHyphen: true,
        message: '登録済みです(ID {id})',
      },
    ]);

    const again = await open(page.calls.saved[0]);
    assert.deepEqual(
      again.$$('select').map((s) => s.value),
      ['company', 'tel'],
    );
    assert.equal(again.document.querySelector('input[value=warn]').checked, true);
    assert.equal(again.document.querySelector('input[name=ignoreHyphen]').checked, true);
    assert.equal(again.document.querySelector('.dupcheck-text').value, '登録済みです(ID {id})');
  });

  test('項目を選んでいなければ保存しない', async () => {
    const page = await open();
    page.choose(0, 'company');
    page.click('保存する');
    assert.match(page.errors(), /ルール1: 項目を選んでください/);
    assert.equal(page.calls.saved.length, 0);
    page.click('ルール1の項目2を外す');
    page.click('保存する');
    assert.equal(page.calls.saved.length, 1);
  });

  test('ルールと項目を増やしたり減らしたりできる', async () => {
    const page = await open();
    page.click('ルールを追加');
    page.click('ルール2に項目を追加');
    assert.equal(page.$$('section').length, 2);
    assert.equal(page.$$('select').length, 5);
    page.click('ルール1を削除');
    assert.equal(page.$$('select').length, 3);
  });

  test('アプリからなくなった項目を示し、そのままでは保存しない', async () => {
    const page = await open({ rules: '[{"fields":["company","old"]}]' });
    assert.equal(page.$$('select')[1].selectedOptions[0].textContent, 'old(アプリにありません)');
    page.click('保存する');
    assert.match(page.errors(), /old/);
  });

  test('項目名にHTMLが含まれていても、文字として表示する', async () => {
    const label = '<img src=x onerror=alert(1)>';
    const page = await open(
      { rules: '[{"fields":["x"]}]' },
      { properties: { x: field('x', label) } },
    );
    assert.equal(page.$$('img').length, 0);
    assert.match(page.document.body.textContent, /<img src=x onerror=alert\(1\)>/);
  });

  test('項目を読み込めないときは保存できないようにする', async () => {
    const app = {
      getFormFields: async () => {
        throw new Error('failed');
      },
    };
    const page = await open({}, { app });
    assert.match(
      page.document.getElementById('dupcheck-status').textContent,
      /読み込めませんでした/,
    );
    assert.equal(page.document.getElementById('dupcheck-save').disabled, true);
  });
});
