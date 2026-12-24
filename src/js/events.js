/* 保存するときのチェック(PC・モバイル共通) */
((PLUGIN_ID) => {
  'use strict';

  const Core = window.DupCheckCore;
  const config = kintone.plugin.app.getConfig(PLUGIN_ID) || {};
  // 「確認して保存」と答えたあとで別のルールに止められないよう、止めるルールを先に調べる
  const rules = Core.parseRules(config.rules).sort(
    (a, b) => (a.mode === 'block' ? 0 : 1) - (b.mode === 'block' ? 0 : 1),
  );
  if (rules.length === 0) return;

  const CREATE_SUBMIT = ['app.record.create.submit', 'mobile.app.record.create.submit'];
  const EDIT_SHOW = [
    'app.record.edit.show',
    'app.record.index.edit.show',
    'mobile.app.record.edit.show',
  ];
  const EDIT_SUBMIT = [
    'app.record.edit.submit',
    'app.record.index.edit.submit',
    'mobile.app.record.edit.submit',
  ];

  // 編集を始めたときの値(レコードIDごと)
  const originals = new Map();

  const rememberOriginal = (event) => {
    const before = {};
    rules
      .flatMap((rule) => rule.fields)
      .forEach((code) => {
        const field = event.record[code];
        if (field) before[code] = { type: field.type, value: field.value };
      });
    originals.set(String(event.recordId), before);
    return event;
  };

  const confirmSave = async (event, message) => {
    const options = {
      title: '重複の確認',
      body: `${message}\nこのまま保存しますか？`,
      showOkButton: true,
      okButtonText: '保存する',
      showCancelButton: true,
      cancelButtonText: '保存しない',
    };
    const result = event.type.startsWith('mobile.')
      ? await kintone.mobile.showConfirmBottomSheet(options)
      : await kintone.showConfirmDialog(options);
    return result === 'OK';
  };

  const check = async (event, recordId) => {
    const fetchRecords = async (query, fields) => {
      const url = kintone.api.url('/k/v1/records.json', true);
      const resp = await kintone.api(url, 'GET', { app: event.appId, query, fields });
      return resp.records;
    };
    const before = recordId === null ? undefined : originals.get(String(recordId));

    for (const rule of rules) {
      const state = Core.inspectRecord(rule, event.record);
      if (state === 'invalid') {
        console.warn(
          '[重複チェック] 項目が見つからないため、このルールは確認していません:',
          rule.fields,
        );
      }
      if (state !== 'ready') continue;
      if (before && !Core.hasChanged(rule, before, event.record)) continue;

      let message;
      try {
        const id = await Core.findDuplicate({
          rule,
          record: event.record,
          excludeId: recordId,
          fetchRecords,
        });
        if (id === null) continue;
        message = Core.formatMessage(rule, id);
      } catch (e) {
        console.error('[重複チェック]', e);
        message = `「${rule.labels.join('・')}」の重複を確認できませんでした。時間をおいて、もう一度保存してください。`;
      }

      if (rule.mode === 'warn') {
        if (await confirmSave(event, message)) continue;
        event.error = `保存しませんでした。${message}`;
      } else {
        event.error = `保存できません。${message}`;
      }
      return event;
    }
    return event;
  };

  // 予想していないエラーが起きたときは、確認していないまま保存されないように止める
  const guard = async (event, recordId) => {
    try {
      return await check(event, recordId);
    } catch (e) {
      console.error('[重複チェック]', e);
      event.error =
        '重複チェックでエラーが起きたため、保存を止めました。アプリの管理者に連絡してください。';
      return event;
    }
  };

  kintone.events.on(EDIT_SHOW, rememberOriginal);
  kintone.events.on(CREATE_SUBMIT, (event) => guard(event, null));
  kintone.events.on(EDIT_SUBMIT, (event) => guard(event, event.recordId));
})(kintone.$PLUGIN_ID);
