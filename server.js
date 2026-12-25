/**
 * 双手机实时联机体验服务器 (server.js)
 * 零第三方依赖（纯 Node.js 内置 http/fs/os），用于在真正提审抖音小游戏前，
 * 让你和朋友直接用两部真实手机（同 Wi-Fi 或内网穿透）立刻联机试玩！
 *
 * 启动方式：node server.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const ROUND_FLIPS = [2, 2, 1, 1, 1];
const FLIP_COOLDOWN_MS = 3000; // 每拆 1 盒给对方 3 秒观看与喊停报价的反应窗，防手快秒连点

function serializeRoom(room) {
  return Object.assign({}, room, {
    cooldownMs: Math.max(0, (room.nextFlipAt || 0) - Date.now())
  });
}

// 内存房间与排行榜存储（轻量体验服）
const rooms = new Map();
const boards = {
  wealth: [
    { openid: 'npc_1', nickname: '冬哥要挣零花钱', score: 68500, title: '人间清醒' },
    { openid: 'npc_2', nickname: '奶茶自由小甜', score: 54200, title: '天选欧皇' },
    { openid: 'npc_3', nickname: '三门问题大师', score: 42800, title: '换盒封神' },
    { openid: 'npc_4', nickname: '盲盒欧皇阿杰', score: 31600, title: '机智止盈' },
    { openid: 'npc_5', nickname: '坚持梦想小王', score: 24900, title: '好运爆棚' }
  ],
  daily: [
    { openid: 'npc_d1', nickname: '今日天选欧皇', score: 13999, title: '换盒封神' },
    { openid: 'npc_d2', nickname: '极限超值反转', score: 8600, title: '人间清醒' },
    { openid: 'npc_d3', nickname: '坚持到底不换', score: 8000, title: '梦想成真' }
  ],
  smart: [
    { openid: 'npc_s1', nickname: '1星盒换了6千', score: 5999, title: '人间清醒' },
    { openid: 'npc_s2', nickname: '王总预算终结者', score: 4490, title: '超值反转' },
    { openid: 'npc_s3', nickname: '精准止盈小能手', score: 3150, title: '机智止盈' }
  ]
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml'
};

function shuffle(arr, prevSignature) {
  let result = arr.slice();
  for (let attempt = 0; attempt < 6; attempt++) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = crypto.randomInt(0, i + 1);
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    result = copy;
    const sig = copy.map((it) => it.label + '_' + it.value).join('|');
    if (!prevSignature || sig !== prevSignature) break;
  }
  return result;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        resolve({});
      }
    });
  });
}

function handleRoomApi(action, body) {
  const playerId = String(body.playerId || 'guest_' + Date.now());
  const nickname = String(body.nickname || '梦想家').slice(0, 12);

  if (action === 'createRoom') {
    const items = Array.isArray(body.items) && body.items.length === 9 ? body.items : null;
    if (!items) return { ok: false, error: '必须提供 9 个心愿盲盒配置' };

    let roomCode = String(Math.floor(100000 + Math.random() * 900000));
    while (rooms.has(roomCode)) {
      roomCode = String(Math.floor(100000 + Math.random() * 900000));
    }

    const room = {
      roomCode,
      status: 'waiting', // waiting -> negotiate (双方共创协商盲盒) -> pick_hole -> flip -> duo_banker_input -> offer -> swap -> result
      hostId: playerId,
      hostName: nickname,
      guestId: '',
      guestName: '',
      unit: body.unit || '元',
      poolName: body.poolName || '好友心愿盲盒',
      poolItems: items.map((it) => Object.assign({}, it)),
      hostReady: false,
      guestReady: false,
      lastEditNote: '进房后可一起修改 9 个盲盒，双方同意后自动盲洗开局',
      lastEditedSlot: -1,
      cards: [],
      holeCardId: null,
      roundIndex: 0,
      flipsLeftInRound: ROUND_FLIPS[0],
      currentOffer: 0,
      offerHistory: [],
      bankerNote: '房间已建好！分享给好友，一起商量盲盒内容后开局~',
      swapped: false,
      acceptedOffer: false,
      nextFlipAt: 0,
      holdReturnStatus: 'flip',
      lastCardOrder: '',
      messages: [],
      updatedAt: Date.now()
    };
    rooms.set(roomCode, room);
    return { ok: true, role: 'banker', room: serializeRoom(room) };
  }

  const code = String(body.roomCode || '').trim();
  const room = rooms.get(code);
  if (!room) return { ok: false, error: '未找到房间 ' + code + '（可能已过期或房间码输错）' };

  if (action === 'getRoom') {
    return { ok: true, room: serializeRoom(room) };
  }

  if (action === 'joinRoom') {
    if (room.guestId && room.guestId !== playerId && room.hostId !== playerId) {
      return { ok: false, error: '该房间已有两位好友在玩啦' };
    }
    if (!room.guestId && room.hostId !== playerId) {
      room.guestId = playerId;
      room.guestName = nickname;
      room.status = 'negotiate';
      room.hostReady = false;
      room.guestReady = false;
      room.lastEditNote = nickname + ' 已入座！一起商量 9 个盲盒内容，都同意后开局';
      room.bankerNote = room.lastEditNote;
      room.updatedAt = Date.now();
    }
    return {
      ok: true,
      role: room.hostId === playerId ? 'banker' : 'challenger',
      room: serializeRoom(room)
    };
  }

  // 双方共创协商：任意一方修改单个盲盒文字/价格，实时同步给对方并重置同意状态防偷改
  if (action === 'updateSlot') {
    if (room.status !== 'waiting' && room.status !== 'negotiate') {
      return { ok: false, error: '当前阶段不可修改盲盒' };
    }
    const idx = Number(body.slotIndex);
    if (isNaN(idx) || idx < 0 || idx > 8 || !body.item) {
      return { ok: false, error: '无效盲盒位置' };
    }
    room.poolItems[idx] = Object.assign({}, body.item);
    room.hostReady = false;
    room.guestReady = false;
    room.lastEditedSlot = idx;
    room.lastEditNote = nickname + ' 把 #' + (idx + 1) + ' 改成了「' + body.item.label + '」';
    room.bankerNote = room.lastEditNote;
    room.updatedAt = Date.now();
    return { ok: true, room };
  }

  // 双方互换角色（谁当出题官、谁当拆盒人）
  if (action === 'swapRoles') {
    if (room.status !== 'negotiate' || !room.guestId) {
      return { ok: false, error: '双方到齐后才能互换角色' };
    }
    const tmpId = room.hostId;
    const tmpName = room.hostName;
    room.hostId = room.guestId;
    room.hostName = room.guestName;
    room.guestId = tmpId;
    room.guestName = tmpName;
    room.hostReady = false;
    room.guestReady = false;
    room.lastEditNote = '已互换身份：' + room.hostName + '(出题官) vs ' + room.guestName + '(拆盒人)';
    room.bankerNote = room.lastEditNote;
    room.updatedAt = Date.now();
    return { ok: true, room };
  }

  // 同意这套盲盒：双方都同意后立刻执行真正随机盲洗发盒！
  if (action === 'toggleReady') {
    if (room.status !== 'negotiate') return { ok: false, error: '当前不在协商阶段' };
    if (playerId === room.hostId) {
      room.hostReady = !room.hostReady;
    } else if (playerId === room.guestId) {
      room.guestReady = !room.guestReady;
    }
    if (room.hostReady && room.guestReady) {
      const shuffled = shuffle(room.poolItems, room.lastCardOrder);
      room.lastCardOrder = shuffled.map((it) => it.label + '_' + it.value).join('|');
      room.cards = shuffled.map((it, idx) => ({ id: idx + 1, item: Object.assign({}, it), state: 'hidden' }));
      room.status = 'pick_hole';
      room.roundIndex = 0;
      room.flipsLeftInRound = 7;
      room.nextFlipAt = 0;
      room.bankerNote = '已真随机打乱 9 个盲盒！请拆盒人挑 1 个幸运盒~';
    } else {
      room.lastEditNote =
        (room.hostReady ? '出题官已同意，等拆盒人确认' : room.guestReady ? '拆盒人已同意，等出题官确认' : '商量中…');
      room.bankerNote = room.lastEditNote;
    }
    room.updatedAt = Date.now();
    return { ok: true, room };
  }

  if (action === 'pickHole') {
    if (room.status !== 'pick_hole') return { ok: false, error: '当前不在选幸运盒阶段' };
    const card = room.cards.find((c) => c.id === body.cardId);
    if (!card || card.state !== 'hidden') return { ok: false, error: '无效盲盒' };
    card.state = 'hole';
    room.holeCardId = card.id;
    room.status = 'flip';
    room.roundIndex = 0;
    room.flipsLeftInRound = 7;
    room.nextFlipAt = 0;
    room.bankerNote = '好友锁定了 #' + card.id + ' 幸运盒，自由拆盒中（随时可喊停报价）';
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  if (action === 'flipCard') {
    if (room.status === 'banker_thinking') {
      return { ok: false, error: '出题官已喊停报价，请稍候…' };
    }
    if (room.status !== 'flip') return { ok: false, error: '当前不在拆盒阶段' };
    const now = Date.now();
    if (room.nextFlipAt && now < room.nextFlipAt) {
      const sec = Math.ceil((room.nextFlipAt - now) / 1000);
      return { ok: false, error: '让对方看一眼结果，' + sec + ' 秒后可拆下一盒' };
    }
    const card = room.cards.find((c) => c.id === body.cardId);
    if (!card || card.state !== 'hidden') return { ok: false, error: '无效盲盒' };
    card.state = 'revealed';
    const hiddenLeft = room.cards.filter((c) => c.state === 'hidden').length;
    room.flipsLeftInRound = Math.max(0, hiddenLeft - 1);
    room.nextFlipAt = now + FLIP_COOLDOWN_MS;
    if (hiddenLeft <= 1) {
      room.status = 'swap';
      room.bankerNote = '拆出【' + card.item.label + '】，剩最后 2 盒（可喊停最后报价）';
    } else {
      room.bankerNote = '拆出【' + card.item.label + '】，场上剩 ' + (hiddenLeft + 1) + ' 盒';
    }
    room.updatedAt = now;
    return { ok: true, room: serializeRoom(room) };
  }

  // 出题官一键喊停锁盘，进入报价输入态（对面立即暂停翻盒，杜绝抢翻）
  if (action === 'holdOffer') {
    if (room.hostId && playerId !== room.hostId) {
      return { ok: false, error: '只有出题官可以喊停报价' };
    }
    if (room.status === 'banker_thinking') {
      return { ok: true, room: serializeRoom(room) };
    }
    if (room.status !== 'flip' && room.status !== 'swap') {
      return { ok: false, error: '当前阶段不可喊停报价' };
    }
    room.holdReturnStatus = room.status;
    room.status = 'banker_thinking';
    room.nextFlipAt = 0;
    room.bankerNote = '✋ 出题官已喊停，正在酝酿心意报价…';
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  // 出题官关闭报价窗口不报价，立即放行让对面继续拆盒
  if (action === 'cancelOffer') {
    if (room.hostId && playerId !== room.hostId) {
      return { ok: false, error: '只有出题官可以取消报价' };
    }
    if (room.status !== 'banker_thinking') {
      return { ok: true, room: serializeRoom(room) };
    }
    const hiddenLeft = room.cards.filter((c) => c.state === 'hidden').length;
    room.status = room.holdReturnStatus === 'swap' || hiddenLeft <= 1 ? 'swap' : 'flip';
    room.nextFlipAt = 0;
    room.bankerNote = '出题官暂不报价，已放行请继续拆盒！';
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  if (action === 'sendOffer') {
    if (
      room.status !== 'banker_thinking' &&
      room.status !== 'flip' &&
      room.status !== 'swap' &&
      room.status !== 'duo_banker_input'
    ) {
      return { ok: false, error: '当前阶段暂不可报价' };
    }
    if (room.hostId && playerId !== room.hostId) {
      return { ok: false, error: '只有出题官可以发起报价' };
    }
    const offer = Math.max(0, Math.round(Number(body.offer) || 0));
    room.currentOffer = offer;
    room.offerHistory.push(offer);
    room.status = 'offer';
    room.nextFlipAt = 0;
    room.bankerNote = body.note || '出题官愿用 ' + offer + room.unit + ' 换你的幸运盒，收不收？';
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  if (action === 'decideOffer') {
    if (room.status !== 'offer') return { ok: false, error: '当前不在选择阶段' };
    room.nextFlipAt = 0;
    if (body.accept) {
      room.acceptedOffer = true;
      room.status = 'result';
      room.bankerNote = '达成默契！好友收下了 ' + room.currentOffer + room.unit + '！';
    } else {
      const hiddenLeft = room.cards.filter((c) => c.state === 'hidden').length;
      if (hiddenLeft <= 1) {
        room.status = 'swap';
        room.bankerNote = '坚持梦想！进入终局两个盲盒【换不换】抉择！';
      } else {
        room.roundIndex += 1;
        room.flipsLeftInRound = Math.max(0, hiddenLeft - 1);
        room.status = 'flip';
        room.bankerNote = '拒绝了报价！继续拆盒（出题官可随时喊停报价）';
      }
    }
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  if (action === 'resolveSwap') {
    if (room.status === 'banker_thinking') {
      return { ok: false, error: '出题官正在报价中，请稍候…' };
    }
    if (room.status !== 'swap') return { ok: false, error: '当前不在终局换盒阶段' };
    const now = Date.now();
    if (room.nextFlipAt && now < room.nextFlipAt) {
      const sec = Math.ceil((room.nextFlipAt - now) / 1000);
      return { ok: false, error: '给对方 ' + sec + ' 秒决定是否最后报价' };
    }
    const lastHidden = room.cards.find((c) => c.state === 'hidden');
    const hole = room.cards.find((c) => c.id === room.holeCardId);
    if (body.shouldSwap && lastHidden && hole) {
      hole.state = 'revealed';
      lastHidden.state = 'hole';
      room.holeCardId = lastHidden.id;
    } else if (lastHidden) {
      lastHidden.state = 'revealed';
    }
    room.swapped = !!body.shouldSwap;
    room.acceptedOffer = false;
    room.status = 'result';
    room.nextFlipAt = 0;
    room.bankerNote = body.shouldSwap ? '好友果断换盒！终极揭晓！' : '好友坚守原幸运盒！终极揭晓！';
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  // 同房间再来一局（支持一键互换出题官/拆盒人，无需重新建房输码！）
  if (action === 'rematch') {
    if (!room.guestId) return { ok: false, error: '好友不在房间内，请重新邀请' };
    if (body.swapRoles) {
      const tmpId = room.hostId;
      const tmpName = room.hostName;
      room.hostId = room.guestId;
      room.hostName = room.guestName;
      room.guestId = tmpId;
      room.guestName = tmpName;
    }
    room.status = 'negotiate';
    room.hostReady = false;
    room.guestReady = false;
    room.cards = [];
    room.holeCardId = null;
    room.roundIndex = 0;
    room.flipsLeftInRound = 7;
    room.currentOffer = 0;
    room.offerHistory = [];
    room.swapped = false;
    room.acceptedOffer = false;
    room.nextFlipAt = 0;
    room.holdReturnStatus = 'flip';
    room.lastEditedSlot = -1;
    room.lastEditNote = body.swapRoles
      ? '已互换身份开新局：' + room.hostName + '(出题官) vs ' + room.guestName + '(拆盒人)'
      : '同房间开新局！可微调盲盒或直接点同意开拆';
    room.bankerNote = room.lastEditNote;
    room.updatedAt = Date.now();
    return { ok: true, room: serializeRoom(room) };
  }

  // 局内双人实时文字沟通（支持协商、拆盒、报价全程聊天）
  if (action === 'sendChat') {
    const text = String(body.text || '').trim().slice(0, 40);
    if (!text) return { ok: false, error: '消息不能为空' };
    if (!Array.isArray(room.messages)) room.messages = [];
    const msg = {
      id: Date.now() + '_' + crypto.randomInt(1000, 9999),
      senderId: playerId,
      senderName: nickname,
      role: room.hostId === playerId ? 'banker' : 'challenger',
      text,
      ts: Date.now()
    };
    room.messages.push(msg);
    if (room.messages.length > 30) {
      room.messages = room.messages.slice(-30);
    }
    room.updatedAt = Date.now();
    return { ok: true, message: msg, room: serializeRoom(room) };
  }

  return { ok: false, error: '未知动作: ' + action };
}

function handleBoardApi(action, body) {
  const bType = body.boardType || 'wealth';
  const list = boards[bType] || boards.wealth;

  if (action === 'submitScore') {
    const openid = String(body.playerId || 'guest');
    const score = Math.max(0, Math.round(Number(body.score) || 0));
    const nickname = String(body.nickname || '梦想家').slice(0, 12);
    const title = String(body.title || '白日梦想家').slice(0, 16);
    const existing = list.find((it) => it.openid === openid);
    if (existing) {
      if (score > existing.score) {
        existing.score = score;
        existing.nickname = nickname;
        existing.title = title;
      }
    } else {
      list.push({ openid, nickname, score, title });
    }
    list.sort((a, b) => b.score - a.score);
    return { ok: true };
  }

  if (action === 'getBoard') {
    return { ok: true, boardType: bType, list: list.slice(0, 10) };
  }

  return { ok: false, error: '未知榜单操作' };
}

function getLanIps() {
  const ips = [];
  const nets = os.networkInterfaces();
  Object.keys(nets).forEach((name) => {
    (nets[name] || []).forEach((net) => {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    });
  });
  return ips;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, 'http://localhost:' + PORT);
  const pathname = urlObj.pathname;

  // API 路由（含抖音云托管强制健康检查 GET /v1/ping）
  if (pathname === '/v1/ping' || pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, rooms: rooms.size });
  }
  if (pathname === '/api/room' && req.method === 'POST') {
    const body = await parseBody(req);
    return sendJson(res, 200, handleRoomApi(body.action, body));
  }
  if (pathname === '/api/board' && req.method === 'POST') {
    const body = await parseBody(req);
    return sendJson(res, 200, handleBoardApi(body.action, body));
  }

  // 静态文件服务（默认入口重定向到 preview.html）
  let relPath = pathname === '/' ? '/preview.html' : decodeURIComponent(pathname);
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(ROOT, safePath);

  if (!fullPath.startsWith(ROOT)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(fullPath, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404);
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    fs.createReadStream(fullPath).pipe(res);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================================');
  console.log('  白日梦想家 · 双手机实时联机体验服务已启动！');
  console.log('  本机访问：http://localhost:' + PORT + '/preview.html');
  const ips = getLanIps();
  if (ips.length) {
    console.log('  同一 Wi-Fi 下，两部手机直接打开下方任一网址即可联机：');
    ips.forEach((ip) => console.log('  👉 http://' + ip + ':' + PORT + '/preview.html'));
  }
  console.log('====================================================');
});
