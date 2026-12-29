
/**
 * 小程序：三国咸话
 * 变量名：SGS_TOKENS
 * 变量值：格式为 token，或 备注+++token+++clientId(+++appToken)
 *   - 只有一个账号时可直接只填 token（备注省略，显示为「默认账号」），不用写 +++
 *   - 第 2 段 token 两种都支持，脚本按 JWT 头部的 alg 自动识别，不用加开关：
 *       ① HS256（小程序/论坛 token，iss=cmt-project）：论坛签到 + api-xh，全功能
 *       ② RS256（模拟器 APP 的 token，alg=RS256）：自动进入 APP 模式，
 *          签到改走 api-forum-act 的活动签到接口；评论走 api-xh 的 /postings/releaseReply，
 *          帖子详情（论坛 /api/topics 接口）仍跳过；
 *          此时第 3 段 clientId 可留空，第 4 段可留空（会用第 2 段跑答题）
 *   - appToken 必填（想跑答题的话）：答题页是 APP 的 SSR 页面，只认 APP 端 RS256 token，
 *     小程序 token 拿不到题目（实测：同样请求换 APP token 立刻出题）。
 *   - 取法：在仓库根目录执行
 *       powershell -ExecutionPolicy Bypass -File tools/get-app-token.ps1
 *     （需要 MuMu 模拟器里装着、登录着三国咸话 APP）
 *   - 有效期约 48 小时，过期后答题会提示"APP token 已过期"，重跑上面脚本更新 Secret 即可。
 *   - 不填也能跑，只是答题那步会被跳过并给出提示，不影响其他任务。
 * 示例（使用您抓包中的数据）：
 * 我的账号+++eyJhbGciOiJIUzI1NiIsI......+++f6ec8ffe-3f4c-43e1-8d24-9021af8c6886
 * 或者单账号省略备注：
 * eyJhbGciOiJSUzI1NiIsI......
 *
 * 答题（笔墨演武）相关开关：
 *   SGS_QUIZ=0            关闭答题（默认开启）
 *   SGS_QUIZ_TEST_N=9     测试模式：只答 9 题、不提交，用于反复验证（不产生成绩）
 *   SGS_QUIZ_ROUNDS=1     每次运行打几轮（1 轮 = 10 题，每天最多 5 轮）
 *   SGS_QUIZ_DAILY=1      每天最多打几轮（一天跑多次时，后面的运行自动跳过答题）
 *   SGS_QUIZ_CACHE=0      关闭当天题目缓存（默认开启，缓存可避免重复消耗挑战次数）
 *   SGS_GUILD=0           关闭公会每日任务领取（默认开启，放在流程最后执行）
 *   SGS_COMMENT=0         关闭每日评论（默认开启，放在每日任务最前面执行）
 *   SGS_COMMENT_TEXT=666  评论内容
 *   SGS_COMMENT_FORCE=1   忽略"今天已评论"的记录，强制再发一次
 *   SGS_COIN=0            关闭「赚社区币-每日赚币」领取（默认开启，放在流程最后一步）
 *   SGS_POST=0            关闭每日发帖（默认开启；APP 模式专用，一天一帖，板块闲言闲语）
 *   SGS_POST_INTERVAL_MS=65000  刚评论完到发帖的最小间隔，避开「操作太快了, 休息一下吧」频率限制
 *   SGS_POST_RETRY_WAIT_MS=60000  发帖被限流后每次重试前等待的毫秒数（最多重试 2 次）
 *   SGS_PET=0             关闭喵喵代理人（默认开启；排在每日赚币之后：喂猫粮 + 带食物派遣 + 领派遣奖励）
 *   SGS_PET_SOCIAL=0      关闭喵喵「手账」相邀派遣/领取被邀故事（默认开启）
 *   SGS_VOICE=0           关闭语聊直播间送互动道具（默认开启；排在每日赚币之前，没有直播间/房内只有自己时自动跳过）
 *   SGS_FISH_REWARD=0     关闭咸鱼百市「奖励」每周兑换（默认开启：200 冒泡值换礼盒 + 100 冒泡值换 2500 咸豆）
 */

const axios = require('axios');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// 通知模块（兼容 sendNotify/notify）
let notify = {};
try { notify = require('./sendNotify'); } catch (e) {
  try { notify = require('./notify'); } catch (e2) { console.log('未找到推送模块'); }
}

// ========= 配置 =========
const ENV_NAME = process.env.SGS_TOKENS || 'SGS_TOKENS'
const DEFAULT_CLIENT_ID = 'f6ec8ffe-3f4c-43e1-8d24-9021af8c6886';

const CONFIG = {
  APP_NAME: '三国杀',
  BASE_URL: 'https://api-xh.sanguosha.cn',
  FORUM_URL: 'https://wxforum.sanguosha.cn',
  APP_ID: 'wxd67100c9bcf72279',
  APP_VERSION: '7.2.0',
  APP_CODE: '2',
  GAME_ID: '2',

  // ===== APP（安卓端）模式 =====
  // 第 2 段填的是 APP 的 RS256 token 时自动启用。
  // 关键：APP 通道必须用原生安卓的请求头；只要带上 client-Id 或 App-System: weixin，
  // 服务端就会按小程序通道验签，RS256 token 一律 401（code 1003 暂未登录或token已经过期）。
  APP_MODE: {
    VERSION: '8.3.0',
    VERSION_CODE: '830',
    ACT_URL: 'https://api-forum-act.sanguosha.cn',
    SIGNIN_LOTTERY: '/act/v1/signin/lottery',  // POST {} 抽签签到，返回 rewardCoin/coinBalance
    SIGNIN_HOME: '/act/v1/signin/home'         // GET 签到状态 todaySigned/monthSigned
  },

  // ===== 活动好礼（每周/每月累计签到）=====
  // APP 里「签到福利」入口打开的 H5：https://xh.sanguosha.cn/h5/beans
  // 走 api-xh 的 H5 头（App-System: h5、App-Code: 1、client-Id 留空、App-Version 5.2.1）。
  // 注意：签到和「累计奖励」领取是同一个接口——/user/sign/checkin 会一并发放当天签到奖励和
  // 已经达成的累计档位奖励（1-7 天 / 6/12/18/24 天），所以不需要单独的领奖接口。
  WELFARE: {
    HOME: '/user/sign/home',       // GET  ?gameId=2  今天是否已签 + 本周/本月累计天数 + 档位状态
    CHECKIN: '/user/sign/checkin'  // POST {gameId:2}
  },

  TASK_STATUS: { NOT_STARTED: -1, IN_PROGRESS: 0, COMPLETED: 1, REWARD_CLAIMED: 2 },

  EFFECTIVE_PARAMS: {
    VIEW_TASK: { channelId: 2, operationType: 1, operateType: 1 },
    SHARE_TASK: { operateType: 2 }
  },

  // 每日任务用 taskId 定位，ID 对不上（版本/账号差异）时退回按任务描述匹配
  KEY_TASKS: {
    LIKE_10: 3030, LIKE_RE: /点赞/,
    VIEW_3: 3029, VIEW_RE: /浏览/,
    SHARE_1: 3033, SHARE_RE: /分享/,
    POST_1: 3031, POST_RE: /图文帖|视频帖/,
    WEEK_REPORT: 3036, WEEK_REPORT_RE: /战报/
  },

  // ===== 答题英雄（笔墨演武）=====
  // 题目由服务端直出在 H5 答题页里（含正确答案序号），提交接口只收一个 answers 数组。
  QUIZ: {
    ENABLED: (process.env.SGS_QUIZ ?? '1') !== '0',
    // 每日最多挑战次数；脚本每次运行默认只打 1 轮（1 轮 = 10 题），够完成每日答题
    MAX_ROUNDS: Math.max(1, Number(process.env.SGS_QUIZ_ROUNDS || 1)),
    // 每天最多打几轮：一天跑多次时，后面的运行会自动跳过（按服务端 today_times 判断）
    DAILY_ROUNDS: Math.max(1, Number(process.env.SGS_QUIZ_DAILY || 1)),
    DAILY_LIMIT: 5,
    // 测试模式：只答 N 题、不提交（不产生成绩），用于反复验证解析与答题逻辑
    TEST_ANSWER_COUNT: Number(process.env.SGS_QUIZ_TEST_N || 0),
    // 复用当天已抓到的题目，避免重复消耗挑战次数
    USE_CACHE: (process.env.SGS_QUIZ_CACHE ?? '1') !== '0',
    CACHE_FILE: path.join(__dirname, '.quiz-cache.json'),

    H5_URL: 'https://xh.sanguosha.cn/h5/game/bmyw/battle',
    INFO_PATH: '/sgxh/go/api/brainstorm/v1/getQaInfo',
    SUBMIT_PATH: '/sgxh/go/api/brainstorm/v1/submitQa',
    BONUS_PATH: '/sgxh/go/api/brainstorm/v1/getQaBonus',
    AES_KEY: 'fQfFvSi5AF!w2icahmkwqH77#B4WOo3K'
  },

  // ===== 公会每日任务 =====
  GUILD: {
    ENABLED: (process.env.SGS_GUILD ?? '1') !== '0',
    DAILY_PATH: '/user/guild/dailyTask',   // 每日任务列表
    BONUS_PATH: '/user/guild/getTaskBonus', // 领取（GET + taskId/type）
    DAILY_TYPE: 1,                          // 1=每日任务 2=集体任务
    STATUS_CLAIMABLE: 1,                    // 可领取
    STATUS_CLAIMED: 2                       // 已领取
  },

  // ===== 每日发帖（咸豆任务：每日发表图文帖/视频帖1次）=====
  // 只发纯文字帖：标题「今日水贴-YYYY年M月D日」，正文用狗屁不通生成器拼，板块固定闲言闲语。
  // 接口：POST /postings/sendPost { title, content, labelId, gameId }
  // content 必须是 Slate 富文本 JSON 数组的字符串（如 [{"children":[{"text":"..."}],"type":"paragraph"}]），
  // 传纯文本会被服务端误判成 code 1023「发帖数量已上限」；gameId 传 2（三国杀社区）才能落到 channelId 2 的板块。
  POST: {
    ENABLED: (process.env.SGS_POST ?? '1') !== '0',
    SEND_PATH: '/postings/sendPost',
    LABEL_ID: 5,              // 闲言闲语（channelId 2 · 三国杀移动版）
    LABEL_NAME: '闲言闲语',
    TITLE_PREFIX: '今日水贴',
    MIN_CHARS: 120,           // 生成文案不足时再补一段，避免被判空/过短
    // 评论和发帖共用服务端的发帖频率限制：评论后 26~37 秒内发帖必报「操作太快了, 休息一下吧」。
    // 本轮刚评论过就至少隔这么久再发帖；仍被限流时再等 RATE_LIMIT_WAIT_MS 重试。
    MIN_INTERVAL_AFTER_COMMENT_MS: Number(process.env.SGS_POST_INTERVAL_MS || 65000),
    RATE_LIMIT_RETRY: 2,
    RATE_LIMIT_WAIT_MS: Number(process.env.SGS_POST_RETRY_WAIT_MS || 60000),
    ONCE_PER_DAY: true,
    CACHE_FILE: path.join(__dirname, '.post-cache.json')
  },

  // ===== 每日评论（首页帖子下发表一句）=====
  COMMENT: {
    ENABLED: (process.env.SGS_COMMENT ?? '1') !== '0',
    TEXT: process.env.SGS_COMMENT_TEXT || '666',
    // 每天只发一次：用本地记录做幂等，避免一天跑多次脚本时重复刷评论
    ONCE_PER_DAY: (process.env.SGS_COMMENT_FORCE ?? '0') !== '1',
    CACHE_FILE: path.join(__dirname, '.comment-cache.json')
  },

  // ===== 赚社区币 · 每日赚币 =====
  COIN: {
    ENABLED: (process.env.SGS_COIN ?? '1') !== '0',
    LIST_PATH: '/task/app-task-v2/taskList',   // 分组任务列表
    CLAIM_PATH: '/task/app-task-v2/getReward', // POST { taskProgressId }
    CLAZZ: 1,                                   // 1=每日赚币
    STATUS_CLAIMABLE: 1,
    STATUS_CLAIMED: 2
  },

  // ===== 喵喵代理人（蒸蒸茶馆 → 来养猫!）派遣 =====
  // 任务要在「每日赚币」之后跑：每日赚币前三个任务给的食物，正是派遣时要携带的道具。
  // 每天派遣额度按「故事数」算：1/3/6/12 小时分别消耗 1/2/3/4 个，每日上限 4 个。
  // 优先 1 小时：性价比最高，也便于一天内多次派遣凑「每日派遣 2 次」成就。
  PET: {
    ENABLED: (process.env.SGS_PET ?? '1') !== '0',
    STATUS_PATH: '/act/v1/pet/mission/status',      // POST {} 派遣状态
    DISPATCH_PATH: '/act/v1/pet/mission/dispatch',  // POST { duration, carriedItemIds }
    HOURS_PREFERENCE: [1, 3, 6, 12],                // 派遣时长优先级：1h 最优
    CLAIM_PATH: '/act/v1/pet/mission/claim',        // POST {} 领取派遣奖励
    REDDOT_PATH: '/act/v1/pet/mission/reward/reddot',
    ITEMS_PATH: '/act/v1/pet/cabinet/items',        // 橱窗道具（type=food 可携带）
    POINTS_PATH: '/act/v1/pet/points/balance',      // 派遣消耗的积分
    FOOD_PATH: '/act/v1/pet/cat-food/balance',      // 每日猫粮余额（5 只，次日清零）
    FEED_PATH: '/act/v1/pet/cat-food/feed',         // POST { dimension, quantity } 喂食（1 只猫粮 +1 点）
    DIM_PATH: '/act/v1/pet/five-dimensions/info',   // 五维属性（喂食加对应维度）
    // 注意：'wealth'（财富）服务端会返回“该维度不支持喵粮喂养”，已从候选里移除，
    // 避免每天先撞一次异常请求；'affinity'（亲密）靠每日互动，也不在喂食候选里。
    DIMENSIONS: ['intellect', 'charm', 'power'],
    DIM_NAMES: { intellect: '智慧', wealth: '财富', charm: '魅力', power: '武力' },
    CARRY_MAX: 3,                                   // 一次最多带 3 件食物
    LEVEL_ORDER: { S: 4, A: 3, B: 2, C: 1 }         // 食物品质，高的优先带
  },

  // ===== 喵喵成就任务（日常/月常）+ 每日「对话」 =====
  // 「来养猫!」→ 成就页：任务达成后 status=CLAIMABLE，POST task/claim {taskId} 领奖。
  // 「对话」就是 APP 角色页点「去陪陪她」打开的 H5 里的同一条接口：
  // POST chat/stream {message}，发一条算一次；日常任务要 3 次，月常累计 100 次。
  // 月常 100 次按每天 4 条安排（约 25 天完成）；若月底前缺口更大，会自动按剩余天数加速。
  PET_ACHIEVEMENT: {
    ENABLED: (process.env.SGS_PET_ACH ?? '1') !== '0',
    TASK_LIST_PATH: '/act/v1/pet/achievement/task/list',   // GET ?gameId=2
    TASK_CLAIM_PATH: '/act/v1/pet/achievement/task/claim', // POST {taskId}
    CHAT_STREAM_PATH: '/act/v1/pet/chat/stream',           // POST {message}，SSE 流
    SCORE_LIST_PATH: '/act/v1/pet/achievement/list',       // GET ?gameId=2，总分里程碑
    SCORE_CLAIM_PATH: '/act/v1/pet/achievement/claim',     // POST {configId}，解锁后手动领
    DAILY_REWARD_PATH: '/act/v1/pet/daily-reward/popup',   // GET ?gameId=2，惰性发放每日登录 +30 积分与食物道具
    DAILY_REWARD_NOTIFIED_PATH: '/act/v1/pet/daily-reward/notified', // POST ?gameId=2，标记当日奖励已告知
    COMPANION_PROFILE_PATH: '/act/v1/pet/companion/profile', // GET ?gameId=2，H5 加载宠物资料时调；实测首次调用发「每日登录」+30 积分
    DAILY_CHAT_TASK_ID: 36,
    DAILY_CHAT_TARGET: 3,
    CHAT_PER_DAY: 4,                                        // 每天对话条数：4 条 × 25 天 = 月常 100 次
    MAX_CHAT_PER_RUN: 6,                                    // 单轮上限，月底缺口大时加速用
    CHAT_LINES: [
      '阿侬今天过得怎么样呀？',
      '今天也要乖乖吃饭、好好睡觉哦～',
      '陪我聊两句吧，今天有什么新鲜事吗？',
      '晚上好呀，今天辛苦啦，早点休息～'
    ],
    GAME_ID: 2
  },

  // ===== 喵喵「手账」：相邀派遣 + 领取被邀故事 =====
  // H5「喵的手账」/h5/ai-pet/circle【新的朋友】：
  //   GET  circle/friends        推荐卡 recommend（可邀请对象）/ invite（被邀派遣通知）
  //   GET  invite/quota          是否可相邀（每次 5 积分；被邀方每日也有次数上限）
  //   POST invite/dispatch       发起相邀派遣（10 分钟返回；计入日常任务 57 一次）
  //   POST invite/story/claim    被邀方获取故事（3 积分；月常任务 58/59 各 +1）
  // 同一时间只能有一次派遣在途，所以每轮最多发起 1 次相邀，下一轮等喵返回后再做第二次。
  PET_SOCIAL: {
    ENABLED: (process.env.SGS_PET_SOCIAL ?? '1') !== '0',
    FRIENDS_PATH: '/act/v1/pet/circle/friends',
    QUOTA_PATH: '/act/v1/pet/invite/quota',
    INVITE_PATH: '/act/v1/pet/invite/dispatch',
    STORY_CLAIM_PATH: '/act/v1/pet/invite/story/claim',
    DAILY_INVITE_TASK_ID: 57,
    INVITE_PER_DAY: 2,
    STORY_CLAIM_COST: 3,
    GAME_ID: 2
  },

  // ===== 咸鱼百市（鱼塘）每日自产碎片 =====
  // 「首页-签到福利-咸鱼百市」打开的鱼塘页：GET selfProduce 一次即领当天自产碎片，
  // 重复调用返回 data:null（天然幂等）。冒泡值奖励要求鱼塘收集度 ≥ codexThreshold（30%），
  // 未达到时返回 1001「暂无可领取的每日冒泡值」，属正常，静默跳过。
  FISH: {
    ENABLED: (process.env.SGS_FISH ?? '1') !== '0',
    SELF_PRODUCE_PATH: '/user/fishPond/selfProduce',   // GET ?gameId=2 领取当天自产碎片
    BUBBLE_PATH: '/user/fishPond/claimDailyBubbleValue', // POST {gameId,pondId} 领冒泡值
    POND_ID: 1,
    GAME_ID: 2
  },

  // ===== 咸鱼百市 · 奖励（冒泡值商城，每周限兑）=====
  // H5 页面：/h5/ocean/wishing-wall/mall（title「奖励」）复用 card/shop 接口，但 gameId=27、货币是冒泡值。
  //   余额 POST /user/coinLogs/userCoinLogInfo {gameId:27, findType:0} → data.totalCoin
  //   分类 GET /card/shop/v2/channel/list?gameId=27&channel=2 → goodTypeJson（游戏道具 3 / 武将&皮肤 1 / 咸豆 10）
  //   列表 GET /card/shop/list?gameId=27&channelId=2&exchangeType=…
  //   兑换 POST /card/shop/buy {goodId, gameId:27, num:1}（返回 1000 即成功，实物走游戏内邮件）
  // 两个商品都是「每周限 1 次」（weekLimitNum=1, weekNum 为本周已兑次数）：
  //   · 200 冒泡值换 2 个礼盒 —— 当前「狂欢礼盒*2」(id 1471)，名字随活动轮换，按 价格 200 + 周限购 + 名称含「礼盒」匹配；
  //   · 100 冒泡值换 2500 咸豆 —— 「咸豆*2500」(id 1473)，按 价格 100 + 名称含「咸豆」匹配。
  FISH_REWARD: {
    ENABLED: (process.env.SGS_FISH_REWARD ?? '1') !== '0',
    LIST_PATH: '/card/shop/list',
    BUY_PATH: '/card/shop/buy',
    COIN_INFO_PATH: '/user/coinLogs/userCoinLogInfo',
    GAME_ID: 27,
    CHANNEL_ID: 2,
    TARGETS: [
      { key: 'gift', label: '礼盒', exchangeType: 3, price: 200, keyword: '礼盒' },
      { key: 'bean', label: '咸豆', exchangeType: 10, price: 100, keyword: '咸豆' }
    ]
  },

  // ===== 签到福利 · 兑换中心（咸豆商城）=====
  // 礼盒会轮换（元旦礼盒 → 春节礼盒…），名字不固定，但始终是每日兑换区的第一件、价格 800。
  // 所以按「价格 800 + 每日限兑」匹配（接口顺序即页面顺序，取第一件），名称只作兜底。
  // 兑换成功会发游戏内邮件。
  SHOP: {
    ENABLED: (process.env.SGS_SHOP ?? '1') !== '0',
    LIST_PATH: '/card/shop/list',   // GET ?channelId=2&gameId=2&exchangeType=3
    BUY_PATH: '/card/shop/buy',     // POST {goodId,gameId,num}
    COINS_PATH: '/user/coins',      // GET ?gameId=2 → data.coins
    CHANNEL_ID: 2,                  // 三国杀移动版（咸豆）
    EXCHANGE_TYPE: 3,               // 3=每日兑换
    GOOD_KEYWORD: '礼盒',            // 仅兜底用，正常不依赖名称
    GOOD_PRICE: 800,
    GAME_ID: 2
  },

  // ===== 语聊直播间 · 送互动道具（每日赚币任务）=====
  // 「发现-语聊」里的直播间：列表 → 详情（serverIp/userIds）→ 连直播间网关 → gate.login →
  // room.join → room.useitem，给房间里的其他人送 1 个已拥有的互动道具。
  // 网关是自研 Nano WebSocket 协议（不走 HTTP），需要 APP token；没有在线房间或房间里
  // 只有自己时直接跳过。能否领奖看任务 5004 的服务端状态。
  VOICE_CHAT: {
    ENABLED: (process.env.SGS_VOICE ?? '1') !== '0',
    LIST_PATH: '/user/voice-chat-room/list',
    DETAIL_PATH: '/user/voice-chat-room/detailByRoomId',
    PROP_LIST_PATH: '/user/voice-chat-room/propList',
    TASK_ID: 5004,
    TASK_RE: /语音聊天室.*互动道具|互动道具/,
    GAME_ID: 2,
    PAGE_SIZE: 10,
    MAX_ROOMS: 5,
    WS_TIMEOUT_MS: 20000,
    TASK_WAIT_MS: 12000,
    TASK_POLL_MS: 1500,
    GATE_VERSION: '1.0.0',
    GATE_TYPE: 'android-ws'
  },

  // ===== 签到福利 · 热力奖励（热力横幅）=====
  HEAT: {
    ENABLED: (process.env.SGS_HEAT ?? '1') !== '0',
    PROGRESS_PATH: '/task/heatValue/progress',
    CLAIM_PATH: '/task/heatValue/rewardReceive',  // POST { id }
    MAX_CLAIMS: 50,                                // 单次最多领多少个，防止异常数据刷屏
    REWARD_TYPE_COIN: 1                            // 1=咸豆 2=游戏内道具（需要绑定游戏角色）
  },

  REQUEST_TIMEOUT: 20000,
  REQUEST_INTERVAL: 2000,
  ACCOUNT_INTERVAL: 3000,

  // 重试策略
  MAX_RETRIES: 3,
  RETRY_BASE_DELAY: 800 // ms
};

