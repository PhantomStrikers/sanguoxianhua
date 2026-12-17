#!/usr/bin/env node
'use strict';

/**
 * 每日提醒总入口：随 Daily Sanguosha Task 的定时点（06:11/09:11/11:11/13:11
 * 北京时间）运行；每个自然日只会成功执行一次，先推答案，再查激活码。
 *
 * - 一天一次：.state/notify.json 记录当天是否已完整跑完，后续定时点直接跳过
 * - 答题：抓取并推送当天答案；.state/answer.json 记录已推日期，手动重跑不会重复
 * - 激活码：拉取第一页，只有 id 大于 .state/activation.json 里的 lastId 才推送
 *
 * 用法：
 *   node notify.js             正常跑
 *   node notify.js --dry-run   只打印，不推送、不写状态
 *   node notify.js --force     无视 06:00 时间闸门和当天已完成标记（手动测试用）
 */

const fs = require('fs');
const path = require('path');
const code = require('./notify-code');
const answer = require('./notify-answer');

const STATE_DIR = path.join(__dirname, '.state');
const ANSWER_STATE = path.join(STATE_DIR, 'answer.json');
const NOTIFY_STATE = path.join(STATE_DIR, 'notify.json');
const ANSWER_HOUR = 6; // 北京时间

/** 北京时间日期与小时（UTC+8，无夏令时） */
function cstNow(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600 * 1000);
  return { date: t.toISOString().slice(0, 10), hour: t.getUTCHours() };
}

function readAnswerDate() {
  let raw;
  try {
    raw = fs.readFileSync(ANSWER_STATE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, '')).date || null;
  } catch {
    throw new Error(`状态文件损坏，请检查 ${ANSWER_STATE}`);
  }
}

function writeAnswerDate(date) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(
    ANSWER_STATE,
    JSON.stringify({ date, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8'
  );
}

function readNotifyDate() {
  let raw;
  try {
    raw = fs.readFileSync(NOTIFY_STATE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  try {
    return JSON.parse(raw.replace(/^\uFEFF/, '')).date || null;
  } catch {
    throw new Error(`状态文件损坏，请检查 ${NOTIFY_STATE}`);
  }
}

function writeNotifyDate(date) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(
    NOTIFY_STATE,
    JSON.stringify({ date, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    'utf8'
  );
}

async function run({ dryRun = false, force = false } = {}) {
  const now = cstNow();
  let failed = false;

  // 0) 一天只成功执行一次：合并进 daily-run.yml 后每个定时点都会触发，
  //    第一个成功跑完的运行写 notify.json，后面的定时点直接跳过。
  let notifyDate = null;
  try {
    notifyDate = readNotifyDate();
  } catch (e) {
    console.error(`[ERROR] ${e.message}`);
    failed = true;
  }
  if (!failed && !force && !dryRun && notifyDate === now.date) {
    console.log(`[INFO] 今天（${now.date}）的提醒任务已完成，跳过`);
    return;
  }

  // 1) 答题：一天一条
  let answerDate = null;
  try {
    answerDate = readAnswerDate();
  } catch (e) {
    console.error(`[ERROR] ${e.message}`);
    failed = true;
  }

  if (answerDate === now.date) {
    console.log(`[INFO] 今天（${now.date}）的答案已推送过，跳过`);
  } else if (!force && now.hour < ANSWER_HOUR) {
    console.log(`[INFO] 北京时间 ${now.hour} 点，未到 ${ANSWER_HOUR}:00，跳过答题`);
  } else {
    try {
      const ok = await answer.run({ dryRun });
      if (ok) {
        if (!dryRun) writeAnswerDate(now.date);
      } else {
        console.warn('[WARN] 答案未就绪，可稍后手动重跑');
      }
    } catch (e) {
      console.error(`[ERROR] 答题推送失败：${e.message}`);
      failed = true;
    }
  }

  // 2) 激活码：有新码才推
  try {
    await code.run({ dryRun });
  } catch (e) {
    console.error(`[ERROR] 激活码推送失败：${e.message}`);
    failed = true;
  }

  // 3) 只有答题与激活码都处理成功，且当天答案已推送，才标记当天完成；
  //    答案站未更新/推送失败时留到后续定时点重试。
  if (!failed && !dryRun) {
    try {
      if (readAnswerDate() === now.date) {
        writeNotifyDate(now.date);
      } else {
        console.log('[INFO] 今日答案尚未推送成功，暂不标记当日完成，后续定时点会重试');
      }
    } catch (e) {
      console.error(`[ERROR] ${e.message}`);
      failed = true;
    }
  }

  if (failed) process.exitCode = 1;
}

module.exports = { run, cstNow, readAnswerDate, writeAnswerDate, readNotifyDate, writeNotifyDate };

if (require.main === module) {
  run({
    dryRun: process.argv.includes('--dry-run'),
    force: process.argv.includes('--force'),
  }).catch((e) => {
    console.error(`[ERROR] ${e.message}`);
    process.exitCode = 1;
  });
}
