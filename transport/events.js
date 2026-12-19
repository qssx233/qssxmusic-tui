'use strict';
/**
 * 统一事件总线与 SSE 出口（transport/events.js）
 *
 * 事件命名空间：task.*（下载任务）/ preview.*（试听）/ bili.*（B 站任务）/ log.*（后端日志）。
 * 一条 SSE：GET /api/events?topics=task,preview,bili,log&since=<logId>
 *   - 不传 topics 时默认 task，事件名保持旧名（task-start / song-done …），/api/events 的老调用方无感；
 *   - 其它主题的事件名带前缀（preview.state / bili.task-start / log），避免与 task 的 task-start 撞名；
 *   - 每条事件数据尽量附 taskId / songId / reqId（可用时）。
 * 旧 SSE 路径（/api/preview/events、/api/bili/events、/api/logs/stream）保留为兼容别名，不经过这里。
 */
const EventEmitter = require('events');

const TASK_EVENTS = [
  'task-start', 'task-progress', 'task-verify', 'task-finished',
  'song-start', 'song-progress', 'song-done', 'song-error', 'song-retry', 'song-warn', 'song-upgrade',
];
const BILI_EVENTS = [
  'task-start', 'task-progress', 'task-finished',
  'item-start', 'item-progress', 'item-done', 'item-error', 'item-skip',
];
const PREVIEW_EVENTS = ['state', 'command'];
const LOG_EVENTS = ['log'];
const TOPICS = {
  task: TASK_EVENTS,
  preview: PREVIEW_EVENTS,
  bili: BILI_EVENTS,
  log: LOG_EVENTS,
};

/** 给事件负载补上下文（不改原对象：浅拷贝，避免影响业务方持有的引用） */
function withContext(event, data) {
  if (!data || typeof data !== 'object') return data;
  const out = { ...data };
  if (out.taskId === undefined && out.id !== undefined && /^task/.test(event)) out.taskId = out.id;
  if (out.songId === undefined && /^song/.test(event) && out.id !== undefined) out.songId = out.id;
  return out;
}

function createEventBus() {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const attached = new Set();
  let attachedLogger = null;

  /** 发布一条命名空间事件：topic + 原名；topic='task' 时事件名保持旧名 */
  function publish(topic, event, data, extra = {}) {
    const name = topic === 'task' ? event : `${topic}.${event}`;
    const payload = withContext(event, data);
    bus.emit('message', { topic, event: name, orig: event, data: payload, ...extra });
  }

  /**
   * 接入事件源（幂等）。
   * @param {{manager?:object, biliManager?:object, preview?:object, logger?:object}} sources
   */
  function attach(sources = {}) {
    const { manager, biliManager, preview, logger } = sources;
    if (manager && manager.emitter && !attached.has(manager)) {
      attached.add(manager);
      for (const ev of TASK_EVENTS) {
        manager.emitter.on(ev, (d) => publish('task', ev, d, { taskId: d && (d.taskId || (ev.startsWith('task') ? d.id : undefined)) }));
      }
    }
    if (biliManager && biliManager.emitter && !attached.has(biliManager)) {
      attached.add(biliManager);
      for (const ev of BILI_EVENTS) {
        biliManager.emitter.on(ev, (d) => publish('bili', ev, d, { taskId: d && d.taskId }));
      }
    }
    if (preview && typeof preview.on === 'function' && !attached.has(preview)) {
      attached.add(preview);
      for (const ev of PREVIEW_EVENTS) preview.on(ev, (d) => publish('preview', ev, d));
    }
    if (logger && typeof logger.subscribe === 'function' && !attached.has(logger)) {
      attached.add(logger);
      attachedLogger = logger;
      logger.subscribe((entry) => publish('log', 'entry', entry));
    }
  }

  /** 解析 topics 查询参数：'task,preview' 或重复 query；默认 task */
  function parseTopics(raw) {
    if (raw === undefined || raw === null || raw === '') return new Set(['task']);
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,，\s]+/);
    const out = new Set();
    for (const t of list) {
      const k = String(t).trim().toLowerCase();
      if (k === 'all' || k === '*') return new Set(Object.keys(TOPICS));
      if (TOPICS[k]) out.add(k);
    }
    if (!out.size) out.add('task');
    return out;
  }

  /**
   * 统一的 SSE 处理函数。挂在 GET /api/events 上。
   * 事件帧：event: <事件名>\ndata: <JSON>\n\n；日志主题用 event: log。
   */
  function sse(req, res) {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.sendDate = false;
    res.flushHeaders && res.flushHeaders();

    const topics = parseTopics(req.query && req.query.topics);
    const send = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) { /* 客户端已断 */ }
    };

    // 日志主题支持 since 补发（对齐旧 /api/logs/stream）
    if (topics.has('log') && attachedLogger && typeof attachedLogger.recent === 'function') {
      const since = Number(req.query && req.query.since) || 0;
      for (const e of attachedLogger.recent({ since, limit: 500 })) send('log', e);
    }

    const onMsg = (msg) => {
      if (!topics.has(msg.topic)) return;
      if (msg.topic === 'task') return send(msg.event, msg.data);
      if (msg.topic === 'log') return send('log', msg.data);
      return send(msg.event, msg.data);
    };
    bus.on('message', onMsg);
    // 新连接先发一条注释帧，客户端能立刻确认已连上（也方便契约测试读首帧）
    try { res.write(': connected\n\n'); } catch (e) { /* 忽略 */ }
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* 忽略 */ } }, 15000);
    if (ping.unref) ping.unref();
    req.on('close', () => { clearInterval(ping); bus.off('message', onMsg); });
  }

  return { bus, publish, attach, sse, parseTopics, TASK_EVENTS, TOPICS };
}

module.exports = { createEventBus, TASK_EVENTS, TOPICS, BILI_EVENTS };