let allResults = [];

// ========= 日志 =========
function now() { return new Date().toISOString().replace('T', ' ').split('.')[0]; }
function log(type, message, accountName = '系统') {
  const prefix = { info: '[INFO]', success: '[SUCCESS]', warning: '[WARNING]', error: '[ERROR]' }[type] || '[INFO]';
  const line = `${prefix} ${now()} ${accountName} - ${message}`;
  console.log(line);
  allResults.push(line);
}

// ========= 工具：重试与等待 =========
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 打乱帖子顺序：避免每天都在同一批帖子上刷同样的动作
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function retryable(fn, opts = {}) {
  const retries = opts.retries ?? CONFIG.MAX_RETRIES;
  const baseDelay = opts.baseDelay ?? CONFIG.RETRY_BASE_DELAY;
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      if (attempt > retries) throw err;
      const delay = baseDelay * Math.pow(2, attempt - 1);
      await sleep(delay);
    }
  }
}

// ========= 账号管理 =========
// 允许粘贴带 Bearer 前缀、或被 URL 编码过的 token（Bearer%20eyJ...）
function normalizeToken(raw) {
  let t = String(raw || '').trim();
  if (/%20/i.test(t)) {
    try { t = decodeURIComponent(t); } catch (_) { /* 保持原样 */ }
  }
  return t.replace(/^Bearer\s+/i, '').trim();
}

// 只看 JWT 头部（alg），用来判断这枚 token 是 APP 端（RS256）还是小程序端（HS256）
function decodeJwtHeader(token) {
  try {
    const part = String(token).split('.')[0];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

function getAccountsFromEnv() {
  const envValue = (process.env.SGS_TOKENS || '').trim();
  if (!envValue) {
    log('error', `请配置环境变量 ${ENV_NAME}`);
    log('info', '格式: token 或 备注+++token+++clientId');
    process.exit(1);
  }
  const lines = envValue.split('\n').map(l => l.trim()).filter(Boolean);
  const accounts = lines.map(line => {
    const parts = line.split('+++');
    // 兼容单账号只填 token：没有 +++ 时整行就是 token，备注用默认名
    const hasName = parts.length >= 2;
    const name = (hasName ? parts[0] : '').trim() || '默认账号';
    const token = normalizeToken(hasName ? parts[1] : parts[0]);
    const header = decodeJwtHeader(token);
    const mode = header && header.alg === 'RS256' ? 'app' : 'mini';
    return {
      name,
      token,
      clientId: (parts[2] || '').trim() || DEFAULT_CLIENT_ID,
      // 第 4 段可选：APP 模式没填就直接复用第 2 段（那一枚本来就是 APP token）
      appToken: (parts[3] || '').trim() || (mode === 'app' ? token : ''),
      mode
    };
  }).filter(a => a.token);
  if (accounts.length === 0) { log('error', '未找到有效账号配置'); process.exit(1); }
  log('success', `共读取到 ${accounts.length} 个账号`);
  return accounts;
}

// ========= 请求实例生成 =========
function createRequestInstance(account) {
  const isApp = account.mode === 'app';

  // APP 模式：原生安卓头，不能带 client-Id / xweb_xhr / Referer / App-System: weixin
  const appHeaders = {
    'Authorization': `Bearer ${account.token}`,
    'User-Agent': 'okhttp/4.12.0',
    'App-System': 'android',
    'App-Version': CONFIG.APP_MODE.VERSION,
    'AppVersion-Code': CONFIG.APP_MODE.VERSION_CODE,
    'platform': 'android',
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };

  const commonHeaders = isApp ? appHeaders : {
    'Authorization': `Bearer ${account.token}`,
    'AppVersion-Code': '720',
    'xweb_xhr': '1',
    'App-System': 'weixin',
    'client-Id': account.clientId,
    'App-Version': CONFIG.APP_VERSION,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
    'Content-Type': 'application/json',
    'platform': 'weixin',
    'Accept': '*/*',
    'Referer': `https://servicewechat.com/${CONFIG.APP_ID}/636/page-frame.html`,
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };

  const apiXh = axios.create({
    baseURL: CONFIG.BASE_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: isApp ? commonHeaders : { ...commonHeaders, 'App-Code': CONFIG.APP_CODE }
  });

  const forum = axios.create({
    baseURL: CONFIG.FORUM_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: commonHeaders
  });

  // 活动服务（APP 的签到/抽签在这里），只有 APP 模式会用到
  const act = axios.create({
    baseURL: CONFIG.APP_MODE.ACT_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: commonHeaders
  });

  // 简单拦截器：把非 2xx 当作错误抛出（方便 retry）
  [apiXh, forum, act].forEach(inst => {
    inst.interceptors.response.use(
      r => r,
      e => { throw (e.response ? new Error(JSON.stringify({ status: e.response.status, data: e.response.data })) : e); }
    );
  });

  return { apiXh, forum, act };
}

// 答题相关的接口（含答题页 SSR）只认 APP 端 token，这里单独建一个实例
function createAppInstance(account) {
  const inst = axios.create({
    baseURL: CONFIG.BASE_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: {
      'Authorization': `Bearer ${account.appToken}`,
      'App-System': 'h5',
      'App-Code': '1',
      'App-Version': '5.2.1',
      'client-Id': '',
      'AppVersion-Code': '',
      'Content-Type': 'application/json'
    }
  });
  inst.interceptors.response.use(
    r => r,
    e => { throw (e.response ? new Error(JSON.stringify({ status: e.response.status, data: e.response.data })) : e); }
  );
  return inst;
}

// 喵喵成就/对话是 H5 接口：必须 App-System: h5 + App-Code 1，服务端才认
function createPetH5Instance(account) {
  const inst = axios.create({
    baseURL: CONFIG.APP_MODE.ACT_URL,
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: {
      'Authorization': `Bearer ${account.appToken || account.token}`,
      'App-System': 'h5',
      'App-Code': '1',
      'App-Version': '5.2.1',
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    }
  });
  inst.interceptors.response.use(
    r => r,
    e => { throw (e.response ? new Error(JSON.stringify({ status: e.response.status, data: e.response.data })) : e); }
  );
  return inst;
}

// ========= 公共请求封装 =========
async function requestWithRetry(inst, method, url, data = null, opts = {}) {
  return retryable(async () => {
    const config = { url, method, timeout: CONFIG.REQUEST_TIMEOUT };
    if (method.toLowerCase() === 'get') config.params = data;
    else config.data = data;
    const res = await inst.request(config);
    return res;
  }, opts);
}

// ========= 签到与用户信息 =========
async function getUserInfo(forumInstance, account) {
  // APP 模式没有"我的资料"接口（/user/generalInfo 要 generalId，/user/level/list 是空的），
  // 用户身份直接从 token 里取，咸豆余额看签到返回的 coinBalance
  if (account.mode === 'app') {
    const payload = decodeJwtPayload(account.token) || {};
    const uid = payload.userId || payload.sub || '-';
    const expText = payload.exp ? new Date(payload.exp * 1000).toLocaleString('zh-CN') : '-';
    log('success', `用户ID: ${uid}（APP token，有效期至 ${expText}）`, account.name);
    return { id: uid, nick_name: String(uid), appMode: true };
  }
  try {
    log('info', '获取用户信息...', account.name);
    const res = await requestWithRetry(forumInstance, 'get', '/api/profile');
    if (res.data && res.data.code === 0) {
      const user = res.data.data || {};
      log('success', `用户: ${user.nick_name || '-'}, 豆子: ${user.coin ?? 0}`, account.name);
      return user;
    }
    throw new Error(res.data?.msg || '未知响应');
  } catch (err) {
    log('warning', `获取用户信息失败: ${err.message}`, account.name);
    return null;
  }
}

async function doSignIn(forumInstance, account, actInstance) {
  // APP 模式：走活动服务的抽签签到，和 APP 里点"签到"是同一条链路
  if (account.mode === 'app') {
    try {
      log('info', '执行签到（APP 通道）...', account.name);
      const res = await requestWithRetry(actInstance, 'post', CONFIG.APP_MODE.SIGNIN_LOTTERY, {});
      const body = normalizeH5Body(res.data) || {};
      const data = body.data || {};
      if (body.code === 1000) {
        const reward = Number(data.rewardCoin || 0);
        log('success', `签到成功，获得 ${reward} 咸豆（余额 ${data.coinBalance ?? '-'}，本月第 ${data.signNo ?? '-'} 次${data.lotteryTypeName ? `，抽到${data.lotteryTypeName}` : ''}）`, account.name);
        return { success: true, reward, already: false, coinBalance: data.coinBalance };
      }
      if (body.code === 1001 && /已签到/.test(String(body.message || ''))) {
        const home = await requestWithRetry(actInstance, 'get', CONFIG.APP_MODE.SIGNIN_HOME).catch(() => null);
        const hd = (home && home.data && home.data.data) || {};
        log('success', `今日已签到（本月已签 ${hd.monthSigned ?? '-'} 天）`, account.name);
        return { success: true, reward: 0, already: true, coinBalance: hd.coinBalance };
      }
      log('info', `签到未成功: ${body.message || '未知原因'}`, account.name);
      return { success: false, message: body.message || '签到未成功' };
    } catch (err) {
      log('warning', `签到异常: ${err.message}`, account.name);
      return { success: false, message: err.message };
    }
  }
  try {
    log('info', '执行签到...', account.name);
    const res = await requestWithRetry(forumInstance, 'post', '/api/user/signIn', {});
    if (res.data && res.data.code === 0) {
      const reward = res.data.data?.num || 0;
      // 今天已经签过时接口仍返回成功，但奖励是 0，这里单独说明，避免看起来像"签到失败"
      if (reward > 0) log('success', `签到成功，获得 ${reward} 豆子`, account.name);
      else log('success', '今日已签到（本轮无新增豆子）', account.name);
      return { success: true, reward, already: reward === 0 };
    }
    log('info', `签到未成功: ${res.data?.msg || '未知原因'}`, account.name);
    return { success: false, message: res.data?.msg || '签到未成功' };
  } catch (err) {
    log('warning', `签到异常: ${err.message}`, account.name);
    return { success: false, message: err.message };
  }
}

// 「活动好礼」的每周/每月累计签到（APP 里签到福利那个 H5 页）
// 和上面的抽签签到是两套独立的东西：抽签签到走 act 服务 /act/v1/signin/lottery，
// 这个是 api-xh 的 /user/sign/[home|checkin]，档位奖励跟着 checkin 一起发。
async function doWelfareSignIn(instance, account) {
  const gameId = CONFIG.GAME_ID;
  try {
    log('info', '执行「活动好礼」累计签到...', account.name);
    const homeRes = await requestWithRetry(instance, 'get', CONFIG.WELFARE.HOME, { gameId });
    const home = (homeRes.data && homeRes.data.data) || {};
    if (home.todaySigned) {
      const pendingBefore = (home.weekNodes || []).filter(n => n.status === 'TODAY').length
        + (home.monthNodes || []).filter(n => n.status === 'TODAY').length;
      log('success', `活动好礼今日已签到（本周累计 ${home.weekDays ?? 0} 天 / 本月累计 ${home.monthDays ?? 0} 天${pendingBefore ? `，有 ${pendingBefore} 个累计奖励待领` : ''}）`, account.name);
      return { success: true, already: true, weekDays: home.weekDays || 0, monthDays: home.monthDays || 0, pending: pendingBefore };
    }
    const res = await requestWithRetry(instance, 'post', `${CONFIG.WELFARE.CHECKIN}?gameId=${gameId}`, { gameId });
    const body = normalizeH5Body(res.data) || {};
    const data = body.data || {};
    if (body.code !== 1000) {
      log('warning', `活动好礼签到未成功: ${body.message || '未知原因'}`, account.name);
      return { success: false, message: body.message || '签到未成功' };
    }
    const rewards = Array.isArray(data.rewards) ? data.rewards : [];
    const rewardText = rewards
      .map(r => {
        const name = r.name || r.rewardName || r.goodsName || '奖励';
        const num = r.num ?? r.rewardNum ?? r.amount;
        return num ? `${name}×${num}` : name;
      })
      .join('、');
    // 以签到后的状态为准：接口即使返回 1000 也可能因为没绑角色而没真正签上
    const afterRes = await requestWithRetry(instance, 'get', CONFIG.WELFARE.HOME, { gameId }).catch(() => null);
    const after = (afterRes && afterRes.data && afterRes.data.data) || {};
    if (!after.todaySigned) {
      log('warning', `活动好礼签到未生效${data.bindGame === false || data.bindGame === null ? '（需要先绑定游戏账号）' : ''}`, account.name);
      return { success: false, message: '签到未生效，可能未绑定游戏账号' };
    }
    const pending = (after.weekNodes || []).filter(n => n.status === 'TODAY').length
      + (after.monthNodes || []).filter(n => n.status === 'TODAY').length;
    log('success', `活动好礼签到成功${rewardText ? `，获得 ${rewardText}` : ''}（本周累计 ${after.weekDays ?? '-'} 天 / 本月累计 ${after.monthDays ?? '-'} 天${pending ? `，还有 ${pending} 个累计奖励待领` : ''}）`, account.name);
    return { success: true, already: false, rewards, weekDays: after.weekDays, monthDays: after.monthDays, pending };
  } catch (err) {
    log('warning', `活动好礼签到异常: ${err.message}`, account.name);
    return { success: false, message: err.message };
  }
}

// ========= 核心 API =========
async function getTaskList(apiXhInstance, account) {
  try {
    log('info', '获取任务列表...', account.name);
    const res = await requestWithRetry(apiXhInstance, 'get', '/task/sgxh-task/taskList');
    if (res.data && (res.data.code === 1000 || res.data.code === 0)) {
      return res.data.data || [];
    }
    log('warning', `获取任务列表异常: ${res.data?.message || JSON.stringify(res.data)}`, account.name);
    return [];
  } catch (err) {
    log('warning', `获取任务列表失败: ${err.message}`, account.name);
    return [];
  }
}

async function getHotPosts(apiXhInstance, account, limit = 10) {
  try {
    log('info', '获取热帖列表...', account.name);
    const res = await requestWithRetry(apiXhInstance, 'get', `/postings/hotList`, { gameId: CONFIG.GAME_ID });
    if (res.data && (res.data.code === 1000 || res.data.code === 0)) {
      const posts = res.data.data || [];
      const ids = posts.slice(0, limit).map(p => p.id || p.postId).filter(Boolean);
      log('success', `获取到 ${ids.length} 个帖子ID`, account.name);
      return ids;
    }
    log('warning', `获取热帖失败: ${res.data?.message || JSON.stringify(res.data)}`, account.name);
    return [];
  } catch (err) {
    log('warning', `获取热帖异常: ${err.message}`, account.name);
    return [];
  }
}

async function getPostDetail(forumInstance, account, postId) {
  // 论坛详情页只认 HS256，APP 模式没有对应接口，直接跳过（点赞/浏览本身不依赖它）
  if (account.mode === 'app') return null;
  try {
    const res = await requestWithRetry(forumInstance, 'get', `/api/topics/${postId}`, { include: 'user,label' });
    return res.data && res.data.code === 0 ? res.data : null;
  } catch (_) {
    return null;
  }
}

async function doLikePost(apiXhInstance, account, postId) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'post', '/postings/sgxh/post/upvote', { postId, isUpvote: 1 });
    return { success: res.data?.code === 1000, message: res.data?.message };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

async function updateViewTaskProgress(apiXhInstance, account, postId) {
  try {
    // 优先调用两个接口组合
    const res1 = await requestWithRetry(apiXhInstance, 'post', '/user/act-user-task/updateTaskProgress', {
      channelId: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.channelId,
      postId,
      operationType: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.operationType,
      gameId: CONFIG.GAME_ID
    });

    await sleep(600);
    const res2 = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/updateTaskProgress', {
      operateType: CONFIG.EFFECTIVE_PARAMS.VIEW_TASK.operateType,
      gameId: CONFIG.GAME_ID
    });

    const ok = (res1.data && res1.data.code === 1000) || (res2.data && res2.data.code === 1000);
    return { success: ok, method1: res1.data, method2: res2.data };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

// ========= 任务分析与执行 =========
function analyzeTasks(tasks = []) {
  const result = { daily: [], byId: {}, completed: 0, total: tasks.length };
  tasks.forEach(t => {
    const taskInfo = {
      id: t.taskId,
      desc: t.taskDesc,
      type: t.taskType,
      progress: t.currentProgressValue ?? 0,
      target: t.targetProgressValue ?? 0,
      status: t.progressStatus ?? CONFIG.TASK_STATUS.NOT_STARTED,
      rewards: t.rewardInfos || [],
      taskProgressId: t.taskProgressId,
      canClaim: (t.progressStatus === CONFIG.TASK_STATUS.COMPLETED) && Boolean(t.taskProgressId)
    };
    result.byId[taskInfo.id] = taskInfo;
    if (taskInfo.type === 1) result.daily.push(taskInfo);
    if ((t.progressStatus ?? -1) >= CONFIG.TASK_STATUS.COMPLETED) result.completed++;
  });
  return result;
}

// 找每日任务：优先按 taskId，找不到再按描述关键词（taskId 会随版本变化）
function pickDailyTask(analysis, id, re) {
  if (!analysis) return null;
  return analysis.byId[id] || (analysis.daily || []).find(t => re.test(t.desc || '')) || null;
}

function getNeedExecuteCount(taskInfo) {
  if (!taskInfo) return 0;
  if (taskInfo.status >= CONFIG.TASK_STATUS.COMPLETED) return 0;
  return Math.max(0, (taskInfo.target || 0) - (taskInfo.progress || 0));
}

// 按"成功次数"驱动执行：失败（已点过赞/帖子失效/接口抽风）自动用后面的帖子补位，
// 而不是像以前那样"分配几次就打几次"，一次失败就永久差一次。
async function runUntilDone(items, need, action, label, accountName = '系统') {
  const results = [];
  const maxTries = Math.min(items.length, Math.max(need * 2, need + 8));
  let done = 0, tried = 0;
  for (const item of items) {
    if (done >= need || tried >= maxTries) break;
    tried++;
    try {
      const r = await action(item);
      if (r && r.ok) { done++; results.push(`✅ ${label} ${item} 成功`); }
      else results.push(`❌ ${label} ${item} 失败${r && r.msg ? `: ${r.msg}` : ''}`);
    } catch (err) {
      results.push(`❌ ${label} ${item} 异常: ${err.message}`);
    }
  }
  if (done < need) {
    log('warning', `${label}任务差 ${need - done} 次（成功 ${done}/${need}，实际尝试 ${tried} 次）`, accountName);
  }
  return { results, done };
}

async function executeLikeTask(apiXhInstance, forumInstance, account, taskInfo, postIds = []) {
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0 || !postIds.length) return { results: [], done: 0 };
  log('info', `执行点赞任务，需要点赞 ${need} 次`, account.name);

  const pool = shuffle([...postIds]);
  return runUntilDone(pool, need, async (postId) => {
    await getPostDetail(forumInstance, account, postId);
    await sleep(800);
    const like = await doLikePost(apiXhInstance, account, postId);
    if (like.success) {
      await updateViewTaskProgress(apiXhInstance, account, postId).catch(() => {});
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
    return { ok: like.success, msg: like.message };
  }, '点赞', account.name);
}

async function executeViewTask(apiXhInstance, forumInstance, account, taskInfo, postIds = []) {
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0 || !postIds.length) return { results: [], done: 0 };
  log('info', `执行浏览任务，需要浏览 ${need} 次`, account.name);

  const pool = shuffle([...postIds]);
  const { results, done } = await runUntilDone(pool, need, async (postId) => {
    await getPostDetail(forumInstance, account, postId);
    await sleep(1200);
    const r = await updateViewTaskProgress(apiXhInstance, account, postId);
    if (r.success) {
      await sleep(800);
      await getPostDetail(forumInstance, account, postId);
    }
    await sleep(CONFIG.REQUEST_INTERVAL * 2);
    return { ok: r.success, msg: r.message };
  }, '浏览', account.name);

  // 检查最新进度
  await sleep(1500);
  const tasks = await getTaskList(apiXhInstance, account);
  const analysis = analyzeTasks(tasks);
  const viewTask = pickDailyTask(analysis, CONFIG.KEY_TASKS.VIEW_3, CONFIG.KEY_TASKS.VIEW_RE);
  if (viewTask) log('info', `浏览任务进度: ${viewTask.progress}/${viewTask.target}`, account.name);
  return { results, done };
}

