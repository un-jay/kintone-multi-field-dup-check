/* プラグインの設定画面 */
((PLUGIN_ID) => {
  'use strict';

  const Core = window.DupCheckCore;
  const byId = (id) => document.getElementById(`dupcheck-${id}`);
  const appId = kintone.app.getId();

  let fields = []; // 選べる項目 { code, label, type }
  let rules = []; // 編集中のルール

  // 値は必ずtextContentかプロパティで入れる(innerHTMLは使わない)
  const el = (tag, props = {}, children = []) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };

  const newRule = () => ({
    fields: ['', ''],
    mode: 'block',
    ignoreWidth: false,
    ignoreHyphen: false,
    message: '',
  });

  const labelOf = (code) => {
    const field = fields.find((f) => f.code === code);
    return field ? field.label : code;
  };

  // --- ルール1つ分の表示 --------------------------------------------------

  const fieldSelect = (rule, index, ruleNo) => {
    const current = rule.fields[index];
    const select = el('select', {
      className: 'dupcheck-select',
      ariaLabel: `ルール${ruleNo}の項目${index + 1}`,
    });
    select.append(el('option', { value: '', textContent: '項目を選ぶ' }));
    if (current && !fields.some((f) => f.code === current)) {
      select.append(
        el('option', { value: current, textContent: `${current}(アプリにありません)` }),
      );
    }
    fields.forEach((f) => {
      const text = f.label === f.code ? f.label : `${f.label}(${f.code})`;
      select.append(el('option', { value: f.code, textContent: text }));
    });
    select.value = current;
    select.addEventListener('change', () => {
      rule.fields[index] = select.value;
      render();
    });
    return select;
  };

  const fieldRow = (rule, index, ruleNo) => {
    const remove = el('button', {
      type: 'button',
      className: 'dupcheck-link',
      textContent: '外す',
      disabled: rule.fields.length === 1,
      ariaLabel: `ルール${ruleNo}の項目${index + 1}を外す`,
    });
    remove.addEventListener('click', () => {
      rule.fields.splice(index, 1);
      render();
    });
    return el('div', { className: 'dupcheck-row' }, [fieldSelect(rule, index, ruleNo), remove]);
  };

  const modeRadio = (rule, ruleNo, value, text) => {
    const input = el('input', {
      type: 'radio',
      name: `dupcheck-mode-${ruleNo}`,
      value,
      checked: rule.mode === value,
    });
    input.addEventListener('change', () => {
      rule.mode = value;
    });
    return el('label', { className: 'dupcheck-choice' }, [input, ` ${text}`]);
  };

  const checkbox = (rule, key, text) => {
    const input = el('input', { type: 'checkbox', checked: rule[key], name: key });
    input.addEventListener('change', () => {
      rule[key] = input.checked;
    });
    return el('label', { className: 'dupcheck-choice' }, [input, ` ${text}`]);
  };

  const heading = (text) => el('div', { className: 'dupcheck-label', textContent: text });
  const note = (text) => el('div', { className: 'dupcheck-note', textContent: text });

  const messagePart = (rule, ruleNo) => {
    const preview = note('');
    const update = () => {
      const selected = rule.fields.filter(Boolean).map(labelOf);
      const labels = selected.length > 0 ? selected : ['選んだ項目'];
      preview.textContent = `表示の例: ${Core.formatMessage({ ...rule, labels }, 12)}`;
    };
    const input = el('input', {
      type: 'text',
      className: 'dupcheck-text',
      value: rule.message,
      placeholder: Core.DEFAULT_MESSAGE,
      ariaLabel: `ルール${ruleNo}のメッセージ`,
    });
    input.addEventListener('input', () => {
      rule.message = input.value;
      update();
    });
    update();
    return [
      heading('メッセージ(空なら標準の文)'),
      input,
      note('{fields} は項目名、{id} は見つかったレコードのIDに置き換わります。'),
      preview,
    ];
  };

  const ruleCard = (rule, i) => {
    const ruleNo = i + 1;
    const removeRule = el('button', {
      type: 'button',
      className: 'dupcheck-link',
      textContent: 'このルールを削除',
      ariaLabel: `ルール${ruleNo}を削除`,
    });
    removeRule.addEventListener('click', () => {
      rules.splice(i, 1);
      render();
    });
    const addField = el('button', {
      type: 'button',
      className: 'dupcheck-button',
      textContent: '項目を追加',
      disabled: rule.fields.length >= Core.MAX_FIELDS,
      ariaLabel: `ルール${ruleNo}に項目を追加`,
    });
    addField.addEventListener('click', () => {
      rule.fields.push('');
      render();
    });

    return el('section', { className: 'dupcheck-rule' }, [
      el('div', { className: 'dupcheck-rule-head' }, [
        el('h3', { textContent: `ルール${ruleNo}` }),
        removeRule,
      ]),
      heading(`組み合わせる項目(${Core.MAX_FIELDS}個まで)`),
      ...rule.fields.map((_, index) => fieldRow(rule, index, ruleNo)),
      addField,
      heading('重複があったとき'),
      modeRadio(rule, ruleNo, 'block', '保存を止める'),
      modeRadio(rule, ruleNo, 'warn', '確認を表示し、保存するかを選んでもらう'),
      heading('同じとみなす範囲(文字列(1行)の項目だけ)'),
      checkbox(rule, 'ignoreWidth', '全角と半角、大文字と小文字、空白のちがいを無視する'),
      checkbox(rule, 'ignoreHyphen', 'ハイフンのありなしを無視する'),
      note(
        `これらを選ぶと、保存のたびにレコードを新しい順に${Core.MAX_SCAN.toLocaleString('ja-JP')}件まで読んで比べます。文字列(1行)以外の項目も組み合わせると、読む件数が減ります。`,
      ),
      ...messagePart(rule, ruleNo),
    ]);
  };

  const render = () => {
    byId('rules').replaceChildren(...rules.map(ruleCard));
  };

  const showErrors = (errors) => {
    byId('errors').replaceChildren(...errors.map((text) => el('div', { textContent: text })));
    byId('errors').hidden = errors.length === 0;
  };

  // --- 操作 ---------------------------------------------------------------

  const save = () => {
    const errors = Core.validateRules(
      rules,
      fields.map((f) => f.code),
    );
    showErrors(errors);
    if (errors.length > 0) return;
    const saved = rules.map((rule) => ({
      ...rule,
      message: rule.message.trim(),
      labels: rule.fields.map(labelOf),
    }));
    // 2つ目の引数を省くと、kintoneが保存後にプラグインの一覧へ移動する
    kintone.plugin.app.setConfig({ rules: JSON.stringify(saved) });
  };

  const start = async () => {
    byId('cancel').addEventListener('click', () => {
      window.location.href = `/k/admin/app/${appId}/plugin/`;
    });
    try {
      fields = Core.selectableFields(await kintone.app.getFormFields());
    } catch (e) {
      console.error('[重複チェック]', e);
      byId('status').textContent = '項目を読み込めませんでした。画面を開き直してください。';
      return;
    }
    if (fields.length === 0) {
      byId('status').textContent =
        'このアプリには、組み合わせに使える項目がありません。フォームに項目を追加し、アプリを更新してから開いてください。';
      return;
    }
    const config = kintone.plugin.app.getConfig(PLUGIN_ID) || {};
    rules = Core.parseRules(config.rules);
    if (rules.length === 0) rules.push(newRule());
    byId('status').hidden = true;
    byId('add-rule').disabled = false;
    byId('save').disabled = false;
    byId('add-rule').addEventListener('click', () => {
      rules.push(newRule());
      render();
    });
    byId('save').addEventListener('click', save);
    render();
  };

  start();
})(kintone.$PLUGIN_ID);
