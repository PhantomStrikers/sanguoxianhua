'use strict';

/**
 * 推送渠道公共实现，供 notify-answer.js / notify-code.js 共用。
 *
 * 环境变量（配了哪个用哪个，配多个就都推）：
 *   SERVERCHAN_KEY                Server酱·Turbo（sct.ftqq.com，微信直接收，免费 5 条/天，推荐）
 *   PUSHPLUS_TOKEN                pushplus.plus（微信直接收，但需付费实名才能发送）
 *   WXPUSHER_SPT                  WxPusher 极简推送（只投递到 WxPusher App，不进微信）
 *   WXPUSHER_TOKEN + WXPUSHER_UID WxPusher 应用模式
 *   WECOM_WEBHOOK                 企业微信群机器人
 */

const TIMEOUT_MS = 15000;

/** 解析响应；不是 JSON 时把 HTTP 状态和响应片段带进错误，方便排错 */
async function readJson(res, name) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} 返回非 JSON（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
}

async function pushPushPlus(title, body) {
  const res = await fetch('https://www.pushplus.plus/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: process.env.PUSHPLUS_TOKEN,
      title,
      content: body,
      template: 'txt',
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await readJson(res, 'PushPlus');
  if (j.code !== 200) throw new Error(`PushPlus 失败: ${JSON.stringify(j)}`);
  return 'PushPlus';
}

/**
 * SPT 用 POST simple-push，而不是 GET /{spt}/{content}。
 * 原因：GET 版把正文塞进 URL path，内容里的 "https://..." 会被编码成 %2F，
 * Tomcat 直接回 400 Bad Request，带链接的消息必然发不出去。
 */
async function pushWxPusherSpt(title, body) {
  const res = await fetch('https://wxpusher.zjiecode.com/api/send/message/simple-push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spt: process.env.WXPUSHER_SPT,
      content: `${title}\n${body}`,
      summary: title,
      contentType: 1,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await readJson(res, 'WxPusher SPT');
  if (j.code !== 1000) throw new Error(`WxPusher SPT 失败: ${JSON.stringify(j)}`);
  return 'WxPusher(SPT)';
}

async function pushWxPusher(title, body) {
  const res = await fetch('https://wxpusher.zjiecode.com/api/send/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      appToken: process.env.WXPUSHER_TOKEN,
      content: body,
      summary: title,
      contentType: 1,
      uids: [process.env.WXPUSHER_UID],
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await readJson(res, 'WxPusher');
  if (j.code !== 1000) throw new Error(`WxPusher 失败: ${JSON.stringify(j)}`);
  return 'WxPusher';
}

async function pushServerChan(title, body) {
  const key = process.env.SERVERCHAN_KEY;
  // SCT 开头 = Server酱 Turbo，消息进微信；sctp 开头 = Server酱³，消息进独立 App，且端点不同
  const url = key.startsWith('sctp')
    ? `https://${key.slice(4).split('t')[0]}.push.ft07.com/send/${encodeURIComponent(key)}.send`
    : `https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title, desp: body }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await readJson(res, 'Server酱');
  if (j.code !== 0) throw new Error(`Server酱 失败: ${JSON.stringify(j)}`);
  return 'Server酱';
}

async function pushWecom(title, body) {
  const res = await fetch(process.env.WECOM_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msgtype: 'text', text: { content: `${title}\n${body}` } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const j = await readJson(res, '企业微信');
  if (j.errcode !== 0) throw new Error(`企业微信 失败: ${JSON.stringify(j)}`);
  return '企业微信';
}

function configuredChannels() {
  const list = [];
  if (process.env.SERVERCHAN_KEY) list.push(pushServerChan);
  if (process.env.PUSHPLUS_TOKEN) list.push(pushPushPlus);
  if (process.env.WXPUSHER_SPT) list.push(pushWxPusherSpt);
  else if (process.env.WXPUSHER_TOKEN && process.env.WXPUSHER_UID) list.push(pushWxPusher);
  if (process.env.WECOM_WEBHOOK) list.push(pushWecom);
  return list;
}

async function send(title, body) {
  const channels = configuredChannels();
  if (channels.length === 0) {
    throw new Error(
      '没有配置推送渠道：请设置 SERVERCHAN_KEY / PUSHPLUS_TOKEN / ' +
        'WXPUSHER_SPT / WXPUSHER_TOKEN+WXPUSHER_UID / WECOM_WEBHOOK 之一'
    );
  }
  for (const ch of channels) {
    const name = await ch(title, body);
    console.log(`[INFO] 已通过 ${name} 推送：${title}`);
  }
}

module.exports = { send, configuredChannels };