async function executeShareTask(apiXhInstance, account, taskInfo) {
  const results = [];
  const need = getNeedExecuteCount(taskInfo);
  if (need <= 0) return results;
  log('info', `执行分享任务，需要分享 ${need} 次`, account.name);
  for (let i = 0; i < need; i++) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/updateTaskProgress', {
        operateType: CONFIG.EFFECTIVE_PARAMS.SHARE_TASK.operateType,
        gameId: CONFIG.GAME_ID
      });
      if (res.data?.code === 1000) results.push('✅ 分享成功');
      else results.push(`❌ 分享失败: ${res.data?.message || JSON.stringify(res.data)}`);
    } catch (err) {
      results.push(`❌ 分享异常: ${err.message}`);
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
  }
  return results;
}

// ========= 每日发帖（狗屁不通生成器）=========
// 咸豆任务「每日发表图文帖/视频帖1次」(taskId 3031) 只认真发主贴，回复不算。
// 发纯文字帖即可：{ title, content, labelId }，注意别带 gameId 等多余字段（会 1018）。
const BULLSHIT_DATA = {
  leads: [
    '我们不得不面对一个非常尴尬的事实，那就是，{}',
    '所谓{}，关键是{}需要如何写。',
    '要想清楚，{}，到底是一种怎么样的存在。',
    '了解清楚{}到底是一种怎么样的存在，是解决一切问题的关键。',
    '就我个人来说，{}对我的意义，不能不说非常重大。',
    '{}因何而发生？',
    '既然如此，{}',
    '从这个角度来看，{}',
    '{}的发生，到底需要如何做到，不{}的发生，又会如何产生。',
    '生活中，若{}出现了，我们就不得不考虑它出现了的事实。'
  ],
  tails: [
    '，到底应该如何实现。',
    '，发生了会如何，不发生又会如何。',
    '，我们一般认为，抓住了问题的关键，其他一切则会迎刃而解。',
    '，这句话语虽然很短，但令我浮想联翩。',
    '，这不禁令我深思。',
    '，我希望诸位也能好好地体会这句话。'
  ],
  famous: [
    ['罗曼·罗兰', '世界上只有一种真正的英雄主义，那就是认清生活的真相后依然热爱生活。'],
    ['王尔德', '爱自己是终身浪漫的开始。'],
    ['加缪', '在隆冬，我终于知道，我身上有一个不可战胜的夏天。'],
    ['泰戈尔', '世界以痛吻我，要我报之以歌。'],
    ['尼采', '每一个不曾起舞的日子，都是对生命的辜负。'],
    ['鲁迅', '无穷的远方，无数的人们，都和我有关。'],
    ['莎士比亚', '凡是过往，皆为序章。'],
    ['海明威', '这个世界如此美好，值得人们为它奋斗。'],
    ['村上春树', '暴风雨结束后，你不会记得自己是怎样活下来的。'],
    ['三毛', '心之何如，有似万丈迷津，遥亘千里，其中并无舟子可以渡人。']
  ]
};

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function makeDailyPostTitle(date = new Date()) {
  return `${CONFIG.POST.TITLE_PREFIX}-${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

// 拼一段「狗屁不通」的短文：主题句 + 名言 + 主题句，重复到够长
function buildBullshitEssay(topic = '水贴') {
  let pool = [];
  const nextLead = () => {
    if (!pool.length) pool = shuffle([...BULLSHIT_DATA.leads]);
    return pool.pop();
  };
  const sentence = () => {
    const lead = nextLead().replace(/\{\}/g, topic);
    // 只有以「，」或未结束的句子才补尾巴，避免出现两个句号
    return /[。？！]$/.test(lead) ? lead : lead.replace(/[，,]$/, '') + pickRandom(BULLSHIT_DATA.tails);
  };
  const quote = () => {
    const [author, text] = pickRandom(BULLSHIT_DATA.famous);
    return `正如${author}所说，${text}`;
  };
  const paragraph = () => {
    const lines = [sentence(), Math.random() < 0.45 ? quote() : sentence(), sentence()];
    return lines.join('');
  };

  let content = '';
  for (let i = 0; i < 3; i++) content += (i ? '\n\n' : '') + paragraph();
  while (content.length < CONFIG.POST.MIN_CHARS) content += '\n\n' + paragraph();
  return content;
}

function readJsonCache(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { return {}; }
}

function writeJsonCache(file, data) {
  try { fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8'); } catch (_) { /* 忽略写入失败 */ }
}

async function executePostTask(apiXhInstance, account, taskInfo) {
  const result = { ok: false, message: '', title: '', code: null, progress: '' };
  if (!CONFIG.POST.ENABLED) { result.message = '已关闭（SGS_POST=0）'; return result; }
  if (account.mode !== 'app') {
    result.message = '需要 APP 端 token，小程序模式没有发帖权限';
    return result;
  }
  if (taskInfo && taskInfo.status >= CONFIG.TASK_STATUS.COMPLETED) {
    result.ok = true;
    result.message = '今日已发过（任务已完成）';
    return result;
  }

  const today = new Date().toISOString().slice(0, 10);
  const cache = readJsonCache(CONFIG.POST.CACHE_FILE);
  if (CONFIG.POST.ONCE_PER_DAY && cache[account.name] === today) {
    result.ok = true;
    result.message = '今日已发过（本地记录）';
    return result;
  }

  const title = makeDailyPostTitle();
  const content = buildBullshitEssay();
  // 服务端要的是 Slate 富文本 JSON 数组字符串；纯文本会被误判成 1023 发帖限额
  const richContent = JSON.stringify([{ children: [{ text: content }], type: 'paragraph' }]);
  result.title = title;
  log('info', `执行发帖任务：《${title}》 ${content.length} 字，板块 ${CONFIG.POST.LABEL_NAME}`, account.name);

  try {
    for (let attempt = 0; attempt <= CONFIG.POST.RATE_LIMIT_RETRY; attempt++) {
      const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.POST.SEND_PATH, {
        title,
        content: richContent,
        labelId: CONFIG.POST.LABEL_ID,
        gameId: Number(CONFIG.GAME_ID)
      });
      const code = res.data?.code;
      result.code = code;
      if (code === 1000) {
        result.ok = true;
        result.message = '发布成功';
        cache[account.name] = today;
        writeJsonCache(CONFIG.POST.CACHE_FILE, cache);
        log('success', `发帖成功：《${title}》`, account.name);
        break;
      }
      if (code === 1023) {
        // 等级/时段限流：多半是今天已经发过。不写本地缓存，留待下次运行再试（任务状态才是准的）
        result.message = res.data?.message || '发帖数量已达上限';
        log('info', `发帖跳过：${result.message}`, account.name);
        break;
      }
      result.message = res.data?.message || `接口返回 code ${code}`;
      // 评论后过早发帖会被限流（「操作太快了, 休息一下吧」）：等一会儿重试，别把每天第一轮白白浪费
      if (attempt < CONFIG.POST.RATE_LIMIT_RETRY && /操作太快|休息一下|操作频繁|稍后再试/.test(String(result.message))) {
        log('info', `发帖被限流：${result.message}，${Math.round(CONFIG.POST.RATE_LIMIT_WAIT_MS / 1000)} 秒后重试（${attempt + 1}/${CONFIG.POST.RATE_LIMIT_RETRY}）`, account.name);
        await sleep(CONFIG.POST.RATE_LIMIT_WAIT_MS);
        // 等待期间别处可能已经发过了：重试前复查任务状态，已完成就不重发
        try {
          const retryAnalysis = analyzeTasks(await getTaskList(apiXhInstance, account));
          const retryTask = pickDailyTask(retryAnalysis, CONFIG.KEY_TASKS.POST_1, CONFIG.KEY_TASKS.POST_RE);
          if (retryTask && retryTask.status >= CONFIG.TASK_STATUS.COMPLETED) {
            result.ok = true;
            result.message = '今日已发过（任务已完成）';
            log('info', '发帖任务已完成，取消重试', account.name);
            break;
          }
        } catch (_) { /* 查询失败就照常重试 */ }
        continue;
      }
      log('warning', `发帖失败：${result.message}`, account.name);
      break;
    }
  } catch (err) {
    result.message = err.message;
    log('warning', `发帖异常：${err.message}`, account.name);
  }

  // 复查任务进度（服务端有延迟，拿不到就下次运行再看）
  try {
    await sleep(1500);
    const analysis = analyzeTasks(await getTaskList(apiXhInstance, account));
    const task = pickDailyTask(analysis, CONFIG.KEY_TASKS.POST_1, CONFIG.KEY_TASKS.POST_RE);
    if (task) {
      result.progress = `${task.progress}/${task.target}`;
      log('info', `发帖任务进度：${result.progress}`, account.name);
    }
  } catch (_) { /* 忽略复查失败 */ }
  return result;
}

async function claimAllRewards(apiXhInstance, account, tasks = []) {
  const results = [];
  let claimed = 0;
  for (const t of tasks) {
    if (!t || !t.canClaim || !t.taskProgressId) continue;
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', '/task/sgxh-task/getReward', { taskProgressId: t.taskProgressId });
      if (res.data?.code === 1000) { results.push(`✅ 任务 ${t.id} 奖励领取成功`); claimed++; }
      else if (res.data?.code === 4003) results.push(`ℹ️ 任务 ${t.id} 奖励已领取`);
      else results.push(`❌ 任务 ${t.id} 奖励领取失败: ${res.data?.message || JSON.stringify(res.data)}`);
    } catch (err) {
      results.push(`❌ 任务 ${t.id} 奖励领取异常: ${err.message}`);
    }
    await sleep(CONFIG.REQUEST_INTERVAL);
  }
  return { results, claimed };
}

// ========= 答题英雄（笔墨演武）=========
// 说明：答题页是服务端直出的 H5，题目（含正确选项序号 answer）就在页面数据里，
// 客户端只需在答完 10 题时 POST 一次 answers 数组，所以这里可以纯接口完成。
function decodeJwtPayload(token) {
  try {
    const part = String(token).split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  } catch (_) {
    return null;
  }
}

// 答题页只认 APP 端 token：检查有没有、有没有过期
function checkAppToken(appToken) {
  if (!appToken) {
    return { ok: false, message: '需要 APP 端 token（SGS_TOKENS 第 4 段），小程序 token 取不到题目' };
  }
  const payload = decodeJwtPayload(appToken);
  if (!payload || !payload.exp) return { ok: true };   // 解不开就当没信息，交给服务端判断
  const leftMs = payload.exp * 1000 - Date.now();
  if (leftMs <= 0) {
    return { ok: false, message: 'APP token 已过期，请更新 SGS_TOKENS 第 4 段' };
  }
  const hours = Math.floor(leftMs / 3600000);
  return { ok: true, expiringSoon: hours < 24, message: `还有约 ${hours} 小时过期，记得更新` };
}

function decryptH5Payload(payload) {
  const key = Buffer.from(CONFIG.QUIZ.AES_KEY, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-cbc', key, key.subarray(0, 16));
  const text = Buffer.concat([decipher.update(payload, 'base64'), decipher.final()]).toString('utf8');
  return JSON.parse(text);
}

// H5 接口可能返回加密串（App-Code 1），也可能返回明文 JSON（App-Code 2），两种都兼容
function normalizeH5Body(body) {
  if (body === null || body === undefined) return null;
  if (typeof body === 'object') return body;
  if (typeof body !== 'string') return null;
  const text = body.trim();
  if (text.startsWith('{') || text.startsWith('[')) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
  try {
    return decryptH5Payload(text);
  } catch (err) {
    try { return JSON.parse(text); } catch (_) { return null; }
  }
}

function isH5Ok(body) {
  return Boolean(body) && (body.code === 0 || body.code === 1000 || body.success === true);
}

// 从答题页的 Next flight 数据里取出题目数组
function extractQuizQuestions(html) {
  if (typeof html !== 'string' || !html) return null;
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try { parts.push(JSON.parse(m[1])); } catch (_) { /* 跳过坏片段 */ }
  }
  const flight = parts.join('\n');
  const key = '"data":[';
  const start = flight.indexOf(key);
  if (start < 0) return null;

  // 从 '[' 开始做括号配平，注意跳过字符串里的括号和转义引号
  let i = start + key.length - 1;
  let depth = 0, inStr = false, esc = false;
  for (; i < flight.length; i++) {
    const ch = flight[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '[' || ch === '{') depth++;
    else if (ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) { i++; break; }
    }
  }
  let data;
  try { data = JSON.parse(flight.slice(start + key.length - 1, i)); } catch (err) { return null; }
  if (!Array.isArray(data) || !data.length) return null;

  return data.map((q, idx) => {
    let options = [];
    try { options = JSON.parse(q.options); } catch (_) { options = []; }
    return {
      index: idx + 1,
      question: q.question,
      options,
      answer: Number(q.answer),
      author: q.user_name || ''
    };
  }).filter(q => q.question && q.options.length && q.answer >= 1 && q.answer <= q.options.length);
}

async function getQuizInfo(apiXhInstance, account) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.QUIZ.INFO_PATH);
    const body = normalizeH5Body(res.data);
    if (!body) return null;
    if (!isH5Ok(body)) {
      log('warning', `答题信息获取失败: ${body.msg || body.message || JSON.stringify(body).slice(0, 120)}`, account.name);
      return null;
    }
    return body.data || null;
  } catch (err) {
    log('warning', `答题信息获取异常: ${err.message}`, account.name);
    return null;
  }
}

function readQuizCache() {
  if (!CONFIG.QUIZ.USE_CACHE) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG.QUIZ.CACHE_FILE, 'utf8'));
    const today = new Date().toISOString().slice(0, 10);
    if (raw && raw.date === today && Array.isArray(raw.questions) && raw.questions.length) {
      return raw.questions;
    }
  } catch (_) { /* 没有缓存或已损坏 */ }
  return null;
}

function writeQuizCache(questions) {
  if (!CONFIG.QUIZ.USE_CACHE) return;
  try {
    fs.writeFileSync(CONFIG.QUIZ.CACHE_FILE, JSON.stringify({
      date: new Date().toISOString().slice(0, 10),
      questions
    }, null, 2), 'utf8');
  } catch (err) {
    log('warning', `答题缓存写入失败: ${err.message}`);
  }
}

// 拉取当日题目：优先用当天缓存，避免重复消耗挑战次数
async function fetchQuizQuestions(account) {
  const cached = readQuizCache();
  if (cached) {
    log('info', `使用今日缓存的题目（${cached.length} 题），不再消耗挑战次数`, account.name);
    return cached;
  }
  // 答题页是 SSR 的，需要带 token：cookie sessionid（线上）/ URL 参数（小程序内嵌）都带上
  const quizToken = account.appToken || account.token;
  const url = `${CONFIG.QUIZ.H5_URL}?c=${CONFIG.APP_CODE}&token=${encodeURIComponent(quizToken)}`;
  const res = await requestWithRetry(axios.create({
    timeout: CONFIG.REQUEST_TIMEOUT,
    headers: {
      'Cookie': `sessionid=${quizToken}`,
      'Authorization': `Bearer ${quizToken}`,
      'App-Code': CONFIG.APP_CODE,
      'App-System': 'weixin',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
    }
  }), 'get', url);
  const questions = extractQuizQuestions(res.data);
  if (!questions) return null;
  writeQuizCache(questions);
  return questions;
}

async function submitQuizAnswers(apiXhInstance, account, answers) {
  const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.QUIZ.SUBMIT_PATH, { answers });
  const body = normalizeH5Body(res.data);
  if (!body) return { ok: false, message: '无法解析响应' };
  if (!isH5Ok(body)) return { ok: false, message: body.msg || body.message || JSON.stringify(body).slice(0, 120) };
  return { ok: true, data: body.data || {} };
}

async function claimQuizBonus(apiXhInstance, account) {
  try {
    const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.QUIZ.BONUS_PATH, {});
    const body = normalizeH5Body(res.data);
    if (!body) return { ok: false, message: '无法解析响应' };
    if (!isH5Ok(body)) return { ok: false, message: body.msg || body.message || '领取失败' };
    return { ok: true, data: body.data || {} };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

async function runQuizTask(apiXhInstance, account) {
  const result = { ok: false, rounds: 0, value: 0, coin: 0, answers: 0, bonus: 0, message: '' };
  if (!CONFIG.QUIZ.ENABLED) return result;

  // 答题页是 APP 的 SSR 页面，只认 APP 端 token（小程序 token 拿不到题目）
  const appTokenState = checkAppToken(account.appToken);
  if (!appTokenState.ok) {
    log('warning', `答题跳过：${appTokenState.message}`, account.name);
    result.message = appTokenState.message;
    return result;
  }
  if (appTokenState.expiringSoon) {
    log('warning', `答题用的 APP token ${appTokenState.message}`, account.name);
  }

  const info = await getQuizInfo(apiXhInstance, account);
  if (!info) { result.message = '题目信息不可用'; return result; }

  log('info', `答题进度: 今日 ${info.today_times ?? 0}/${CONFIG.QUIZ.DAILY_LIMIT} 次, 我的贡献 ${info.my_value ?? 0}, 城池耐久 ${info.current_value ?? 0}/${info.total_value ?? 0}`, account.name);

  if (info.is_today_finish) {
    log('info', '今日答题已完成，跳过', account.name);
    result.ok = true;
    result.message = '今日已完成';
    return result;
  }
  // 一天多次运行时的去重：服务端已记录今天答过几轮，够了就不再开新一轮
  if (Number(info.today_times ?? 0) >= CONFIG.QUIZ.DAILY_ROUNDS) {
    log('info', `今日已答 ${info.today_times} 轮（上限 ${CONFIG.QUIZ.DAILY_ROUNDS}），跳过答题`, account.name);
    result.ok = true;
    result.message = `今日已答 ${info.today_times} 轮`;
    return result;
  }
  if ((info.today_times ?? 0) >= CONFIG.QUIZ.DAILY_LIMIT) {
    log('warning', `今日挑战次数已用完（${info.today_times}/${CONFIG.QUIZ.DAILY_LIMIT}）`, account.name);
    result.message = '次数已用完';
    return result;
  }

  const testCount = CONFIG.QUIZ.TEST_ANSWER_COUNT;
  for (let round = 1; round <= CONFIG.QUIZ.MAX_ROUNDS; round++) {
    let questions;
    try {
      questions = await fetchQuizQuestions(account);
    } catch (err) {
      log('warning', `答题页获取失败: ${err.message}`, account.name);
      result.message = err.message;
      return result;
    }
    if (!questions || !questions.length) {
      log('warning', '没拿到题目（可能次数已用完或 token 无效）', account.name);
      result.message = '未获取到题目';
      return result;
    }

    // 测试模式：只答前 N 题就"退出"，不提交，不消耗成绩
    if (testCount > 0 && testCount < questions.length) {
      const partial = questions.slice(0, testCount);
      partial.forEach(q => log('info', `[测试] ${q.index}. ${q.question} → ${'ABCDEFG'[q.answer - 1]}. ${q.options[q.answer - 1]}`, account.name));
      log('info', `测试模式：只答 ${testCount}/${questions.length} 题，未提交（本次不消耗答题成绩）`, account.name);
      result.ok = true;
      result.testMode = true;
      result.answers = testCount;
      result.rounds += 1;
      result.message = `测试模式：答 ${testCount} 题未提交`;
      break;
    }

    const answers = questions.map(q => q.answer);
    log('info', `提交答案 ${answers.map((a, i) => `${i + 1}:${'ABCDEFG'[a - 1]}`).join(' ')}`, account.name);

    const submit = await submitQuizAnswers(apiXhInstance, account, answers);
    if (!submit.ok) {
      log('warning', `答题提交失败: ${submit.message}`, account.name);
      result.message = submit.message;
      return result;
    }
    result.rounds += 1;
    result.answers = questions.length;
    result.value += Number(submit.data.get_value || 0);
    result.coin += Number(submit.data.get_coin || 0);
    log('success', `答题完成：贡献 +${submit.data.get_value || 0}, 咸豆 +${submit.data.get_coin || 0}`, account.name);
    result.ok = true;

    await sleep(CONFIG.REQUEST_INTERVAL);

    // 打满一轮后看是否还有次数，没有就收工
    const latest = await getQuizInfo(apiXhInstance, account);
    if (!latest || latest.is_today_finish || (latest.today_times ?? 0) >= CONFIG.QUIZ.DAILY_LIMIT) break;
  }

  // 城池攻破有额外奖励
  const after = await getQuizInfo(apiXhInstance, account);
  if (after && after.is_bonus) {
    const bonus = await claimQuizBonus(apiXhInstance, account);
    if (bonus.ok) {
      result.bonus = Number(bonus.data.value || bonus.data.coin || 0);
      log('success', `答题奖励领取成功${result.bonus ? `（+${result.bonus}）` : ''}`, account.name);
    } else {
      log('warning', `答题奖励领取失败: ${bonus.message}`, account.name);
    }
  }
  return result;
}

// ========= 每日评论 =========
// 小程序/论坛：POST /api/topics/{id}/replies，正文字段 contents（HS256）
// APP：POST /postings/releaseReply，字段 postId/content/gameId（安卓原生头 + RS256）
function readCommentCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG.COMMENT.CACHE_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (_) { return null; }
}

function writeCommentCache(postId) {
  try {
    fs.writeFileSync(CONFIG.COMMENT.CACHE_FILE, JSON.stringify({
      date: new Date().toISOString().slice(0, 10),
      postId
    }), 'utf8');
  } catch (_) { /* 写不了就算了，不影响主流程 */ }
}

async function postDailyComment({ apiXh, forum }, account, postIds = []) {
  const result = { ok: false, postId: null, text: CONFIG.COMMENT.TEXT, message: '', posted: false, postedAt: 0 };
  if (!CONFIG.COMMENT.ENABLED) { result.message = '已关闭'; return result; }
  if (!postIds.length) { result.message = '没有可用帖子'; return result; }

  const today = new Date().toISOString().slice(0, 10);
  if (CONFIG.COMMENT.ONCE_PER_DAY) {
    const cached = readCommentCache();
    if (cached && cached.date === today) {
      result.ok = true;
      result.postId = cached.postId;
      result.message = '今天已评论过';
      log('info', `今天已在帖子 ${cached.postId} 评论过，跳过`, account.name);
      return result;
    }
  }

  // 服务端幂等：Actions 每次都是全新环境、本地缓存会丢；每日赚币「发表1条评论」
  // 只要不是未开始（-1）就说明今天已评过，直接跳过，保证多轮运行也只发一条。
  try {
    const coinList = await getCoinTaskGroups(apiXh, account);
    const allCoinTasks = coinList && coinList.groups
      ? [].concat(...coinList.groups.map(g => (g && g.taskInfos) || []))
      : [];
    const commentTask = allCoinTasks.find(t => t && /评论/.test(String(t.taskDesc || '')));
    if (commentTask && commentTask.progressStatus !== -1) {
      result.ok = true;
      result.message = '今日评论任务已完成';
      log('info', `每日赚币「${commentTask.taskDesc}」已完成，跳过评论`, account.name);
      return result;
    }
  } catch (_) { /* 查询失败不影响正常评论 */ }

  const postId = postIds[0];
  result.postId = postId;

  // APP 端：帖子服务直接评论（安卓原生头 + RS256），返回 code 1000
  if (account.mode === 'app') {
    log('info', `发表评论「${CONFIG.COMMENT.TEXT}」到帖子 ${postId}（APP 通道）`, account.name);
    try {
      const res = await requestWithRetry(apiXh, 'post', '/postings/releaseReply', {
        postId,
        content: CONFIG.COMMENT.TEXT,
        gameId: Number(CONFIG.GAME_ID),
        replyCommenter: false
      });
      const body = res.data || {};
      if (body.code === 1000) {
        result.ok = true;
        result.posted = true;
        result.postedAt = Date.now();
        writeCommentCache(postId);
        log('success', `评论成功：帖子 ${postId} ← 「${CONFIG.COMMENT.TEXT}」`, account.name);
      } else {
        result.message = body.message || '未知响应';
        log('warning', `评论失败: ${result.message}`, account.name);
      }
    } catch (err) {
      result.message = err.message;
      log('warning', `评论异常: ${err.message}`, account.name);
    }
    return result;
  }

  log('info', `发表评论「${CONFIG.COMMENT.TEXT}」到帖子 ${postId}`, account.name);

  const tryPost = async (payload) => {
    const res = await requestWithRetry(forum, 'post', `/api/topics/${postId}/replies`, payload);
    return res.data || {};
  };

  try {
    let body = await tryPost({ contents: CONFIG.COMMENT.TEXT });
    // 字段名兜底：个别版本用 content 而不是 contents
    if (body && body.code !== 0 && /参数|校验|不能为空|missing/i.test(String(body.msg || body.message || ''))) {
      body = await tryPost({ content: CONFIG.COMMENT.TEXT });
    }
    if (body && body.code === 0) {
      result.ok = true;
      result.posted = true;
      result.postedAt = Date.now();
      writeCommentCache(postId);
      log('success', `评论成功：帖子 ${postId} ← 「${CONFIG.COMMENT.TEXT}」`, account.name);
    } else {
      result.message = (body && (body.msg || body.message)) || '未知响应';
      log('warning', `评论失败: ${result.message}`, account.name);
    }
  } catch (err) {
    result.message = err.message;
    log('warning', `评论异常: ${err.message}`, account.name);
  }
  return result;
}

// ========= 签到福利 · 热力奖励 =========
// 热力横幅：热力值每涨 100 解锁一档奖励，已领取的 received=true，够门槛就能领
async function runHeatTask(apiXhInstance, account) {
  const result = { ok: false, heatValue: 0, claimable: 0, claimed: 0, coin: 0, message: '' };
  if (!CONFIG.HEAT.ENABLED) return result;

  let body;
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.HEAT.PROGRESS_PATH);
    body = normalizeH5Body(res.data);
  } catch (err) {
    log('warning', `热力奖励查询失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!body || !isH5Ok(body) || !body.data) {
    log('info', `热力奖励跳过：${(body && (body.message || body.msg)) || '接口异常'}`, account.name);
    result.message = (body && (body.message || body.msg)) || '接口异常';
    return result;
  }

  const heatValue = Number(body.data.heatValue || 0);
  const rewards = Array.isArray(body.data.rewards) ? body.data.rewards : [];
  result.heatValue = heatValue;

  // 够门槛且没领过的（ui 里还会跳过 id==='last' 的占位项）
  const pending = rewards
    .filter(r => r && r.id !== 'last' && !r.received && Number(r.heatThreshold || 0) <= heatValue)
    .slice(0, CONFIG.HEAT.MAX_CLAIMS);
  result.claimable = pending.length;

  if (!pending.length) {
    // rewards 是按门槛倒序排的，取"未领且高于当前热力值"里门槛最小的那个才是下一档
    const next = rewards
      .filter(r => r && r.id !== 'last' && !r.received && Number(r.heatThreshold || 0) > heatValue)
      .sort((a, b) => Number(a.heatThreshold) - Number(b.heatThreshold))[0];
    log('info', `热力奖励：热力 ${heatValue}，暂无可领取${next ? `（下一档 ${next.heatThreshold}）` : ''}`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `热力奖励：热力 ${heatValue}，可领取 ${pending.length} 个`, account.name);
  for (const reward of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.HEAT.CLAIM_PATH, { id: reward.id });
      const rb = normalizeH5Body(res.data);
      if (rb && isH5Ok(rb)) {
        result.claimed++;
        if (Number(reward.rewardType) === CONFIG.HEAT.REWARD_TYPE_COIN) {
          result.coin += Number(reward.rewardContent || 0);
          log('success', `热力奖励「${reward.rewardTitle}」领取成功 +${reward.rewardContent || 0}咸豆`, account.name);
        } else {
          log('success', `热力奖励「${reward.rewardTitle}」领取成功（游戏内道具，需绑定角色）`, account.name);
        }
      } else {
        log('warning', `热力奖励「${reward.rewardTitle}」领取失败: ${(rb && (rb.message || rb.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `热力奖励「${reward.rewardTitle}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// ========= 公会每日任务 =========
// 签到福利 → 公会福利 → 公会任务 → 每日任务：列表 status=1 可领，逐个 GET 领取
async function getGuildDailyTasks(apiXhInstance, account) {
  const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.GUILD.DAILY_PATH);
  const body = normalizeH5Body(res.data);
  if (!body) return { tasks: null, message: '无法解析响应' };
  if (!isH5Ok(body)) return { tasks: null, message: body.message || body.msg || '接口异常' };
  return { tasks: Array.isArray(body.data) ? body.data : [], message: '' };
}

async function runGuildTask(apiXhInstance, account) {
  const result = { ok: false, total: 0, claimable: 0, claimed: 0, points: 0, message: '' };
  if (!CONFIG.GUILD.ENABLED) return result;

  let list;
  try {
    list = await getGuildDailyTasks(apiXhInstance, account);
  } catch (err) {
    log('warning', `公会任务列表获取失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!list.tasks) {
    log('info', `公会任务跳过：${list.message}`, account.name);
    result.message = list.message;
    return result;
  }

  result.total = list.tasks.length;
  const pending = list.tasks.filter(t => t && t.status === CONFIG.GUILD.STATUS_CLAIMABLE);
  result.claimable = pending.length;
  if (!pending.length) {
    log('info', `公会任务：${result.total} 个任务，暂无可领取`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `公会任务：${result.total} 个，可领取 ${pending.length} 个`, account.name);
  for (const task of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.GUILD.BONUS_PATH, {
        taskId: task.id,
        type: CONFIG.GUILD.DAILY_TYPE
      });
      const body = normalizeH5Body(res.data);
      if (body && isH5Ok(body)) {
        result.claimed++;
        result.points += Number(task.bonusNum || 0);
        log('success', `公会任务「${task.title}」领取成功 +${task.bonusNum || 0}积分`, account.name);
      } else {
        log('warning', `公会任务「${task.title}」领取失败: ${(body && (body.message || body.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `公会任务「${task.title}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// 补跑：进度没走完（手机先手动点过、帖子失效、接口抖动）时，换一批帖子再来一轮
async function topUpDailyTasks(apiXhInstance, forumInstance, account, postIds = []) {
  const analysis = analyzeTasks(await getTaskList(apiXhInstance, account));
  const extra = [];
  const likeTask = pickDailyTask(analysis, CONFIG.KEY_TASKS.LIKE_10, CONFIG.KEY_TASKS.LIKE_RE);
  const viewTask = pickDailyTask(analysis, CONFIG.KEY_TASKS.VIEW_3, CONFIG.KEY_TASKS.VIEW_RE);

  if (getNeedExecuteCount(likeTask) > 0 && postIds.length) {
    log('info', `点赞任务未完成（${likeTask.progress}/${likeTask.target}），补跑`, account.name);
    extra.push(...(await executeLikeTask(apiXhInstance, forumInstance, account, likeTask, postIds)).results);
  }
  if (getNeedExecuteCount(viewTask) > 0 && postIds.length) {
    log('info', `浏览任务未完成（${viewTask.progress}/${viewTask.target}），补跑`, account.name);
    extra.push(...(await executeViewTask(apiXhInstance, forumInstance, account, viewTask, postIds)).results);
  }
  return extra;
}

// 领奖：每日任务和周任务（如 3036 每周战报）都走同一个领奖接口；领取后重新拉一次，服务端有延迟时再补一轮
async function claimUpdatedRewards(apiXhInstance, account) {
  let claimed = 0, analysis = null;
  for (let round = 1; round <= 2; round++) {
    analysis = analyzeTasks(await getTaskList(apiXhInstance, account));
    // 不能只领 analysis.daily：周任务 taskType=2，之前会被漏掉
    const r = await claimAllRewards(apiXhInstance, account, Object.values(analysis.byId));
    claimed += r.claimed;
    if (round === 1) await sleep(1500);
  }
  const remaining = Object.values(analysis.byId)
    .filter(t => t.status < CONFIG.TASK_STATUS.COMPLETED)
    .map(t => `${t.desc || t.id} ${t.progress}/${t.target}`);
  return {
    claimed,
    tasks: { total: analysis.total, completed: analysis.completed },
    remaining
  };
}

// ========= 赚社区币 · 每日赚币 =========
// 我的 → 赚社区币 → 每日赚币：分组列表里 taskClazz=1 那组，progressStatus=1 即可领
async function getCoinTaskGroups(apiXhInstance, account) {
  const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.COIN.LIST_PATH);
  const body = normalizeH5Body(res.data);
  if (!body) return { groups: null, message: '无法解析响应' };
  if (!isH5Ok(body)) return { groups: null, message: body.message || body.msg || '接口异常' };
  return { groups: Array.isArray(body.data) ? body.data : [], message: '' };
}

async function runCoinTask(apiXhInstance, account) {
  const result = { ok: false, total: 0, claimable: 0, claimed: 0, coin: 0, message: '' };
  if (!CONFIG.COIN.ENABLED) return result;

  let list;
  try {
    list = await getCoinTaskGroups(apiXhInstance, account);
  } catch (err) {
    log('warning', `每日赚币任务列表获取失败: ${err.message}`, account.name);
    result.message = err.message;
    return result;
  }
  if (!list.groups) {
    log('info', `每日赚币跳过：${list.message}`, account.name);
    result.message = list.message;
    return result;
  }

  // 优先取"每日赚币"分组；结构变化时退化为扫全部分组
  const group = list.groups.find(g => g && g.taskClazz === CONFIG.COIN.CLAZZ) || null;
  const tasks = group && Array.isArray(group.taskInfos)
    ? group.taskInfos
    : [].concat(...list.groups.map(g => (g && g.taskInfos) || []));

  result.total = tasks.length;
  const pending = tasks.filter(t => t && t.progressStatus === CONFIG.COIN.STATUS_CLAIMABLE && t.taskProgressId);
  result.claimable = pending.length;
  if (!pending.length) {
    log('info', `每日赚币：${result.total} 个任务，暂无可领取`, account.name);
    result.ok = true;
    result.message = '无待领取';
    return result;
  }

  log('info', `每日赚币：${result.total} 个任务，可领取 ${pending.length} 个`, account.name);
  for (const task of pending) {
    try {
      const res = await requestWithRetry(apiXhInstance, 'post', CONFIG.COIN.CLAIM_PATH, {
        taskProgressId: task.taskProgressId
      });
      const body = normalizeH5Body(res.data);
      if (body && isH5Ok(body)) {
        result.claimed++;
        const coin = (task.rewardInfos || [])
          .filter(r => r && r.type === 1)
          .reduce((sum, r) => sum + Number(r.amount || 0), 0);
        result.coin += coin;
        log('success', `每日赚币「${task.taskDesc}」领取成功${coin ? ` +${coin}社区币` : ''}`, account.name);
      } else {
        log('warning', `每日赚币「${task.taskDesc}」领取失败: ${(body && (body.message || body.msg)) || '未知'}`, account.name);
      }
    } catch (err) {
      log('warning', `每日赚币「${task.taskDesc}」领取异常: ${err.message}`, account.name);
    }
    await sleep(800);
  }
  result.ok = result.claimed > 0;
  result.message = result.claimed ? '已领取' : '领取失败';
  return result;
}

// ========= 语聊直播间 · 送互动道具（每日赚币任务） =========
// 直播间网关是自研 Nano WebSocket 协议，不走 HTTP：
//   WS 帧：[1字节类型][3字节大端长度][payload]；type 1 握手(JSON)、type 2 握手确认、type 3 心跳、type 4 业务包。
//   业务包：请求 [0x00][varint msgId][1字节 route 长度][route][protobuf]；
//          响应 [0x04][varint msgId][protobuf]。
// 流程：gate.login → room.join → room.useitem，令牌用 APP 端 token，送道具对象必须是房间里的其他用户。
let voiceWsModule = null;
try { voiceWsModule = require('ws'); } catch (_) { voiceWsModule = null; }

function encodeVoiceVarint(n) {
  let value = BigInt(n);
  if (value < 0n) throw new Error('varint 不支持负数');
  const out = [];
  while (value >= 128n) { out.push(Number(value & 127n) | 0x80); value >>= 7n; }
  out.push(Number(value));
  return Buffer.from(out);
}

function voicePbVarint(field, n) {
  return Buffer.concat([encodeVoiceVarint((field << 3) | 0), encodeVoiceVarint(n)]);
}

function voicePbString(field, str) {
  const b = Buffer.from(String(str), 'utf8');
  return Buffer.concat([encodeVoiceVarint((field << 3) | 2), encodeVoiceVarint(b.length), b]);
}

function voicePbBytes(field, buf) {
  return Buffer.concat([encodeVoiceVarint((field << 3) | 2), encodeVoiceVarint(buf.length), buf]);
}

// 极简 protobuf 解析：只需要读出 code/msg 等标量字段
function decodeVoicePbFields(buf) {
  const fields = [];
  let i = 0;
  function readVarint() {
    let n = 0n, shift = 0n;
    while (i < buf.length) {
      const c = buf[i++];
      n |= BigInt(c & 127) << shift;
      if (!(c & 128)) break;
      shift += 7n;
    }
    return n;
  }
  while (i < buf.length) {
    const tag = Number(readVarint());
    const field = tag >> 3;
    const wire = tag & 7;
    if (wire === 0) fields.push({ field, wire, value: readVarint() });
    else if (wire === 2) { const len = Number(readVarint()); fields.push({ field, wire, value: buf.subarray(i, i + len) }); i += len; }
    else if (wire === 1) { fields.push({ field, wire, value: buf.subarray(i, i + 8) }); i += 8; }
    else if (wire === 5) { fields.push({ field, wire, value: buf.subarray(i, i + 4) }); i += 4; }
    else break;
  }
  return fields;
}

function voicePbNumber(fields, field) {
  const f = fields.find(x => x.field === field);
  return f && typeof f.value === 'bigint' ? Number(f.value) : undefined;
}

function voicePbText(fields, field) {
  const f = fields.find(x => x.field === field);
  return f && Buffer.isBuffer(f.value) ? f.value.toString('utf8') : '';
}

function voiceFrame(type, payload) {
  const body = payload || Buffer.alloc(0);
  const head = Buffer.alloc(4);
  head[0] = type;
  head[1] = (body.length >> 16) & 0xff;
  head[2] = (body.length >> 8) & 0xff;
  head[3] = body.length & 0xff;
  return Buffer.concat([head, body]);
}

function parseVoiceFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 4 <= buf.length) {
    const type = buf[off];
    const len = (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
    if (off + 4 + len > buf.length) break;
    frames.push({ type, payload: buf.subarray(off + 4, off + 4 + len) });
    off += 4 + len;
  }
  return frames;
}

function voiceRequestPacket(msgId, route, payload) {
  const rb = Buffer.from(route, 'utf8');
  return Buffer.concat([Buffer.from([0x00]), encodeVoiceVarint(msgId), Buffer.from([rb.length]), rb, payload || Buffer.alloc(0)]);
}

function decodeVoicePacket(buf) {
  if (!buf || !buf.length) return null;
  const first = buf[0];
  const type = (first >> 1) & 7;
  const compressed = (first & 1) === 1;
  let i = 1;
  function readVarint() {
    let n = 0, shift = 0;
    while (i < buf.length) {
      const c = buf[i++];
      n |= (c & 127) << shift;
      if (!(c & 128)) break;
      shift += 7;
    }
    return n >>> 0;
  }
  const msgId = (type === 0 || type === 2) ? readVarint() : null;
  let route = null;
  if (type !== 2) {
    if (compressed) { i += 2; } else { const len = buf[i++]; route = buf.subarray(i, i + len).toString('utf8'); i += len; }
  }
  return { type, compressed, msgId, route, payload: buf.subarray(i) };
}

// 连接直播间并完成一次赠送；resolve { ok, message }
function voiceRoomSendGift(serverIp, { token, roomId, targetUserId, itemId, timeoutMs = 20000 }) {
  return new Promise((resolve) => {
    if (!voiceWsModule) { resolve({ ok: false, message: '缺少 ws 依赖（请先 npm install）' }); return; }
    let done = false;
    let ws = null;
    const timer = setTimeout(() => finish({ ok: false, message: '连接直播间超时' }), timeoutMs);
    function finish(res) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (ws) ws.close(); } catch (_) {}
      resolve(res);
    }
    try {
      ws = new voiceWsModule(serverIp, { handshakeTimeout: 8000 });
    } catch (err) { finish({ ok: false, message: err.message }); return; }

    ws.on('open', () => {
      const hello = JSON.stringify({ sys: { version: CONFIG.VOICE_CHAT.GATE_VERSION, type: CONFIG.VOICE_CHAT.GATE_TYPE }, user: {} });
      ws.send(voiceFrame(1, Buffer.from(hello, 'utf8')));
    });

    ws.on('message', (data) => {
      if (done) return;
      let buf;
      try { buf = Buffer.isBuffer(data) ? data : Buffer.from(data); } catch (_) { return; }
      for (const frame of parseVoiceFrames(buf)) {
        if (frame.type === 1) {
          let code = 200;
          try {
            const hs = JSON.parse(frame.payload.toString('utf8'));
            if (hs && hs.code !== undefined) code = Number(hs.code);
          } catch (_) { /* 非 JSON 就按成功处理 */ }
          if (code !== 200) { finish({ ok: false, message: `直播间握手失败（code=${code}）` }); return; }
          ws.send(voiceFrame(2));
          ws.send(voiceFrame(4, voiceRequestPacket(1, 'gate.login', voicePbString(1, token))));
        } else if (frame.type === 4) {
          const pkt = decodeVoicePacket(frame.payload);
          if (!pkt || pkt.type !== 2) continue;
          const fields = decodeVoicePbFields(pkt.payload);
          const code = voicePbNumber(fields, 1) ?? 0;
          const msg = voicePbText(fields, 2);
          if (pkt.msgId === 1) {
            if (code !== 0) { finish({ ok: false, message: `直播间登录失败：${msg || code}` }); return; }
            ws.send(voiceFrame(4, voiceRequestPacket(2, 'room.join', voicePbVarint(1, roomId))));
          } else if (pkt.msgId === 2) {
            if (code !== 0) { finish({ ok: false, message: `进入直播间失败：${msg || code}` }); return; }
            const useitem = Buffer.concat([
              voicePbVarint(2, itemId),
              voicePbBytes(3, encodeVoiceVarint(targetUserId))
            ]);
            ws.send(voiceFrame(4, voiceRequestPacket(3, 'room.useitem', useitem)));
          } else if (pkt.msgId === 3) {
            if (code !== 0) { finish({ ok: false, message: `送互动道具失败：${msg || code}` }); return; }
            setTimeout(() => finish({ ok: true, message: '赠送成功' }), 800);
            return;
          }
        }
      }
    });

    ws.on('error', (err) => finish({ ok: false, message: `直播间连接异常：${err.message}` }));
    ws.on('close', () => { if (!done) finish({ ok: false, message: '直播间连接被关闭' }); });
  });
}

function findVoiceChatGiftTask(groups) {
  for (const g of (groups || [])) {
    for (const t of ((g && g.taskInfos) || [])) {
      if (!t) continue;
      if (t.taskId === CONFIG.VOICE_CHAT.TASK_ID || CONFIG.VOICE_CHAT.TASK_RE.test(t.taskDesc || '')) return t;
    }
  }
  return null;
}

async function waitForVoiceChatGiftTask(apiXhInstance, account) {
  const deadline = Date.now() + CONFIG.VOICE_CHAT.TASK_WAIT_MS;
  while (Date.now() < deadline) {
    await sleep(CONFIG.VOICE_CHAT.TASK_POLL_MS);
    try {
      const info = await getCoinTaskGroups(apiXhInstance, account);
      const task = info.groups ? findVoiceChatGiftTask(info.groups) : null;
      if (task && (task.progressStatus === CONFIG.COIN.STATUS_CLAIMABLE || task.progressStatus === CONFIG.COIN.STATUS_CLAIMED)) return task;
    } catch (_) { /* 继续轮询 */ }
  }
  return null;
}

async function runVoiceChatTask(apiXhInstance, account) {
  const out = { ok: false, sent: false, message: '' };
  if (!CONFIG.VOICE_CHAT.ENABLED) { out.ok = true; out.message = '已关闭'; return out; }
  const token = account.appToken || (account.mode === 'app' ? account.token : '');
  if (!token) { out.ok = true; out.message = '需要 APP 端 token'; return out; }
  const tokenPayload = decodeJwtPayload(token) || {};
  const selfId = Number(tokenPayload.userId || tokenPayload.sub || 0);
  if (!selfId) { out.message = '无法从 token 解析用户ID'; return out; }

  // 今天已经领过（或已可领）就不用再送道具了
  let groups = null;
  try {
    const info = await getCoinTaskGroups(apiXhInstance, account);
    if (info.groups) groups = info.groups;
  } catch (err) {
    log('warning', `语聊送礼：任务列表获取失败: ${err.message}`, account.name);
  }
  if (groups) {
    const cur = findVoiceChatGiftTask(groups);
    if (cur && cur.progressStatus === CONFIG.COIN.STATUS_CLAIMED) { out.ok = true; out.message = '今日已领取'; return out; }
    if (cur && cur.progressStatus === CONFIG.COIN.STATUS_CLAIMABLE) { out.ok = true; out.message = '今日奖励已可领取'; return out; }
    if (cur && Number(cur.targetProgressValue) > 0 && Number(cur.currentProgressValue) >= Number(cur.targetProgressValue)) {
      out.ok = true; out.message = '今日已送过互动道具（等待结算）'; return out;
    }
  }

  // 直播间列表（只取有在线人数的）
  let rooms = [];
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.VOICE_CHAT.LIST_PATH, { gameId: CONFIG.VOICE_CHAT.GAME_ID, page: 1, pageSize: CONFIG.VOICE_CHAT.PAGE_SIZE });
    const body = normalizeH5Body(res.data);
    if (!isH5Ok(body)) { out.message = `直播间列表失败：${(body && (body.message || body.msg)) || '接口异常'}`; return out; }
    const data = body.data || {};
    rooms = Array.isArray(data.list) ? data.list : (Array.isArray(data) ? data : []);
  } catch (err) { out.message = err.message; return out; }
  rooms = rooms.filter(r => r && Number(r.onlineCount ?? r.onlineNum ?? 0) > 0);
  if (!rooms.length) { out.ok = true; out.message = '没有开启中的直播间'; return out; }

  // 找一个已拥有的互动道具
  let item = null;
  try {
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.VOICE_CHAT.PROP_LIST_PATH, { gameId: CONFIG.VOICE_CHAT.GAME_ID });
    const body = normalizeH5Body(res.data);
    const propGroups = body && Array.isArray(body.data) ? body.data : [];
    const propGroup = propGroups.find(g => g && (g.typeId === 1 || /互动道具/.test(g.typeName || ''))) || propGroups[0];
    const items = (propGroup && propGroup.list) || [];
    item = items.find(x => x && Number(x.haveNum) > 0);
  } catch (err) { log('warning', `语聊送礼：道具列表获取失败: ${err.message}`, account.name); }
  if (!item) { out.message = '没有可用的互动道具'; return out; }
  const itemName = String(item.name || '').replace(/\t/g, '').trim();

  for (const room of rooms.slice(0, CONFIG.VOICE_CHAT.MAX_ROOMS)) {
    let detail;
    try {
      const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.VOICE_CHAT.DETAIL_PATH, { gameId: CONFIG.VOICE_CHAT.GAME_ID, roomId: room.id });
      const body = normalizeH5Body(res.data);
      if (!isH5Ok(body) || !body.data) continue;
      detail = body.data;
    } catch (err) {
      log('warning', `语聊送礼：房间 ${room.id} 详情获取失败: ${err.message}`, account.name);
      continue;
    }
    if (!detail.serverIp) continue;
    const targetId = (detail.userIds || []).map(Number).find(id => id && id !== selfId);
    if (!targetId) continue;             // 房间里只有自己
    const title = String(detail.title || room.title || room.id);
    log('info', `语聊送礼：进入直播间「${title}」，给 ${targetId} 送「${itemName}」`, account.name);
    const sent = await voiceRoomSendGift(detail.serverIp, {
      token,
      roomId: Number(detail.id || room.id),
      targetUserId: targetId,
      itemId: Number(item.id),
      timeoutMs: CONFIG.VOICE_CHAT.WS_TIMEOUT_MS
    });
    if (sent.ok) {
      out.ok = true;
      out.sent = true;
      out.message = `直播间「${title}」向 ${targetId} 赠送「${itemName}」`;
      log('success', `语聊送礼：${out.message}`, account.name);
      const task = await waitForVoiceChatGiftTask(apiXhInstance, account);
      if (task) log('success', `语聊送礼：每日赚币任务已${task.progressStatus === CONFIG.COIN.STATUS_CLAIMED ? '领取' : '可领取'}`, account.name);
      else log('info', '语聊送礼：任务状态暂未更新，后续运行会再检查', account.name);
      return out;
    }
    log('warning', `语聊送礼：房间「${title}」失败: ${sent.message}`, account.name);
    await sleep(600);
  }
  out.ok = true;
  out.message = '没有可送礼的直播间（房间内没有其他用户）';
  return out;
}

// ========= 喵喵代理人（蒸蒸茶馆 → 来养猫!）· 派遣 =========
// 状态：idle（可派遣）→ out（游历中 dispatching=true）→ 结束后 rewardPending=true
// 每日按「故事数」限次：1/3/6/12 小时 = 1/2/3/4 个故事，上限 4 个；派遣同时消耗积分。
async function getPetStatus(actInstance, account) {
  const res = await requestWithRetry(actInstance, 'post', CONFIG.PET.STATUS_PATH, {});
  const body = normalizeH5Body(res.data);
  if (!body || !isH5Ok(body)) throw new Error((body && (body.message || body.msg)) || '派遣状态获取失败');
  return body.data || {};
}

async function getPetPoints(actInstance, account) {
  try {
    const res = await requestWithRetry(actInstance, 'get', CONFIG.PET.POINTS_PATH);
    const body = normalizeH5Body(res.data);
    return isH5Ok(body) ? Number((body.data || {}).balance || 0) : 0;
  } catch (err) {
    log('warning', `喵喵代理人：积分获取失败 ${err.message}`, account.name);
    return 0;
  }
}

// 挑最多 3 件食物：品质高的优先，同品质先带数量少的（把多的留到下次）
async function pickPetFoods(actInstance, account) {
  try {
    const res = await requestWithRetry(actInstance, 'get', CONFIG.PET.ITEMS_PATH);
    const body = normalizeH5Body(res.data);
    if (!isH5Ok(body)) return [];
    const order = CONFIG.PET.LEVEL_ORDER;
    return (body.data || [])
      .filter(x => x && x.type === 'food' && Number(x.quantity) > 0)
      .sort((a, b) => (order[b.level] || 0) - (order[a.level] || 0) || Number(a.quantity) - Number(b.quantity))
      .slice(0, CONFIG.PET.CARRY_MAX)
      .map(x => x.itemId);
  } catch (err) {
    log('warning', `喵喵代理人：食物获取失败 ${err.message}`, account.name);
    return [];
  }
}

function formatDuration(seconds) {
  const totalMin = Math.max(0, Math.round((Number(seconds) || 0) / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h} 小时${m ? ` ${m} 分` : ''}` : `${m} 分`;
}

async function claimPetReward(actInstance, account, missionId) {
  // missionId 可选：不传时服务端领取最早一条待领记录；相邀派遣结束后必须带上该次 missionId，
  // 否则会返回「暂无可领取奖励」（实测 2026-12-28，invite missionId=120420）。
  const payload = missionId ? { missionId } : {};
  const res = await requestWithRetry(actInstance, 'post', CONFIG.PET.CLAIM_PATH, payload);
  const body = normalizeH5Body(res.data);
  if (!isH5Ok(body)) return { claimed: false, message: (body && (body.message || body.msg)) || '领取失败' };
  const data = body.data || {};
  const items = Array.isArray(data.items) ? data.items : (Array.isArray(data.rewardItems) ? data.rewardItems : []);
  const names = items.map(i => `${i.name || i.itemName || '道具'}x${i.quantity || i.count || 1}`);
  if (Number(data.coin) > 0) names.push(`${data.coin} 社区币`);
  if (Number(data.wood) > 0) names.push(`${data.wood} 木材`);
  if (Number(data.rewardCoin) > 0) names.push(`${data.rewardCoin} 积分`);
  if (Number(data.rewardWood) > 0) names.push(`${data.rewardWood} 木材`);
  const suffix = data.alreadyClaimed ? '（此前已领）' : '';
  return { claimed: true, message: (names.length ? `+${names.join('、')}` : '已领取') + suffix };
}

async function getCatFoodBalance(actInstance, account) {
  const res = await requestWithRetry(actInstance, 'get', CONFIG.PET.FOOD_PATH);
  const body = normalizeH5Body(res.data);
  if (!isH5Ok(body)) return 0;
  return Math.max(0, Number((body.data || {}).balance || 0));
}

async function getPetDimensions(actInstance, account) {
  try {
    const res = await requestWithRetry(actInstance, 'get', CONFIG.PET.DIM_PATH);
    const body = normalizeH5Body(res.data);
    return isH5Ok(body) ? (body.data || {}) : {};
  } catch (err) {
    return {};
  }
}

// 每天 5 只猫粮，喂给当前数值最低的一维（只在服务端支持的维度里选，财富已排除）
async function feedCatFood(actInstance, account) {
  const balance = await getCatFoodBalance(actInstance, account);
  if (balance <= 0) return { fed: 0, message: '今日猫粮已喂完' };
  const dims = await getPetDimensions(actInstance, account);
  const candidates = [...CONFIG.PET.DIMENSIONS].sort(
    (a, b) => Number(dims[a] || 0) - Number(dims[b] || 0)
  );
  let lastMessage = '';
  for (const dimension of candidates) {
    const res = await requestWithRetry(actInstance, 'post', CONFIG.PET.FEED_PATH, {
      dimension,
      quantity: balance
    });
    const body = normalizeH5Body(res.data);
    if (isH5Ok(body)) {
      const name = CONFIG.PET.DIM_NAMES[dimension] || dimension;
      return { fed: balance, dimension, message: `喂食 ${balance} 只猫粮（${name} +${balance}）` };
    }
    lastMessage = (body && (body.message || body.msg)) || '喂食失败';
    // 兜底：万一以后某个维度也被服务端禁用，换下一个维度再试一次
    if (!/不支持.*喂养/.test(lastMessage)) break;
    await sleep(400);
  }
  return { fed: 0, message: lastMessage };
}

async function executePetTask(actInstance, account) {
  const result = { ok: false, dispatched: false, hours: 0, cost: 0, returnTime: '', claimed: '', fed: 0, fedMessage: '', message: '' };
  if (!CONFIG.PET.ENABLED) { result.message = '已关闭（SGS_PET=0）'; return result; }
  if (account.mode !== 'app') { result.message = '仅 APP 模式可用'; return result; }

  try {
    // ⓪ 先喂猫：每日 5 只猫粮，全部喂给当前最低的一维
    //    走猫页的 H5 通道（App-System: h5），与用户手动喂食同一条链路：
    //    Android 通道喂食虽然扣粮/加属性，但「每日喂食任务」进度不会刷新，
    //    要等用户打开 APP（触发每日登录）才补算，导致成就里一直显示待领取。
    const petH5 = createPetH5Instance(account);
    const feed = await feedCatFood(petH5, account);
    if (feed.fed > 0) {
      result.fed = feed.fed;
      result.fedMessage = feed.message;
      log('success', `喵喵代理人：${feed.message}`, account.name);
      await sleep(800);
    } else if (feed.message) {
      log('info', `喵喵代理人：${feed.message}`, account.name);
    }

    let status = await getPetStatus(actInstance, account);

    // ① 派遣结束待领奖（小猫右边那个奖励，领完就消失）
    const finished = Boolean(status.rewardPending) ||
      (status.missionStatus && status.missionStatus !== 'idle' && !status.dispatching);
    if (finished) {
      const claim = await claimPetReward(actInstance, account, status.missionId);
      if (claim.claimed) {
        result.claimed = claim.message;
        log('success', `喵喵代理人：领取派遣奖励 ${claim.message}`, account.name);
        await sleep(800);
        status = await getPetStatus(actInstance, account);
      } else {
        log('info', `喵喵代理人：暂无派遣奖励可领（${claim.message}）`, account.name);
      }
    }

    // ② 还在游历：这轮没法再派
    if (status.dispatching) {
      result.ok = true;
      result.message = `派遣中，剩余 ${formatDuration(status.remainingDuration)}`;
      log('info', `喵喵代理人：${result.message}`, account.name);
      return result;
    }

    // ③ 时长按偏好从短到长挑：优先 1h，性价比最高（也方便一天内多次派遣）
    const points = await getPetPoints(actInstance, account);
    const pref = CONFIG.PET.HOURS_PREFERENCE;
    const rank = (h) => {
      const i = pref.indexOf(Number(h));
      return i === -1 ? pref.length : i;
    };
    const durations = (status.durations || [])
      .filter(d => d && d.selectable !== false)
      .sort((a, b) => rank(a.hours) - rank(b.hours));
    const remainingStories = Number(status.remainingStoryCount ?? status.dailyStoryLimit ?? 0);
    const pick = durations.find(d => Number(d.storyCount) <= remainingStories && Number(d.pointsCost) <= points);
    if (!pick) {
      result.ok = true;
      result.message = remainingStories <= 0
        ? '今日派遣次数已用完'
        : `积分不足（${points}），今日还剩 ${remainingStories} 个故事`;
      log('info', `喵喵代理人：${result.message}`, account.name);
      return result;
    }

    // ④ 带上食物派出
    const carriedItemIds = await pickPetFoods(actInstance, account);
    const res = await requestWithRetry(actInstance, 'post', CONFIG.PET.DISPATCH_PATH, {
      duration: Number(pick.hours),
      carriedItemIds
    });
    const body = normalizeH5Body(res.data);
    if (!isH5Ok(body)) {
      result.message = (body && (body.message || body.msg)) || '派遣失败';
      log('warning', `喵喵代理人：派遣失败 ${result.message}`, account.name);
      return result;
    }

    const data = body.data || {};
    result.ok = true;
    result.dispatched = true;
    result.hours = Number(data.duration || pick.hours);
    result.cost = Number(data.pointsCost || pick.pointsCost || 0);
    result.returnTime = data.returnTime || '';
    result.message = `派出 ${result.hours} 小时${result.returnTime ? `，${result.returnTime} 返回` : ''}${carriedItemIds.length ? `，携带 ${carriedItemIds.length} 件食物` : ''}`;
    log('success', `喵喵代理人：${result.message}（-${result.cost} 积分）`, account.name);
    return result;
  } catch (err) {
    result.message = err.message;
    log('warning', `喵喵代理人异常: ${err.message}`, account.name);
    return result;
  }
}

// ========= 喵喵成就任务（日常/月常）领取 + 每日「对话」 =========
// 「每日首次登录 +30 积分」的触发点是 GET companion/profile：H5 加载宠物资料时调用，实测首次调用余额 0→30。
// 之前以为 page-view/popup 会发积分，实测都不发；popup 只负责当日奖励弹窗/告知。
// 这里先拉 companion/profile 触发每日登录，再走弹窗/告知流程；聊天前仍会查 points/balance 兜底。
async function collectPetDailyReward(account) {
  const out = { ok: false, granted: false, items: 0, message: '' };
  const h5 = createPetH5Instance(account);
  try {
    try {
      await requestWithRetry(h5, 'get', CONFIG.PET_ACHIEVEMENT.COMPANION_PROFILE_PATH, {
        gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID
      });
    } catch (err) {
      log('warning', `喵喵每日登录：拉取宠物资料失败：${err.message}`, account.name);
    }
    const res = await requestWithRetry(h5, 'get', CONFIG.PET_ACHIEVEMENT.DAILY_REWARD_PATH, {
      gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID
    });
    const body = normalizeH5Body(res.data);
    if (!isH5Ok(body)) {
      out.message = (body && (body.message || body.msg)) || '每日登录奖励获取失败';
      return out;
    }
    const data = body.data || {};
    out.ok = true;
    out.granted = Boolean(data.shouldPopup);
    const items = Array.isArray(data.items) ? data.items : [];
    out.items = items.reduce((n, it) => n + Number(it.quantity || 0), 0);
    if (out.granted) {
      const text = items.map(it => `${it.name}×${it.quantity ?? 1}`).join('、');
      log('info', `喵喵每日登录弹窗：${text || '今日奖励'}（shouldPopup）`, account.name);
      // 标记当日奖励已告知，避免 APP 里再次弹窗（失败不影响已发奖励）
      await h5.request({
        url: CONFIG.PET_ACHIEVEMENT.DAILY_REWARD_NOTIFIED_PATH,
        method: 'post',
        params: { gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID },
        timeout: CONFIG.REQUEST_TIMEOUT
      }).catch(() => {});
    }
  } catch (err) {
    out.message = err.message;
  }
  return out;
}

async function getPetAchievementTasks(h5, account) {
  const res = await requestWithRetry(h5, 'get', CONFIG.PET_ACHIEVEMENT.TASK_LIST_PATH, {
    gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID
  });
  const body = normalizeH5Body(res.data);
  if (!isH5Ok(body)) throw new Error((body && (body.message || body.msg)) || '成就任务列表获取失败');
  return Array.isArray(body.data) ? body.data : [];
}

// 发一条「对话」：服务端回 SSE（RUN_STARTED / TEXT_MESSAGE_CONTENT / …），读完即计入次数
async function sendPetChatMessage(h5, account, message) {
  const res = await h5.post(CONFIG.PET_ACHIEVEMENT.CHAT_STREAM_PATH, { message }, {
    timeout: 60000,
    responseType: 'text',
    headers: { Accept: 'text/event-stream' }
  });
  const text = typeof res.data === 'string' ? res.data : JSON.stringify(res.data || '');
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    let body = null;
    try { body = JSON.parse(trimmed); } catch (_) { body = null; }
    if (body && body.code && body.code !== 1000) {
      throw new Error(body.message || body.msg || `对话失败（${body.code}）`);
    }
  }
  const deltas = [];
  const re = /"delta":"((?:[^"\\]|\\.)*)"/g;
  let m;
  while ((m = re.exec(text))) {
    try { deltas.push(JSON.parse(`"${m[1]}"`)); } catch (_) { deltas.push(m[1]); }
  }
  const reply = deltas.join('').replace(/\s+/g, ' ').trim();
  if (/积分不够|去攒点积分/.test(reply)) {
    throw new Error(reply.slice(0, 60));
  }
  return reply.slice(0, 60);
}

async function runPetAchievementTask(account) {
  const out = { ok: false, chatted: 0, claimed: 0, coin: 0, items: 0, points: 0, wood: 0, catFood: 0, message: '' };
  if (!CONFIG.PET_ACHIEVEMENT.ENABLED) { out.ok = true; out.message = '已关闭'; return out; }
  if (account.mode !== 'app') { out.message = '仅 APP 模式可用'; return out; }
  const h5 = createPetH5Instance(account);
  try {
    // ⓪ 每日登录奖励：惰性发放 +30 积分与食物道具，同时让服务端结算今天已完成的喂食进度。
    //    以前脚本从不调这个接口，喂食任务会一直停在不可领取，直到用户自己打开 APP 才补算。
    await collectPetDailyReward(account);

    let tasks = await getPetAchievementTasks(h5, account);
    const feedTask = tasks.find(t => t.taskType === 'FEED' && t.cycle === 'DAILY');
    if (feedTask) {
      log('info', `喵喵成就：喂食任务 ${feedTask.progress}/${feedTask.targetCount}（${feedTask.status}）`, account.name);
    }

    // ① 每日「对话」：把今天不够的条数补齐；月常 100 条按剩余天数自动多补 1 条
    const dailyChat = tasks.find(t => t.taskId === CONFIG.PET_ACHIEVEMENT.DAILY_CHAT_TASK_ID);
    if (dailyChat && dailyChat.status !== 'CLAIMABLE' && dailyChat.status !== 'CLAIMED') {
      const target = Number(dailyChat.targetCount || CONFIG.PET_ACHIEVEMENT.DAILY_CHAT_TARGET);
      const done = Number(dailyChat.progress || 0);
      let need = Math.max(0, target - done);
      // 月常 100 次：每天至少 4 条（4 × 25 天 ≈ 100）；若按剩余天数算缺口更大，则自动加速
      let targetPerDay = CONFIG.PET_ACHIEVEMENT.CHAT_PER_DAY;
      const monthlyChat = tasks.find(t => t.taskType === 'CHAT' && t.cycle === 'MONTHLY' && t.status !== 'CLAIMED');
      if (monthlyChat && Number(monthlyChat.progress || 0) < Number(monthlyChat.targetCount || 0)) {
        const now = new Date();
        const daysLeft = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate() - now.getDate() + 1;
        const deficit = Number(monthlyChat.targetCount) - Number(monthlyChat.progress || 0);
        targetPerDay = Math.max(targetPerDay, Math.ceil(deficit / Math.max(1, daysLeft)));
      }
      need = Math.max(need, targetPerDay - done);
      need = Math.min(need, CONFIG.PET_ACHIEVEMENT.MAX_CHAT_PER_RUN);
      if (need > 0) {
        let petPoints = null;
        try {
          const ptsRes = await requestWithRetry(h5, 'get', CONFIG.PET.POINTS_PATH, { gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID });
          const ptsBody = normalizeH5Body(ptsRes.data);
          if (isH5Ok(ptsBody)) petPoints = Number((ptsBody.data || {}).balance || 0);
        } catch (err) {
          log('warning', `喵喵对话：积分查询失败：${err.message}`, account.name);
        }
        if (petPoints === 0) {
          log('warning', '喵喵对话：积分不足（0），本轮跳过，等积分到账后由后续运行补', account.name);
        } else {
          if (petPoints !== null) need = Math.min(need, petPoints);
          log('info', `喵喵对话：今日 ${done}/${target}，积分 ${petPoints ?? '未知'}，本次补 ${need} 条...`, account.name);
          // 单条失败不直接放弃：失败后 1.5 秒重试，最多多试 2 次，仍失败就留给下一轮
          let attempts = 0;
          const maxAttempts = need + 2;
          while (out.chatted < need && attempts < maxAttempts) {
            const line = CONFIG.PET_ACHIEVEMENT.CHAT_LINES[attempts % CONFIG.PET_ACHIEVEMENT.CHAT_LINES.length];
            attempts += 1;
            try {
              const reply = await sendPetChatMessage(h5, account, line);
              out.chatted += 1;
              log('success', `喵喵对话：我说「${line}」${reply ? `，阿侬回「${reply}…」` : ''}`, account.name);
            } catch (err) {
              log('warning', `喵喵对话失败（第 ${attempts}/${maxAttempts} 次尝试）：${err.message}`, account.name);
              if (attempts >= maxAttempts) break;
              await sleep(1500);
            }
            await sleep(1800 + Math.floor(Math.random() * 1200));
          }
          if (out.chatted < need) {
            log('warning', `喵喵对话只成功 ${out.chatted}/${need} 条，剩余留给下一轮补`, account.name);
          }
        }
      }
    }

    // 领奖前重新拉一次任务状态：喂食可能刚推进到 3/3，不能用开跑前的旧快照判断 CLAIMABLE
    await sleep(400);
    tasks = await getPetAchievementTasks(h5, account);

    // ② 领掉所有可领的成就任务（日常 + 月常 + 单次）
    //    服务端对「喂食」类任务的进度/状态刷新可能明显滞后：除了 CLAIMABLE，只要 progress
    //    已达标、状态还没翻成 CLAIMED 也尝试领一次，并在 ~48 秒内轮询补扫；同一任务失败 2 次就放弃。
    const failCounts = new Map();
    const isDue = (t) => Number(t.targetCount) > 0
      && Number(t.progress) >= Number(t.targetCount)
      && t.status !== 'CLAIMED';
    const claimTasks = async (list) => {
      for (const task of list) {
        if (!isDue(task)) continue;
        if ((failCounts.get(task.taskId) || 0) >= 2) continue;
        try {
          const res = await requestWithRetry(h5, 'post', CONFIG.PET_ACHIEVEMENT.TASK_CLAIM_PATH, { taskId: task.taskId });
          const body = normalizeH5Body(res.data);
          if (!isH5Ok(body)) {
            failCounts.set(task.taskId, (failCounts.get(task.taskId) || 0) + 1);
            log('warning', `喵喵成就：领取「${task.name}」失败（${task.progress}/${task.targetCount}，${task.status}）：${(body && (body.message || body.msg)) || ''}`, account.name);
            continue;
          }
          out.claimed += 1;
          const rewards = Array.isArray(task.rewards) ? task.rewards : [];
          for (const r of rewards) {
            if (r.type === 'COIN') out.coin += Number(r.amount || 0);
            else if (r.type === 'POINTS') out.points += Number(r.amount || 0);
            else if (r.type === 'WOOD') out.wood += Number(r.amount || 0);
            else if (r.type === 'CAT_FOOD') out.catFood += Number(r.amount || 0);
            else out.items += Number(r.quantity || 0);
          }
          const parts = [];
          if (rewards.some(r => r.type === 'COIN')) parts.push(`+${rewards.filter(r => r.type === 'COIN').reduce((n, r) => n + Number(r.amount || 0), 0)} 社区币`);
          if (rewards.some(r => r.type === 'POINTS')) parts.push(`+${rewards.filter(r => r.type === 'POINTS').reduce((n, r) => n + Number(r.amount || 0), 0)} 积分`);
          if (rewards.some(r => r.type === 'WOOD')) parts.push(`+${rewards.filter(r => r.type === 'WOOD').reduce((n, r) => n + Number(r.amount || 0), 0)} 木材`);
          if (rewards.some(r => r.type === 'CAT_FOOD')) parts.push(`+${rewards.filter(r => r.type === 'CAT_FOOD').reduce((n, r) => n + Number(r.amount || 0), 0)} 猫粮`);
          if (rewards.some(r => !['COIN', 'POINTS', 'WOOD', 'CAT_FOOD'].includes(r.type))) parts.push(`+${rewards.filter(r => !['COIN', 'POINTS', 'WOOD', 'CAT_FOOD'].includes(r.type)).reduce((n, r) => n + Number(r.quantity || 0), 0)} 道具`);
          log('success', `喵喵成就：领取「${task.name}」${parts.length ? ' ' + parts.join('、') : ''}`, account.name);
        } catch (err) {
          failCounts.set(task.taskId, (failCounts.get(task.taskId) || 0) + 1);
          log('warning', `喵喵成就：领取「${task.name}」异常（${task.progress}/${task.targetCount}，${task.status}）${err.message}`, account.name);
        }
        await sleep(500);
      }
    };
    await claimTasks(tasks);
    for (let round = 0; round < 6; round++) {
      const list = await getPetAchievementTasks(h5, account);
      const due = list.filter(t => isDue(t) && (failCounts.get(t.taskId) || 0) < 2);
      if (!due.length) break;
      log('info', `喵喵成就：还有 ${due.length} 个奖励待领（${due.map(t => `${t.name} ${t.progress}/${t.targetCount}`).join('、')}），重试中...`, account.name);
      await sleep(8000);
      await claimTasks(list);
    }

    // ③ 总分成就里程碑：unlocked 且未领取时手动领（body 是 {configId}）
    try {
      const scoreRes = await requestWithRetry(h5, 'get', CONFIG.PET_ACHIEVEMENT.SCORE_LIST_PATH, { gameId: CONFIG.PET_ACHIEVEMENT.GAME_ID });
      const scoreBody = normalizeH5Body(scoreRes.data);
      if (isH5Ok(scoreBody) && scoreBody.data) {
        const list = Array.isArray(scoreBody.data.achievements) ? scoreBody.data.achievements : [];
        for (const a of list) {
          if (!a || !a.unlocked || a.rewardClaimed) continue;
          try {
            const res = await requestWithRetry(h5, 'post', CONFIG.PET_ACHIEVEMENT.SCORE_CLAIM_PATH, { configId: a.configId });
            const body = normalizeH5Body(res.data);
            if (!isH5Ok(body)) {
              log('warning', `喵喵成就：领取总分成就「${a.name}」失败 ${(body && (body.message || body.msg)) || ''}`, account.name);
              continue;
            }
            out.claimed += 1;
            out.points += Number(a.rewardAmount || 0);
            log('success', `喵喵成就：领取总分成就「${a.name}」（${a.threshold} 分）+${a.rewardAmount} 积分`, account.name);
          } catch (err) {
            log('warning', `喵喵成就：领取总分成就「${a.name}」异常 ${err.message}`, account.name);
          }
          await sleep(500);
        }
      }
    } catch (err) {
      log('warning', `喵喵成就：总分成就检查失败 ${err.message}`, account.name);
    }

    out.ok = true;
    out.message = [
      out.chatted ? `对话 ${out.chatted} 条` : '',
      out.claimed ? `领取 ${out.claimed} 个奖励` : '',
      out.points ? `+${out.points} 积分` : ''
    ].filter(Boolean).join('，') || '暂无待领取';
    log('info', `喵喵成就：${out.message}`, account.name);
  } catch (err) {
    out.message = err.message;
    log('warning', `喵喵成就异常：${err.message}`, account.name);
  }
  return out;
}

// ========= 喵喵手账：领取被邀故事 + 相邀派遣 =========
// 任务 57「今日邀请其他喵“相邀派遣”2次」；任务 58/59「本月在喵的手账获取故事」。
// 被邀故事来自其他玩家发来的 invite 卡；script 不能凭空生成，只能每次把已有的卡领掉。
async function getPetFriends(h5, account) {
  const res = await requestWithRetry(h5, 'get', CONFIG.PET_SOCIAL.FRIENDS_PATH, {
    gameId: CONFIG.PET_SOCIAL.GAME_ID,
    pageSize: 100
  });
  const body = normalizeH5Body(res.data);
  if (!isH5Ok(body)) throw new Error((body && (body.message || body.msg)) || '喵的手账好友列表获取失败');
  return Array.isArray(body.data) ? body.data : [];
}

async function runPetSocialTask(account) {
  const out = { ok: false, claimedStories: 0, invited: 0, message: '' };
  if (!CONFIG.PET_SOCIAL.ENABLED) { out.ok = true; out.message = '已关闭（SGS_PET_SOCIAL=0）'; return out; }
  if (account.mode !== 'app') { out.message = '仅 APP 模式可用'; return out; }
  const h5 = createPetH5Instance(account);
  try {
    // 每日登录 +30 积分（与成就任务里的调用幂等）：先领了才有积分请喵/领故事
    await collectPetDailyReward(account);

    // ① 领取被邀故事：每篇 3 积分；一次领取会同时计入月常任务 58 和 59
    let friends = await getPetFriends(h5, account);
    const pending = friends.filter(c => c && c.cardType === 'invite' && c.storyClaimed !== true && c.inviteDispatchId);
    if (pending.length) {
      const ptsRes = await requestWithRetry(h5, 'get', CONFIG.PET.POINTS_PATH, { gameId: CONFIG.PET_SOCIAL.GAME_ID });
      const ptsBody = normalizeH5Body(ptsRes.data);
      let points = isH5Ok(ptsBody) ? Number((ptsBody.data || {}).balance || 0) : 0;
      for (const card of pending) {
        if (points < CONFIG.PET_SOCIAL.STORY_CLAIM_COST) {
          log('info', `喵的手账：积分 ${points} 不够领故事（需 ${CONFIG.PET_SOCIAL.STORY_CLAIM_COST}），先跳过`, account.name);
          break;
        }
        try {
          const res = await requestWithRetry(h5, 'post', CONFIG.PET_SOCIAL.STORY_CLAIM_PATH, {
            gameId: CONFIG.PET_SOCIAL.GAME_ID,
            inviteDispatchId: card.inviteDispatchId
          });
          const body = normalizeH5Body(res.data);
          if (!isH5Ok(body)) {
            log('warning', `喵的手账：领取「${card.npcName || '喵'}」的故事失败：${(body && (body.message || body.msg)) || ''}`, account.name);
            continue;
          }
          const data = body.data || {};
          const cost = Number(data.costPoints ?? CONFIG.PET_SOCIAL.STORY_CLAIM_COST);
          out.claimedStories += 1;
          points = Number(data.balanceAfter != null ? data.balanceAfter : points - cost);
          log('success', `喵的手账：领取「${card.npcName || '喵'}」的故事（-${cost} 积分，邂逅值 +${data.encounterValue ?? 0}，木材 +${data.wood ?? 0}）`, account.name);
          await sleep(600);
        } catch (err) {
          log('warning', `喵的手账：领取故事异常 ${err.message}`, account.name);
        }
      }
    } else {
      log('info', '喵的手账：没有待领取的被邀故事', account.name);
    }

    // ② 相邀派遣：任务 57 今天未完成才做；每轮最多发起 1 次（10 分钟后返回，下一轮再邀下一位）
    const tasks = await getPetAchievementTasks(h5, account);
    const inviteTask = tasks.find(t => t.taskId === CONFIG.PET_SOCIAL.DAILY_INVITE_TASK_ID);
    if (inviteTask) {
      log('info', `喵的手账：相邀派遣今日 ${inviteTask.progress}/${inviteTask.targetCount}（${inviteTask.status}）`, account.name);
    }
    const needInvite = inviteTask && inviteTask.status !== 'CLAIMED' &&
      Number(inviteTask.progress || 0) < Number(inviteTask.targetCount || CONFIG.PET_SOCIAL.INVITE_PER_DAY);
    if (needInvite) {
      let statusRes = await requestWithRetry(h5, 'post', CONFIG.PET.STATUS_PATH, { gameId: CONFIG.PET_SOCIAL.GAME_ID });
      let statusBody = normalizeH5Body(statusRes.data);
      let status = isH5Ok(statusBody) ? (statusBody.data || {}) : {};
      // 上一段派遣已结束但奖励未领时先领掉，腾出喵来
      if (status.rewardPending) {
        const claim = await claimPetReward(h5, account, status.missionId);
        log(claim.claimed ? 'success' : 'info',
          claim.claimed ? `喵的手账：领取相邀派遣奖励 ${claim.message}` : `喵的手账：领取相邀派遣奖励失败（${claim.message}）`,
          account.name);
        await sleep(600);
        statusRes = await requestWithRetry(h5, 'post', CONFIG.PET.STATUS_PATH, { gameId: CONFIG.PET_SOCIAL.GAME_ID });
        statusBody = normalizeH5Body(statusRes.data);
        status = isH5Ok(statusBody) ? (statusBody.data || {}) : {};
      }
      const busy = status.dispatching || (status.missionStatus && status.missionStatus !== 'idle') || status.rewardPending;
      if (busy) {
        log('info', `喵的手账：喵正在冒险（${status.missionStatus || status.dispatchType || '-'}，剩余 ${formatDuration(status.remainingDuration)}），这轮无法相邀`, account.name);
      } else {
        friends = await getPetFriends(h5, account);
        const recommends = friends.filter(c => c && c.cardType === 'recommend' && c.targetUserId);
        let invited = false;
        for (const card of recommends) {
          try {
            const qRes = await requestWithRetry(h5, 'get', CONFIG.PET_SOCIAL.QUOTA_PATH, {
              gameId: CONFIG.PET_SOCIAL.GAME_ID,
              targetUserId: card.targetUserId
            });
            const qBody = normalizeH5Body(qRes.data);
            if (!isH5Ok(qBody)) continue;
            const quota = qBody.data || {};
            if (!quota.canInvite) {
              if (quota.blockReason) log('info', `喵的手账：不能邀请「${card.npcName || ''}」：${quota.blockReason}`, account.name);
              continue;
            }
            const dRes = await requestWithRetry(h5, 'post', CONFIG.PET_SOCIAL.INVITE_PATH, {
              gameId: CONFIG.PET_SOCIAL.GAME_ID,
              targetUserId: card.targetUserId
            });
            const dBody = normalizeH5Body(dRes.data);
            if (!isH5Ok(dBody)) {
              log('warning', `喵的手账：相邀「${card.npcName || ''}」失败：${(dBody && (dBody.message || dBody.msg)) || ''}`, account.name);
              continue;
            }
            const data = dBody.data || {};
            out.invited += 1;
            invited = true;
            log('success', `喵的手账：已相邀「${card.npcName || ''}」一起冒险（-${quota.cost ?? 5} 积分，${data.endTime || ''} 返回）`, account.name);
            await sleep(600);
            break;
          } catch (err) {
            log('warning', `喵的手账：邀请「${card.npcName || ''}」异常 ${err.message}`, account.name);
          }
        }
        if (!invited) log('info', '喵的手账：没有可以相邀的对象（推荐卡无可用次数或积分不足）', account.name);
      }
    }

    out.ok = true;
    out.message = [
      out.claimedStories ? `领取 ${out.claimedStories} 个被邀故事` : '',
      out.invited ? `相邀派遣 ${out.invited} 次` : ''
    ].filter(Boolean).join('，') || '没有可领取的故事/可相邀的喵';
    log('info', `喵的手账：${out.message}`, account.name);
  } catch (err) {
    out.message = err.message;
    log('warning', `喵的手账异常：${err.message}`, account.name);
  }
  return out;
}

// ========= 单账号处理主流程 =========
// ========= 咸鱼百市（鱼塘）每日自产碎片 =========
// GET selfProduce 本身就是「领取」动作：data 是本次产出的碎片，已领过则为 null。
async function runFishPondTask(apiXhInstance, account) {
  const out = { ok: false, claimed: 0, message: '' };
  if (!CONFIG.FISH.ENABLED) { out.ok = true; out.message = '已关闭'; return out; }
  try {
    log('info', '咸鱼百市：领取每日自产碎片...', account.name);
    const res = await requestWithRetry(apiXhInstance, 'get', CONFIG.FISH.SELF_PRODUCE_PATH, { gameId: CONFIG.FISH.GAME_ID });
    const body = res.data || {};
    if (body.code === 1000 && Array.isArray(body.data) && body.data.length) {
      out.ok = true;
      out.claimed = body.data.reduce((n, x) => n + (Number(x.addShardNum) || 0), 0);
      const detail = body.data.map(x => `${x.fishName || '鱼'} +${x.addShardNum || 0}`).join('、');
      out.message = `领到 ${detail}`;
      log('success', `咸鱼百市: ${out.message}`, account.name);
    } else if (/已领取|已领过/.test(String(body.message || ''))) {
      out.ok = true;
      out.message = body.message;
      log('info', `咸鱼百市: ${out.message}`, account.name);
    } else if (body.code !== 1000) {
      out.message = body.message || `接口返回 ${body.code}`;
      log('warning', `咸鱼百市: ${out.message}`, account.name);
      return out;
    } else {
      out.ok = true;
      out.message = '今日没有可领取的自产碎片';
      log('info', `咸鱼百市: ${out.message}`, account.name);
    }
    // 冒泡值：收集度达到阈值才有，未达到返回 1001，属正常，不算失败
    await sleep(400);
    try {
      const bubbleRes = await requestWithRetry(apiXhInstance, 'post', CONFIG.FISH.BUBBLE_PATH, { gameId: CONFIG.FISH.GAME_ID, pondId: CONFIG.FISH.POND_ID });
      const bb = bubbleRes.data || {};
      if (bb.code === 1000 && Number(bb.data) > 0) {
        out.bubble = Number(bb.data);
        log('success', `咸鱼百市: 领取冒泡值 +${out.bubble}`, account.name);
      }
    } catch (e) { /* 冒泡值是附加项，失败不影响碎片结果 */ }
  } catch (err) {
    out.message = err.message;
    log('warning', `咸鱼百市失败: ${err.message}`, account.name);
  }
  return out;
}

// ========= 咸鱼百市 · 奖励（冒泡值商城，每周限兑） =========
// 「首页-签到福利-咸鱼百市-奖励」页（/h5/ocean/wishing-wall/mall）的后端与兑换中心共用
// /card/shop 接口，但 gameId=27、货币是冒泡值。两个商品都每周限 1 次，礼盒名称会轮换。
async function runFishRewardExchangeTask(apiXhInstance, account) {
  const out = { ok: false, bought: 0, spent: 0, coin: 0, items: [], message: '', failed: 0 };
  const messages = [];
  if (!CONFIG.FISH_REWARD.ENABLED) { out.ok = true; out.message = '已关闭'; return out; }
  try {
    log('info', '咸鱼百市-奖励：检查每周礼盒/咸豆兑换...', account.name);
    const coinRes = await requestWithRetry(apiXhInstance, 'post', CONFIG.FISH_REWARD.COIN_INFO_PATH, {
      gameId: CONFIG.FISH_REWARD.GAME_ID,
      findType: 0
    });
    const coinBody = coinRes.data || {};
    if (coinBody.code !== 1000) throw new Error(coinBody.message || `冒泡值查询失败（${coinBody.code}）`);
    let balance = Number((coinBody.data || {}).totalCoin ?? 0);
    out.coin = balance;

    for (const target of CONFIG.FISH_REWARD.TARGETS) {
      try {
        const listRes = await requestWithRetry(apiXhInstance, 'get', CONFIG.FISH_REWARD.LIST_PATH, {
          channelId: CONFIG.FISH_REWARD.CHANNEL_ID,
          gameId: CONFIG.FISH_REWARD.GAME_ID,
          exchangeType: target.exchangeType
        });
        const listBody = listRes.data || {};
        if (listBody.code !== 1000) throw new Error(listBody.message || `列表失败（${listBody.code}）`);
        const list = Array.isArray(listBody.data) ? listBody.data : [];
        const weekly = list.filter(x => Number(x.price) === target.price && (Number(x.weekLimitNum) || 0) > 0);
        const good = weekly.find(x => String(x.name || '').includes(target.keyword))
          || weekly[0]
          || list.find(x => Number(x.price) === target.price && String(x.name || '').includes(target.keyword));
        if (!good) { messages.push(`${target.label}: 没找到 ${target.price} 冒泡值的商品`); continue; }
        const name = good.name || target.label;
        const price = Number(good.price) || target.price;
        const weekLimit = Number(good.weekLimitNum) || 0;
        const weekNum = Number(good.weekNum) || 0;
        if (Number(good.stock) <= 0) { messages.push(`${name}: 库存不足`); continue; }
        if (weekLimit > 0 && weekNum >= weekLimit) { messages.push(`${name}: 本周已兑换`); continue; }
        const totalLimit = Number(good.totalLimitNum) || 0;
        if (totalLimit > 0 && (Number(good.totalNum) || 0) >= totalLimit) { messages.push(`${name}: 已达总限购`); continue; }
        if (balance < price) { messages.push(`${name}: 冒泡值不足（${balance}/${price}）`); continue; }
        await sleep(600);
        const buyRes = await requestWithRetry(apiXhInstance, 'post', CONFIG.FISH_REWARD.BUY_PATH, {
          goodId: good.id,
          gameId: CONFIG.FISH_REWARD.GAME_ID,
          num: 1
        });
        const buyBody = buyRes.data || {};
        if (buyBody.code === 1000) {
          balance -= price;
          out.bought += 1;
          out.spent += price;
          out.coin = balance;
          out.items.push({ id: good.id, name, price });
          messages.push(`兑换 ${name}（-${price} 冒泡值）`);
          log('success', `咸鱼百市奖励: 兑换 ${name}，-${price} 冒泡值（余 ${balance}）`, account.name);
        } else {
          out.failed += 1;
          messages.push(`${name}: ${buyBody.message || `兑换失败（${buyBody.code}）`}`);
          log('warning', `咸鱼百市奖励: 兑换 ${name} 失败: ${buyBody.message || buyBody.code}`, account.name);
        }
      } catch (e) {
        out.failed += 1;
        messages.push(`${target.label}: ${e.message}`);
        log('warning', `咸鱼百市奖励: ${target.label} 处理失败: ${e.message}`, account.name);
      }
    }
    out.ok = out.failed === 0;
    out.message = messages.join('；') || '没有可兑换商品';
    if (!out.bought) log('info', `咸鱼百市奖励: ${out.message}`, account.name);
  } catch (err) {
    out.ok = false;
    out.message = err.message;
    log('warning', `咸鱼百市奖励失败: ${err.message}`, account.name);
  }
  return out;
}

// ========= 兑换中心（咸豆商城）每日礼盒 =========
// 每日兑换区第一件是 800 咸豆的礼盒，每天限 1 件；兑换后用 dayNum 判断避免重复。
async function runShopExchangeTask(apiXhInstance, account) {
  const out = { ok: false, bought: false, message: '' };
  if (!CONFIG.SHOP.ENABLED) { out.ok = true; out.message = '已关闭'; return out; }
  try {
    log('info', '兑换中心：检查每日礼盒...', account.name);
    const listRes = await requestWithRetry(apiXhInstance, 'get', CONFIG.SHOP.LIST_PATH, {
      channelId: CONFIG.SHOP.CHANNEL_ID,
      gameId: CONFIG.SHOP.GAME_ID,
      exchangeType: CONFIG.SHOP.EXCHANGE_TYPE
    });
    const body = listRes.data || {};
    const list = Array.isArray(body.data) ? body.data : [];
    if (body.code !== 1000 || !list.length) {
      out.message = body.message || '兑换列表为空';
      log('warning', `兑换中心: ${out.message}`, account.name);
      return out;
    }
    // 礼盒是每日兑换区第一件、固定 800 咸豆、每天限 1；名字会轮换，所以不靠名字匹配。
    // list 的顺序与页面一致，find 天然取第一件符合「800 + 每日限兑」的商品。
    const good = list.find(x => Number(x.price) === CONFIG.SHOP.GOOD_PRICE && (Number(x.dayLimitNum) || 0) > 0)
      || list.find(x => String(x.name || '').includes(CONFIG.SHOP.GOOD_KEYWORD));
    if (!good) {
      out.message = `没找到「${CONFIG.SHOP.GOOD_KEYWORD}」商品`;
      log('warning', `兑换中心: ${out.message}`, account.name);
      return out;
    }
    out.goodName = good.name;
    const dayLimit = Number(good.dayLimitNum) || 0;
    const dayNum = Number(good.dayNum) || 0;
    if (dayLimit > 0 && dayNum >= dayLimit) {
      out.ok = true;
      out.message = `今日已兑换 ${good.name}`;
      log('info', `兑换中心: ${out.message}`, account.name);
      return out;
    }
    const coinRes = await requestWithRetry(apiXhInstance, 'get', CONFIG.SHOP.COINS_PATH, { gameId: CONFIG.SHOP.GAME_ID });
    const coins = Number((coinRes.data && coinRes.data.data && coinRes.data.data.coins) ?? 0);
    out.coins = coins;
    if (coins < Number(good.price)) {
      out.message = `咸豆不足（${coins}/${good.price}）`;
      log('warning', `兑换中心: ${out.message}`, account.name);
      return out;
    }
    await sleep(500);
    const buyRes = await requestWithRetry(apiXhInstance, 'post', CONFIG.SHOP.BUY_PATH, {
      goodId: good.id,
      gameId: CONFIG.SHOP.GAME_ID,
      num: 1
    });
    const bb = buyRes.data || {};
    if (bb.code === 1000) {
      out.ok = true;
      out.bought = true;
      out.price = good.price;
      out.message = `兑换 ${good.name}，-${good.price} 咸豆`;
      log('success', `兑换中心: ${out.message}`, account.name);
    } else {
      out.message = bb.message || `兑换失败（${bb.code}）`;
      log('warning', `兑换中心: ${out.message}`, account.name);
    }
  } catch (err) {
    out.message = err.message;
    log('warning', `兑换中心失败: ${err.message}`, account.name);
  }
  return out;
}

// ========= 社区任务：本周查看 1 次「每周战报」 =========
// 任务 3036，jumpPageUrl = https://xh.sanguosha.cn/h5/week。该 H5 只认 URL 上的 APP token，
// 带着 token 访问一次服务端就记进度（一周一次，状态由服务端维护，天然幂等）。
async function runWeeklyReportTask(apiXhInstance, account, analysis) {
  const result = { ok: false, done: false, message: '' };
  const token = account.appToken || account.token;
  if (account.mode !== 'app' || !token) { result.message = '需要 APP 端 token'; return result; }

  const task = (analysis && analysis.byId && analysis.byId[CONFIG.KEY_TASKS.WEEK_REPORT]) ||
    (analysis && (analysis.daily || []).find(t => CONFIG.KEY_TASKS.WEEK_REPORT_RE.test(t.desc || '')));
  if (task && task.status !== CONFIG.TASK_STATUS.NOT_STARTED) {
    result.ok = true; result.done = true; result.message = '本周已完成';
    return result;
  }

  try {
    const url = 'https://xh.sanguosha.cn/h5/week?token=' + encodeURIComponent(token);
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml'
      },
      signal: AbortSignal.timeout(20000)
    });
    if (res.ok) {
      result.ok = true; result.done = true; result.message = '已访问每周战报';
      log('success', '社区任务：已访问「每周战报」H5，本周进度已记录', account.name);
    } else {
      result.message = `战报页 HTTP ${res.status}`;
      log('warning', `社区任务：战报页访问失败 HTTP ${res.status}`, account.name);
    }
  } catch (err) {
    result.message = err.message;
    log('warning', `社区任务：战报页访问异常 ${err.message}`, account.name);
  }
  return result;
}

