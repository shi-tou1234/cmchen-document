'use strict';

const endpoint = 'http://127.0.0.1:8989/deepl';

function validTexts(texts) {
  return Array.isArray(texts) && texts.length > 0 && texts.length <= 12 &&
    texts.every((text) => typeof text === 'string' && text.trim()) &&
    texts.reduce((size, text) => size + text.length, 0) <= 12000;
}

async function translateEnglish(texts, { url = endpoint, timeout = 45000, token, signal } = {}) {
  if (!validTexts(texts)) {
    return { error: '翻译文本为空或过长，请缩小选区后重试。' };
  }

  try {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({ text: texts, source_lang: 'EN', target_lang: 'ZH' }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    if (!response.ok) {
      return { error: '翻译服务返回错误（HTTP ' + response.status + '），请检查 MTranServer 的英译中模型。' };
    }
    const { translations } = await response.json();
    if (Array.isArray(translations) && translations.length === texts.length &&
        translations.every((item) => typeof item?.text === 'string' && item.text.trim())) {
      return { translations: translations.map((item) => item.text) };
    }
    return { error: '翻译服务返回的译文不完整。' };
  } catch (error) {
    if (error.name === 'TimeoutError') return { error: '翻译超时，请确认模型已就绪后重试。' };
    if (error instanceof SyntaxError) return { error: '翻译服务返回了无法读取的结果。' };
    return { unavailable: true, error: '无法连接本机翻译服务。' };
  }
}

const numbers = (s) => (s.normalize('NFKC').replace(/−/g, '-').match(/[+-]?\d+(?:\.\d+)?/g) || []).sort().join('|');
const identifiers = (s) => s.match(/\b(?:[A-Z]{2,}[A-Z0-9_-]*\d[A-Z0-9_-]*|VIN|VOUT|VCC|GND|PGND|UVLO|MOSFET|PWM|PFM)\b/g) || [];
const glossary = [
  [/\bundervoltage lockout\b|\bunder-voltage lockout\b/i, /欠压锁(?:闭|定)|低电压锁(?:定|闭)|欠电压锁定|欠压闭锁/g, '欠压锁定'],
  [/\bcycle[- ]by[- ]cycle\b/i, /周期(?:到|至)周期|循环逐循环|循环到循环|周期接周期|逐循环/g, '逐周期'],
  [/\bcycle[- ]by[- ]cycle current limit(?:ing)?\b/i, /(?:循环式?|周期)电流限(?:制|流|值)|逐周期(?:电流限(?:制|流|值)|限流)/g, '逐周期限流'],
  [/\bbuck converter\b/i, /降压转换器|巴克(?:转换器|变换器)|降压变流器|调值转换器/g, '降压变换器'],
  [/\bsynchronous step[- ]down converter\b/i, /同步(?:下下|下行|步下|逐步降压|降压|步进降压)(?:转换器?|变换器|转化器)/g, '同步降压变换器'],
  [/\bsoft[- ]start\b/i, /软启动|软起动/g, '软启动'],
  [/\bconstant on[- ]time\b/i, /恒定开(?:启|通)时间|固定开启时间/g, '恒定导通时间'],
  [/\bexposed pad\b/i, /曝光板|暴露(?:的)?焊盘|裸露垫/g, '裸露焊盘'],
  [/\bline and load variation\b/i, /在线下和负载变化下|线路和负荷变动/g, '在输入电压和负载变化时'],
  [/\bvalley detection\b/i, /谷检测|谷底检测/g, '谷值检测'],
  [/\bunder voltage protection\b|\bundervoltage protection\b/i, /输出电压防护(?=[(（]UVP)|低电压保护/g, '输出欠压保护'],
];

function checkedTranslations(texts, reply) {
  return texts.map((source, index) => {
    let target = reply?.translations?.[index];
    if (typeof target !== 'string' || !/\p{Script=Han}/u.test(target) ||
        numbers(source) !== numbers(target) || identifiers(source).some((id) => !target.includes(id))) return null;
    for (const [term, variants, standard] of glossary) {
      if (term.test(source)) target = target.replace(variants, standard);
    }
    return target;
  });
}

async function fastestTranslation(texts, mtran, argos, fallbackDelay = 60) {
  if (!validTexts(texts)) return { error: '翻译文本为空或过长。' };
  const controller = new AbortController();
  let emptyReply;
  let retryTimer;
  const attempt = async (engine, run) => {
    const reply = await run();
    if (reply?.translations?.length !== texts.length) throw new Error(reply?.error || '引擎未返回译文');
    const translations = checkedTranslations(texts, reply);
    if (translations.some(Boolean)) return { translations, engine };
    if (!emptyReply) emptyReply = { translations, engine };
    throw new Error('译文缺少文字或数值发生变化');
  };
  const fast = attempt('MTranServer', () => mtran(controller.signal));
  let timer;
  const hedge = new Promise((resolve) => { timer = setTimeout(resolve, fallbackDelay); });
  const fallback = Promise.race([hedge, fast.catch(() => {})]).then(() => {
    if (controller.signal.aborted) return null;
    return attempt('Argos', argos);
  });
  const skipped = fast.then(() => new Promise(() => {}), (error) => {
    if (!emptyReply) throw error;
    // Give a warm fallback a chance without blocking the entire read queue
    // on model setup for a block whose source already remains visible.
    return new Promise((resolve) => { retryTimer = setTimeout(() => resolve(emptyReply), 220); });
  });
  try { return await Promise.any([fast, fallback, skipped]); }
  catch (_) {
    if (emptyReply) return emptyReply;
    return { error: '本批译文未通过文字或数值校验，请重试。' };
  } finally {
    controller.abort();
    clearTimeout(timer);
    clearTimeout(retryTimer);
  }
}

module.exports = { translateEnglish, fastestTranslation };