async function processAccount(account) {
  const result = { name: account.name, signIn: { success: false, reward: 0 }, welfare: { success: false }, userInfo: null, tasks: { total: 0, completed: 0 }, dailyResults: [], rewards: { claimed: 0 } };
  log('info', `\n======= 处理账号: ${account.name} =======`, account.name);
  try {
    const { apiXh, forum, act } = createRequestInstance(account);
    log('info', `鉴权模式: ${account.mode === 'app' ? 'APP（安卓原生头）' : '小程序（weixin 头）'}`, account.name);
    // 用户信息
    result.userInfo = await getUserInfo(forum, account);
    await sleep(400);
    // 签到
    result.signIn = await doSignIn(forum, account, act);
    await sleep(400);
    // 活动好礼（每周/每月累计签到 + 累计奖励）：H5 接口，只认 APP token
    if (account.mode === 'app') {
      result.welfare = await doWelfareSignIn(createAppInstance(account), account);
      await sleep(400);
    }
    // 任务列表
    const tasks = await getTaskList(apiXh, account);
    const taskAnalysis = analyzeTasks(tasks);
    result.tasks = { total: taskAnalysis.total, completed: taskAnalysis.completed };
    log('info', `任务完成情况: ${taskAnalysis.completed}/${taskAnalysis.total}`, account.name);
    // 获取热帖
    const postIds = await getHotPosts(apiXh, account, 15);
    if (postIds.length < 5) {
      log('warning', '帖子数量不足，跳过部分任务', account.name);
    }
    // 每日任务执行
    const likeTask = pickDailyTask(taskAnalysis, CONFIG.KEY_TASKS.LIKE_10, CONFIG.KEY_TASKS.LIKE_RE);
    const viewTask = pickDailyTask(taskAnalysis, CONFIG.KEY_TASKS.VIEW_3, CONFIG.KEY_TASKS.VIEW_RE);
    const shareTask = pickDailyTask(taskAnalysis, CONFIG.KEY_TASKS.SHARE_1, CONFIG.KEY_TASKS.SHARE_RE);

    // ① 先发一条每日评论（首页帖子下，每天一次）
    result.comment = await postDailyComment({ apiXh, forum }, account, postIds);
    await sleep(CONFIG.REQUEST_INTERVAL);

    if (likeTask && postIds.length) {
      result.dailyResults.push(...(await executeLikeTask(apiXh, forum, account, likeTask, postIds)).results);
    }
    if (viewTask && postIds.length) {
      result.dailyResults.push(...(await executeViewTask(apiXh, forum, account, viewTask, postIds)).results);
    }
    if (shareTask) {
      result.dailyResults.push(...await executeShareTask(apiXh, account, shareTask));
    }

    // 评论后服务端会限制短时间内的发帖（「操作太快了, 休息一下吧」）：
    // 每天第一轮刚评论过时，隔够时间再发帖，避免每日发帖任务 0/1、白白少领 100 咸豆。
    if (result.comment && result.comment.posted) {
      const sinceComment = Date.now() - (result.comment.postedAt || Date.now());
      const waitMs = CONFIG.POST.MIN_INTERVAL_AFTER_COMMENT_MS - sinceComment;
      if (waitMs > 0) {
        log('info', `本轮刚发过评论，等待 ${Math.ceil(waitMs / 1000)} 秒再发帖，避开频率限制`, account.name);
        await sleep(waitMs);
      }
    }

    // 每日发帖（咸豆「每日发表图文帖/视频帖1次」）：只有 APP 模式能发，一天一帖
    await sleep(800);
    const postTask = pickDailyTask(taskAnalysis, CONFIG.KEY_TASKS.POST_1, CONFIG.KEY_TASKS.POST_RE);
    result.post = await executePostTask(apiXh, account, postTask);

    // 每周战报（社区任务「本周查看1次每周战报」）：带 APP token 访问 H5，一周一次
    await sleep(500);
    result.weekReport = await runWeeklyReportTask(apiXh, account, taskAnalysis);

    // 答题英雄（笔墨演武）：有 APP token 就走 APP 通道（答题页只认它）
    await sleep(500);
    result.quiz = await runQuizTask(account.appToken ? createAppInstance(account) : apiXh, account);

    // 补跑一轮：用更深的帖子池，把没满的任务补上
    await sleep(CONFIG.REQUEST_INTERVAL);
    const topUpPool = await getHotPosts(apiXh, account, 30);
    result.dailyResults.push(...await topUpDailyTasks(apiXh, forum, account, topUpPool));

    // 领奖
    await sleep(1000);
    const claimResult = await claimUpdatedRewards(apiXh, account);
    result.rewards.claimed = claimResult.claimed;
    result.tasks = claimResult.tasks;
    result.remaining = claimResult.remaining;
    if (claimResult.remaining.length) {
      log('warning', `仍有任务未完成: ${claimResult.remaining.join('、')}`, account.name);
    }

    // 签到福利：热力横幅奖励领取
    await sleep(500);
    result.heat = await runHeatTask(apiXh, account);

    // 公会每日任务领取（放在最后）
    await sleep(500);
    result.guild = await runGuildTask(apiXh, account);

    // 语聊直播间：给他人送互动道具（每日赚币「语音聊天室送互动道具」任务）
    // 必须排在每日赚币之前：送完道具后任务变成可领取，紧接着的 runCoinTask 才能领到
    await sleep(500);
    result.voiceChat = await runVoiceChatTask(apiXh, account);

    // 赚社区币 · 每日赚币领取（真正最后一步）
    await sleep(500);
    result.coin = await runCoinTask(apiXh, account);

    // 喵喵手账：领取被邀故事（月常 58/59）+ 相邀派遣（日常 57）
    // 要排在普通派遣之前：喵空闲时才能相邀，本轮相邀后 executePetTask 会看到「派遣中」并跳过普通派遣
    await sleep(500);
    result.petSocial = await runPetSocialTask(account);

    // 喵喵代理人派遣：必须排在每日赚币之后（前三个任务给的食物正是派遣要带的）
    await sleep(500);
    result.pet = await executePetTask(act, account);

    // 喵喵成就任务领取 + 每日「对话」3 次（APP 角色页「去陪陪她」的同一接口）
    await sleep(500);
    result.petAchievement = await runPetAchievementTask(account);

    // 咸鱼百市：领取每日自产鱼的碎片（首页-签到福利-咸鱼百市）
    await sleep(500);
    result.fish = await runFishPondTask(apiXh, account);

    // 咸鱼百市-奖励：每周用冒泡值兑换 2 个礼盒（200）和 2500 咸豆（100）各一次
    await sleep(500);
    result.fishReward = await runFishRewardExchangeTask(apiXh, account);

    // 兑换中心：每日 800 咸豆礼盒（首页-签到福利-兑换中心）
    await sleep(500);
    result.shop = await runShopExchangeTask(apiXh, account);

    log('success', `处理完成，${result.signIn.reward > 0 ? `签到成功 +${result.signIn.reward}豆` : (result.signIn.success ? '今日已签到' : '签到失败')}, 领取 ${claimResult.claimed} 个奖励`, account.name);
  } catch (err) {
    log('error', `处理失败: ${err.message}`, account.name);
  }
  return result;
}

// ========= 汇总与通知 =========
function generateSummary(results) {
  let summary = `📊 三国杀任务执行汇总（修复版 + 签到功能）\n\n`;
  let totalSignSuccess = 0;
  results.forEach((r, i) => {
    summary += `👤 账号 ${i + 1}: ${r.name}\n`;
    summary += `  签到: ${r.signIn.success ? (r.signIn.reward > 0 ? `✅ 成功 (+${r.signIn.reward}豆)` : `✅ 今日已签到`) : `❌ 失败`}\n`;
    if (r.welfare && (r.welfare.success || r.welfare.message)) {
      const w = r.welfare;
      if (w.success) {
        const days = `（本周 ${w.weekDays ?? '-'} 天 / 本月 ${w.monthDays ?? '-'} 天）`;
        summary += `  活动好礼: ${w.already ? 'ℹ️ 今日已签到' : '✅ 签到成功'}${days}${w.pending ? `，${w.pending} 个累计奖励待领` : ''}\n`;
      } else {
        summary += `  活动好礼: ⚠️ ${w.message || '未执行'}\n`;
      }
    }
    summary += `  任务完成: ${r.tasks.completed}/${r.tasks.total}\n`;
    summary += `  领取奖励: ${r.rewards.claimed} 个\n`;
    const successCount = (r.dailyResults || []).filter(x => x.includes('✅')).length;
    summary += `  每日任务成功: ${successCount} 次\n`;
    if (r.quiz) {
      const q = r.quiz;
      if (q.testMode) {
        summary += `  答题英雄: 🧪 测试模式，答 ${q.answers} 题未提交\n`;
      } else if (q.answers) {
        summary += `  答题英雄: ✅ ${q.rounds} 轮 / ${q.answers} 题, 贡献 +${q.value}, 咸豆 +${q.coin}` +
          (q.bonus ? `, 破城奖励 +${q.bonus}` : '') + `\n`;
      } else if (/今日已|需要 APP 端 token|已过期/.test(q.message || '')) {
        summary += `  答题英雄: ℹ️ ${q.message}\n`;
      } else {
        summary += `  答题英雄: ⚠️ ${q.message || '未执行'}\n`;
      }
    }
    if (r.remaining && r.remaining.length) summary += `  ⚠️ 未完成: ${r.remaining.join('、')}\n`;
    if (r.comment) {
      const c = r.comment;
      if (c.ok) summary += `  每日评论: ✅ 帖子 ${c.postId} ← 「${c.text}」${c.message === '今天已评论过' ? '（今日已发）' : ''}\n`;
      else summary += `  每日评论: ⚠️ ${c.message || '未执行'}\n`;
    }
    if (r.post) {
      const p = r.post;
      if (p.ok && p.message === '发布成功') summary += `  每日发帖: ✅《${p.title}》已发布${p.progress ? `，任务 ${p.progress}` : ''}\n`;
      else if (p.ok) summary += `  每日发帖: ℹ️ ${p.message}\n`;
      else summary += `  每日发帖: ⚠️ ${p.message || '未执行'}\n`;
    }
    if (r.weekReport && r.weekReport.message) {
      summary += `  每周战报: ${r.weekReport.ok ? '✅ ' : '⚠️ '}${r.weekReport.message}\n`;
    }
    if (r.guild) {
      const g = r.guild;
      if (g.claimed) summary += `  公会任务: ✅ 领取 ${g.claimed}/${g.claimable} 个, +${g.points} 积分\n`;
      else summary += `  公会任务: ${g.message || '无待领取'}\n`;
    }
    if (r.coin) {
      const c = r.coin;
      if (c.claimed) summary += `  每日赚币: ✅ 领取 ${c.claimed}/${c.claimable} 个, +${c.coin} 社区币\n`;
      else summary += `  每日赚币: ${c.message || '无待领取'}\n`;
    }
    if (r.voiceChat) {
      const v = r.voiceChat;
      if (v.sent) summary += `  语聊送礼: ✅ ${v.message}\n`;
      else if (v.ok) summary += `  语聊送礼: ℹ️ ${v.message}\n`;
      else summary += `  语聊送礼: ⚠️ ${v.message || '未执行'}\n`;
    }
    if (r.pet) {
      const p = r.pet;
      if (p.fed) summary += `  喵喵喂食: ✅ ${p.fedMessage}\n`;
      if (p.claimed) summary += `  喵喵派遣: ✅ 领取派遣奖励 ${p.claimed}\n`;
      if (p.dispatched) summary += `  喵喵派遣: ✅ ${p.message}${p.cost ? `（-${p.cost} 积分）` : ''}\n`;
      if (!p.claimed && !p.dispatched) {
        summary += p.ok ? `  喵喵派遣: ℹ️ ${p.message}\n` : `  喵喵派遣: ⚠️ ${p.message || '未执行'}\n`;
      }
    }
    if (r.petAchievement) {
      const pa = r.petAchievement;
      if (pa.ok) {
        const bits = [];
        if (pa.chatted) bits.push(`对话 ${pa.chatted} 条`);
        if (pa.claimed) {
          const gains = [];
          if (pa.coin) gains.push(`+${pa.coin} 社区币`);
          if (pa.points) gains.push(`+${pa.points} 积分`);
          if (pa.wood) gains.push(`+${pa.wood} 木材`);
          if (pa.catFood) gains.push(`+${pa.catFood} 猫粮`);
          if (pa.items) gains.push(`+${pa.items} 道具`);
          bits.push(`领 ${pa.claimed} 个任务${gains.length ? `（${gains.join('、')}）` : ''}`);
        }
        summary += `  喵喵成就: ✅ ${bits.join('，') || pa.message}\n`;
      } else {
        summary += `  喵喵成就: ⚠️ ${pa.message || '未执行'}\n`;
      }
    }
    if (r.petSocial) {
      const ps = r.petSocial;
      if (ps.ok) summary += `  喵的手账: ${ps.claimedStories || ps.invited ? '✅ ' : 'ℹ️ '}${ps.message}\n`;
      else summary += `  喵的手账: ⚠️ ${ps.message || '未执行'}\n`;
    }
    if (r.heat) {
      const h = r.heat;
      if (h.claimed) summary += `  热力奖励: ✅ 领取 ${h.claimed}/${h.claimable} 个, +${h.coin} 咸豆（热力 ${h.heatValue}）\n`;
      else summary += `  热力奖励: ${h.message || '无待领取'}（热力 ${h.heatValue}）\n`;
    }
    if (r.fish) {
      const f = r.fish;
      const bubble = f.bubble ? `，冒泡值 +${f.bubble}` : '';
      if (f.claimed) summary += `  咸鱼百市: ✅ ${f.message}${bubble}\n`;
      else if (f.ok) summary += `  咸鱼百市: ℹ️ ${f.message}${bubble}\n`;
      else summary += `  咸鱼百市: ⚠️ ${f.message || '未执行'}\n`;
    }
    if (r.fishReward) {
      const fr = r.fishReward;
      if (fr.bought) summary += `  咸鱼百市奖励: ✅ ${fr.message}\n`;
      else if (fr.ok) summary += `  咸鱼百市奖励: ℹ️ ${fr.message}\n`;
      else summary += `  咸鱼百市奖励: ⚠️ ${fr.message || '未执行'}\n`;
    }
    if (r.shop) {
      const s = r.shop;
      if (s.bought) summary += `  兑换中心: ✅ ${s.message}\n`;
      else if (s.ok) summary += `  兑换中心: ℹ️ ${s.message}\n`;
      else summary += `  兑换中心: ⚠️ ${s.message || '未执行'}\n`;
    }
    summary += `\n`;
    if (r.signIn.success) totalSignSuccess++;
  });
  summary += `📈 总体统计:\n  签到成功: ${totalSignSuccess}/${results.length} 个账号\n`;
  summary += `⏰ 执行时间: ${new Date().toLocaleString('zh-CN')}`;
  return summary;
}

async function sendNotification(summary) {
  const title = `三国杀任务执行结果（修复版 + 签到功能）`;
  if (typeof notify.sendNotify === 'function') {
    try { await notify.sendNotify(title, summary); return; } catch (err) { /* fallback to console */ }
  }
  console.log(`\n${title}\n${summary}`);
}

// ========= 主入口 =========
async function main() {
  log('info', '🚀 三国杀任务开始执行（优化版 + 签到功能）');
  const accounts = getAccountsFromEnv();
  const accountResults = [];
  for (let i = 0; i < accounts.length; i++) {
    const res = await processAccount(accounts[i]);
    accountResults.push(res);
    if (i < accounts.length - 1) await sleep(CONFIG.ACCOUNT_INTERVAL);
  }
  const summary = generateSummary(accountResults);
  await sendNotification(summary);
  log('success', '🎉 所有账号处理完成');
}

if (require.main === module) {
  main().catch(e => { console.error('❌ 脚本执行失败:', e); process.exit(1); });
}

module.exports = { main, _internal: { CONFIG, createRequestInstance, createAppInstance, getAccountsFromEnv, extractQuizQuestions, normalizeH5Body, decryptH5Payload, postDailyComment, runGuildTask, runCoinTask, runHeatTask, runQuizTask, checkAppToken, buildBullshitEssay, makeDailyPostTitle, executePostTask, executePetTask, getPetStatus, feedCatFood, doWelfareSignIn, runFishPondTask, runFishRewardExchangeTask, runShopExchangeTask, runPetAchievementTask, runPetSocialTask, runVoiceChatTask, voiceRoomSendGift } };
