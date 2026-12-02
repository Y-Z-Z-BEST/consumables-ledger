'use strict';

/* ================= 基础工具 ================= */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const uuid = () => {
  try { if (crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* file:// 下可能没有 */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';

function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || '未命名';
}

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2200);
}

/* ================= 文件存储（IndexedDB） ================= */
const Files = {
  db: null,
  async open() {
    if (this.db) return this.db;
    this.db = await new Promise((res, rej) => {
      const r = indexedDB.open('hclt-files', 1);
      r.onupgradeneeded = e => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('f')) d.createObjectStore('f');
      };
      r.onsuccess = e => res(e.target.result);
      r.onerror = e => rej(e.target.error);
    });
    return this.db;
  },
  async put(id, blob) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('f', 'readwrite');
      tx.objectStore('f').put(blob, id);
      tx.oncomplete = () => res(id);
      tx.onerror = () => rej(tx.error);
    });
  },
  async get(id) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('f', 'readonly');
      const rq = tx.objectStore('f').get(id);
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => rej(rq.error);
    });
  },
  async del(id) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('f', 'readwrite');
      tx.objectStore('f').delete(id);
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
    });
  }
};

const URLS = new Map();
async function fileURL(id, path) {
  if (URLS.has(id)) return URLS.get(id);
  let blob = await Files.get(id);
  if (!blob && path && cloudActive()) {
    try {
      const { data } = await Cloud.sb.storage.from('ledger').download(path);
      if (data) { blob = data; await Files.put(id, blob); }
    } catch (e) { console.warn('从云端取文件失败', e); }
  }
  if (!blob) return null;
  const u = URL.createObjectURL(blob);
  URLS.set(id, u);
  return u;
}
function dropURL(id) {
  if (URLS.has(id)) { URL.revokeObjectURL(URLS.get(id)); URLS.delete(id); }
}

/* ================= 状态 ================= */
const LS_KEY = 'hclt.v1';
let S = { lists: [], activeId: null, filter: 'all', query: '' };
let SEL = new Set();
let PICK = new Set();
let VIEW = 'home';   // 'home' = 全部清单总览，'list' = 某份清单里面
let chatTimer = null;
let chatPeer = null;
let CHAT_SUMMARY = {};
let ADMIN_STATS = null;

async function loadAdminStats() {
  ADMIN_STATS = null;
  if (!cloudActive()) return;
  try {
    const { data: ad } = await Cloud.sb.rpc('is_admin');
    if (!ad) return;
    const { data, error } = await Cloud.sb.rpc('admin_stats');
    if (error) return;
    ADMIN_STATS = typeof data === 'string' ? JSON.parse(data) : data;
  } catch (e) { ADMIN_STATS = null; }
}

function save() {
  save_quiet();
  schedulePush();
}

function load() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) {
      const o = JSON.parse(raw);
      S.lists = Array.isArray(o.lists) ? o.lists : [];
      S.activeId = o.activeId || (S.lists[0] && S.lists[0].id) || null;
    }
  } catch (e) { console.warn('读取本地数据失败', e); }
  if (!S.lists.some(l => l.id === S.activeId)) S.activeId = S.lists[0] ? S.lists[0].id : null;
}

function newList(name) {
  return {
    id: uuid(),
    name: name || ('清单 ' + today()),
    date: today(),
    note: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    createdBy: (typeof Cloud !== 'undefined' && Cloud.user) ? Cloud.user.id : null,
    items: [],
    invoices: []
  };
}

function cur() { return S.lists.find(l => l.id === S.activeId) || S.lists[0]; }

/* ================= 云端（Supabase） ================= */
const CFG = {
  url: 'https://axtugiinakzfgivolbbb.supabase.co',
  key: 'sb_publishable_F7PQdg0ibnkogUBeT7bNFQ_sEZ4GtkO'
};

const Cloud = {
  sb: null,
  user: null,
  booted: false,
  quiet: false,

  boot() {
    if (!window.supabase || !window.supabase.createClient) return false;
    try {
      this.sb = window.supabase.createClient(CFG.url, CFG.key, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false }
      });
      this.booted = true;
    } catch (e) {
      console.warn('Supabase 初始化失败', e);
      this.booted = false;
    }
    return this.booted;
  },

  async restore() {
    if (!this.booted) return null;
    try {
      const { data } = await this.sb.auth.getSession();
      this.user = data && data.session ? data.session.user : null;
    } catch (e) { this.user = null; }
    return this.user;
  },

  async signIn(email, password) {
    const { data, error } = await this.sb.auth.signInWithPassword({ email, password });
    if (error) throw new Error(translateAuthError(error.message));
    this.user = data.user;
    return data.user;
  },

  async signUp(email, password, displayName) {
    const { data, error } = await this.sb.auth.signUp({
      email, password, options: { data: { display_name: displayName } }
    });
    if (error) throw new Error(translateAuthError(error.message));
    return data;
  },

  async checkInvite(code) {
    const { data, error } = await this.sb.rpc('check_invite', { p_code: code });
    if (error) throw new Error('邀请码校验失败：' + error.message);
    return !!data;
  },

  async claimInvite(code) {
    try {
      const { data } = await this.sb.rpc('claim_invite', { p_code: code });
      return !!data;
    } catch (e) { return false; }
  },

  async signOut() {
    try { await this.sb.auth.signOut(); } catch (e) { /* 忽略 */ }
    this.user = null;
  }
};

function translateAuthError(msg) {
  const m = String(msg || '');
  if (/Invalid login credentials/i.test(m)) return '邮箱或密码不对';
  if (/User already registered/i.test(m)) return '这个邮箱已经注册过了，直接登录吧';
  if (/Password should be at least/i.test(m)) return '密码太短，至少要 6 位';
  if (/Email not confirmed/i.test(m)) return '邮箱还没验证，先去点邮件里的链接';
  if (/Unable to validate email/i.test(m)) return '邮箱格式不对';
  if (/rate limit|Too many/i.test(m)) return '试得太频繁了，歇一会儿再来';
  return m;
}

function cloudActive() { return !!(Cloud.user && Cloud.sb); }

function save_quiet() {
  localStorage.setItem(LS_KEY, JSON.stringify({ lists: S.lists, activeId: S.activeId }));
}

let pushTimer = null;
function schedulePush() {
  if (!cloudActive() || Cloud.quiet) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushAll().catch(e => console.warn('同步失败：', e && e.message ? e.message : e));
  }, 1400);
}

async function pushAll() {
  if (!cloudActive()) return;
  for (const list of S.lists) await pushOneList(list);
}

async function pushOneList(list) {
  const sb = Cloud.sb;

  const { error: e0 } = await sb.from('lists').upsert({
    id: list.id,
    name: list.name,
    list_date: list.date || today(),
    note: list.note || '',
    created_by: Cloud.user.id,
    updated_at: new Date().toISOString()
  });
  if (e0) throw e0;

  // 确保创建人在成员表里有 owner 记录
  await sb.from('list_members').upsert(
    { list_id: list.id, user_id: Cloud.user.id, role: 'owner' },
    { onConflict: 'list_id,user_id' }
  );

  // --- 物品 ---
  const localItemIds = list.items.map(i => i.id);
  const { data: cloudItems } = await sb.from('items').select('id').eq('list_id', list.id);
  const deadItems = (cloudItems || []).filter(c => !localItemIds.includes(c.id)).map(c => c.id);
  if (deadItems.length) await sb.from('items').delete().in('id', deadItems);

  if (list.items.length) {
    const { error } = await sb.from('items').upsert(list.items.map((it, i) => ({
      id: it.id, list_id: list.id, name: it.name, spec: it.spec || '',
      unit: it.unit || '件', qty: it.qty, got: it.got,
      category: it.category || '其他', note: it.note || '', position: i,
      price: it.price === '' || it.price == null ? null : Number(it.price),
      total: it.total === '' || it.total == null ? null : Number(it.total),
      link: it.link || null
    })));
    if (error) throw error;
  }

  // --- 发票 ---
  const localInvIds = list.invoices.map(v => v.id);
  const { data: cloudInv } = await sb.from('invoices').select('id').eq('list_id', list.id);
  const deadInv = (cloudInv || []).filter(c => !localInvIds.includes(c.id)).map(c => c.id);
  if (deadInv.length) await sb.from('invoices').delete().in('id', deadInv);

  if (list.invoices.length) {
    const { error } = await sb.from('invoices').upsert(list.invoices.map(v => ({
      id: v.id, list_id: list.id, number: v.number || '',
      issued_on: v.date || null,
      amount: (v.amount === '' || v.amount == null) ? null : Number(v.amount),
      supplier: v.supplier || '', verified: !!v.verified,
      file_path: v.path || null, file_name: v.fileName || null
    })));
    if (error) throw error;

    await sb.from('invoice_items').delete().in('invoice_id', localInvIds);
    const links = [];
    for (const v of list.invoices) {
      for (const iid of (v.itemIds || [])) links.push({ invoice_id: v.id, item_id: iid });
    }
    if (links.length) {
      const { error: e3 } = await sb.from('invoice_items').insert(links);
      if (e3) throw e3;
    }
  }

  // --- 实物照片 ---
  const itemIds = list.items.map(i => i.id);
  const allPhotos = [];
  for (const it of list.items) for (const p of (it.photos || [])) allPhotos.push({ ...p, itemId: it.id });

  if (itemIds.length) {
    const { data: cloudPh } = await sb.from('photos').select('id').in('item_id', itemIds);
    const pids = allPhotos.map(p => p.id);
    const deadPh = (cloudPh || []).filter(c => !pids.includes(c.id)).map(c => c.id);
    if (deadPh.length) await sb.from('photos').delete().in('id', deadPh);
  }
  if (allPhotos.length) {
    const { error } = await sb.from('photos').upsert(allPhotos.map(p => ({
      id: p.id, item_id: p.itemId, file_path: p.path || '', file_name: p.name || ''
    })));
    if (error) throw error;
  }
}

async function pullAll() {
  if (!cloudActive()) return false;
  const sb = Cloud.sb;
  const hadLocal = S.lists.some(l => l.items && l.items.length);

  const [ls, it, inv, ii, ph] = await Promise.all([
    sb.from('lists').select('*').order('created_at', { ascending: true }),
    sb.from('items').select('*').order('position', { ascending: true }),
    sb.from('invoices').select('*'),
    sb.from('invoice_items').select('*'),
    sb.from('photos').select('*')
  ]);
  if (ls.error) throw ls.error;

  const lists = (ls.data || []).map(l => ({
    id: l.id,
    name: l.name,
    date: l.list_date || today(),
    note: l.note || '',
    createdBy: l.created_by || null,
    createdAt: l.created_at ? new Date(l.created_at).getTime() : Date.now(),
    updatedAt: l.updated_at ? new Date(l.updated_at).getTime() : Date.now(),
    items: [],
    invoices: []
  }));
  const byId = new Map(lists.map(l => [l.id, l]));

  const itemById = new Map();
  for (const r of (it.data || [])) {
    const L = byId.get(r.list_id);
    if (!L) continue;
    const rec = {
      id: r.id, name: r.name, spec: r.spec || '', unit: r.unit || '件',
      qty: Number(r.qty) || 0, got: Number(r.got) || 0,
      category: r.category || '其他', note: r.note || '',
      price: r.price == null ? '' : Number(r.price),
      total: r.total == null ? '' : Number(r.total),
      link: r.link || '',
      photos: [], invoiceId: null
    };
    L.items.push(rec);
    itemById.set(r.id, rec);
  }

  const invById = new Map();
  for (const r of (inv.data || [])) {
    const L = byId.get(r.list_id);
    if (!L) continue;
    const rec = {
      id: r.id,
      number: r.number || '',
      date: r.issued_on || '',
      amount: r.amount == null ? '' : String(r.amount),
      supplier: r.supplier || '',
      verified: !!r.verified,
      path: r.file_path || null,
      fileName: r.file_name || '',
      itemIds: [],
      createdAt: r.created_at ? new Date(r.created_at).getTime() : Date.now()
    };
    L.invoices.push(rec);
    invById.set(r.id, rec);
  }

  for (const r of (ii.data || [])) {
    const v = invById.get(r.invoice_id), item = itemById.get(r.item_id);
    if (v && item) { v.itemIds.push(r.item_id); item.invoiceId = v.id; }
  }

  for (const r of (ph.data || [])) {
    const item = itemById.get(r.item_id);
    if (item) item.photos.push({ id: r.id, name: r.file_name || '', path: r.file_path || '', type: '', size: 0 });
  }

  // 云端还是空的，而本机手头有数据：别覆盖，交给调用方决定要不要推上去
  if (!lists.length && hadLocal) return 'cloud-empty';

  S.lists = lists;
  if (!S.lists.some(l => l.id === S.activeId)) S.activeId = S.lists[0] ? S.lists[0].id : null;
  save_quiet();
  await loadSocial();
  await loadAdminStats();
  return true;
}

/* ================= 好友与清单成员 ================= */
let FRIENDS = [];
let MEMBERS = {};
let ROLES = {};

const ROLE_LABEL = { owner: '创建人', full: '完全访问', edit: '可编辑', upload: '仅可上传' };

async function loadSocial() {
  FRIENDS = [];
  MEMBERS = {};
  ROLES = {};
  if (!cloudActive()) return;
  const myId = Cloud.user.id;

  try {
    const { data: fr } = await Cloud.sb.from('friendships').select('friend_id').eq('user_id', myId);
    const fids = (fr || []).map(r => r.friend_id);
    if (fids.length) {
      const { data: ms } = await Cloud.sb.from('members').select('id, display_name, email').in('id', fids);
      FRIENDS = (ms || []).map(m => ({ id: m.id, name: m.display_name || m.email || '好友', email: m.email || '' }));
    }
  } catch (e) { console.warn('好友加载失败', e); }

  try {
    const { data, error } = await Cloud.sb.from('list_members').select('list_id, user_id, role');
    if (!error) {
      const need = new Set();
      for (const r of (data || [])) {
        (MEMBERS[r.list_id] = MEMBERS[r.list_id] || []).push({ userId: r.user_id, role: r.role, name: '' });
        if (r.user_id === myId) ROLES[r.list_id] = r.role;
        need.add(r.user_id);
      }
      if (need.size) {
        const { data: ms } = await Cloud.sb.from('members').select('id, display_name, email').in('id', Array.from(need));
        const map = {};
        for (const m of (ms || [])) map[m.id] = m.display_name || m.email || '成员';
        for (const k in MEMBERS) for (const m of MEMBERS[k]) m.name = map[m.userId] || '成员';
      }
    }
  } catch (e) { console.warn('成员加载失败', e); }
}

function roleOf(listId) {
  if (ROLES[listId]) return ROLES[listId];
  const l = S.lists.find(x => x.id === listId);
  if (!l) return null;
  if (l.createdBy && Cloud.user && l.createdBy === Cloud.user.id) return 'owner';
  if (!cloudActive()) return 'owner';   // 没登录，本机模式全部可编辑
  if (!l.createdBy) return 'owner';     // 本地刚建、还没上云的清单
  return null;
}

function canEditList(listId) { return ['owner', 'full', 'edit'].includes(roleOf(listId)); }
function canManageList(listId) { return ['owner', 'full'].includes(roleOf(listId)); }
function canSeeList(listId) { return !!roleOf(listId); }

/* ================= 分类词典 ================= */
const CAT_DICT = [
  ['办公耗材', '纸张 复印纸 打印纸 A4 A3 B5 相纸 便签 便利贴 笔记本 记录本 文件夹 档案袋 文件筐 订书针 订书机 回形针 长尾夹 燕尾夹 夹子 中性笔 签字笔 圆珠笔 铅笔 记号笔 马克笔 白板笔 橡皮 尺子 笔筒 笔袋 胶水 固体胶 双面胶 印泥 印油 标签纸 信封 计算器 硒鼓 墨盒 碳粉 色带 打孔机 切纸'],
  ['电子元件', '电阻 电容 电感 二极管 三极管 稳压 光耦 继电器 晶振 数码管 芯片 单片机 stm32 51 avr esp32 esp8266 arduino 开发板 模块 传感器 运放 场效应 可控硅 LED 灯珠 排针 排母 面包板 洞洞板 万用板 焊锡丝 焊锡膏 助焊剂 松香 吸锡带 烙铁 热风枪 万用表 示波器 逻辑分析仪 电容屏 摄像头'],
  ['线材连接', '杜邦线 排线 跳线 网线 数据线 电源线 USB HDMI Type-C 音频线 同轴线 光纤 端子 插头 插座 航空插头 接线端子 冷压端子 XH PH ZH 牛角 延长线 转接线 转接头 BNC SMA 香蕉头 电缆 屏蔽线 硅胶线'],
  ['工具五金', '螺丝 螺钉 螺母 螺栓 垫片 弹垫 平垫 自攻 机丝 膨胀 扳手 钳子 尖嘴钳 斜口钳 剥线钳 镊子 美工刀 剪刀 电钻 钻头 丝锥 砂纸 锉刀 锤子 螺丝刀 批头 内六角 热熔胶 胶枪 扎带 尼龙扎带 卡箍 轴承 滑轮 角码 铝型材 铆钉 拉铆 手电钻 台钳'],
  ['3D打印', 'PLA PETG ABS TPU 树脂 光敏 打印耗材 线材卷 喷嘴 热床 打印板 支撑 硅胶 干燥盒 料盘 涂胶'],
  ['实验耗材', '试管 烧杯 量筒 滴管 移液枪 枪头 培养皿 培养基 试剂 滤纸 试纸 离心管 载玻片 盖玻片 无水乙醇 蒸馏水 玻璃棒 洗耳球 培养箱'],
  ['清洁防护', '口罩 手套 护目镜 防护 面罩 消毒 酒精 洗手液 抹布 无尘布 纸巾 垃圾袋 拖把 扫把 清洁剂 洗涤剂 棉签 清洗剂'],
  ['包装物流', '纸箱 气泡膜 泡沫 珍珠棉 胶带 封箱 标签 快递袋 缠绕膜 打包带 托盘 缓冲 填充 自封袋 塑料袋'],
  ['图书资料', '教材 书籍 手册 图册 图纸 资料 文献 印刷 装订 打印装订']
];

const ALL_CATS = CAT_DICT.map(c => c[0]).concat(['其他']);

function classify(name, spec) {
  const text = (String(name || '') + ' ' + String(spec || '')).toLowerCase();
  let best = '', bestScore = 0;
  for (const [cat, words] of CAT_DICT) {
    let score = 0;
    for (const w of words.split(/\s+/)) {
      const k = w.toLowerCase();
      if (k && text.includes(k)) score += k.length * (k.length >= 3 ? 2 : 1);
    }
    if (score > bestScore) { bestScore = score; best = cat; }
  }
  return bestScore >= 2 ? best : '其他';
}

/* ================= 表格解析 ================= */
const HEAD_MAP = {
  name: ['品名', '名称', '物品', '物料', '耗材', '产品', '货品', 'name'],
  spec: ['型号', '规格', '尺寸', '参数', '说明'],
  price: ['单价', '价格', '售价', 'price'],
  qty: ['数量', '数目', '订购', '采购数', '个数', '套数', 'num', 'qty', 'count'],
  total: ['总价', '小计', '合计', '金额', 'total'],
  link: ['链接', '网址', 'url', 'link', '购买'],
  unit: ['单位', 'unit'],
  cat: ['分类', '类别', '种类', 'cat'],
  note: ['备注', '用途', 'note']
};

function numOrEmpty(v) {
  const s = String(v == null ? '' : v).replace(/[^\d.\-]/g, '');
  if (!s) return '';
  const n = parseFloat(s);
  return isFinite(n) ? n : '';
}

function splitCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === ',' && !q) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map(s => s.trim());
}

function parseLine(line) {
  let s = line.replace(/^\s*(?:\d+[.、)）]\s*|[-*·]\s*)/, '').trim();
  let qty = 1, unit = '';
  const unitRe = /(\d+(?:\.\d+)?)\s*(个|件|包|盒|卷|米|张|套|只|根|片|颗|台|把|支|块|组|袋|公斤|千克|kg|克|g|ml|毫升|升|瓶|本|条|副|对|双|枚|粒|筒|盘|箱|捆|沓|令)/gi;
  let last = null, m;
  while ((m = unitRe.exec(s)) !== null) last = m;
  if (last) {
    qty = parseFloat(last[1]) || 1;
    unit = last[2];
    s = (s.slice(0, last.index) + ' ' + s.slice(last.index + last[0].length));
  } else {
    const m2 = s.match(/^(.*\S)\s+(\d+(?:\.\d+)?)\s*$/);
    if (m2) { qty = parseFloat(m2[2]) || 1; s = m2[1]; }
  }
  s = s.replace(/\s{2,}/g, ' ').replace(/^[-–—:：,，、|]+|[-–—:：,，、|]+$/g, '').trim();
  return { name: s || line.trim(), spec: '', qty, unit, price: '', total: '', link: '' };
}

function parseInput(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  if (!raw.length) return [];

  const tabCount = raw.filter(l => l.includes('\t')).length;
  const commaCount = raw.filter(l => l.split(',').length > 1).length;
  let rows;
  if (tabCount >= raw.length * 0.5) rows = raw.map(l => l.split('\t').map(s => s.trim()));
  else if (commaCount >= raw.length * 0.5) rows = raw.map(splitCsvLine);
  else rows = raw.map(l => [l]);

  let header = null;
  const first = rows[0].map(s => s.toLowerCase());
  const isHeader = rows[0].length > 1 && !/\d/.test(rows[0].join('')) && first.some(c => {
    return Object.values(HEAD_MAP).some(list => list.some(k => c.includes(k.toLowerCase())));
  });

  if (isHeader) {
    header = {};
    rows[0].forEach((c, i) => {
      const lc = String(c).toLowerCase().trim();
      let bestKey = null, bestLen = 0;
      for (const [key, list] of Object.entries(HEAD_MAP)) {
        for (const k of list) {
          const kk = k.toLowerCase();
          if (lc.includes(kk) && kk.length > bestLen) { bestKey = key; bestLen = kk.length; }
        }
      }
      if (bestKey && !(bestKey in header)) header[bestKey] = i;
    });
    rows = rows.slice(1);
  } else if (rows[0].length === 1) {
    return raw.map(parseLine).filter(r => r.name);
  }

  const out = [];
  for (const r of rows) {
    if (!r || !r.length) continue;
    let name, qty, spec, unit, cat, note, price = '', total = '', link = '';
    if (header) {
      name = r[header.name] || '';
      qty = parseFloat(r[header.qty]) || 1;
      spec = r[header.spec] || '';
      unit = r[header.unit] || '';
      cat = r[header.cat] || '';
      note = r[header.note] || '';
      if (header.price != null) price = numOrEmpty(r[header.price]);
      if (header.total != null) total = numOrEmpty(r[header.total]);
      if (header.link != null) link = String(r[header.link] || '').trim();
    } else {
      name = r[0] || '';
      qty = parseFloat(r[1]) || 1;
      spec = r[2] || '';
      unit = r[3] || '';
      cat = r[4] || '';
    }
    if (!name) continue;
    if (!unit) {
      const p = String(r[header ? header.qty : 1] || '');
      const um = p.match(/(个|件|包|盒|卷|米|张|套|只|根|片|颗|台|把|支|块|组|袋|瓶|本|条|副|对|双|枚|粒|筒|盘|箱)/);
      if (um) unit = um[1];
    }
    out.push({
      name: String(name).trim(),
      spec: spec ? String(spec).trim() : '',
      qty: qty > 0 ? qty : 1,
      unit: unit ? String(unit).trim() : '',
      cat: cat ? String(cat).trim() : '',
      note: note ? String(note).trim() : '',
      price, total, link
    });
  }
  return out;
}

/* ================= 物品与统计 ================= */
function itemState(it) {
  if (it.got >= it.qty) return 'done';
  if (it.got > 0) return 'short';
  return 'todo';
}
function isComplete(it) {
  return it.got >= it.qty && (it.photos && it.photos.length > 0) && !!it.invoiceId;
}
function invoiceOf(list, id) { return (list.invoices || []).find(v => v.id === id) || null; }
function invoiceOfItem(list, itemId) {
  return (list.invoices || []).find(v => v.itemIds && v.itemIds.includes(itemId)) || null;
}
function findItem(list, id) { return list.items.find(i => i.id === id); }

function stats(list) {
  let total = list.items.length, done = 0, short = 0, fee = 0;
  for (const it of list.items) {
    if (isComplete(it)) done++;
    short += Math.max(0, it.qty - it.got);
    if (it.got >= it.qty && !isComplete(it)) fee++;
  }
  return { total, done, short, fee };
}

function visibleItems(list) {
  const q = S.query.trim().toLowerCase();
  return list.items.filter(it => {
    if (q && !(it.name + ' ' + (it.spec || '')).toLowerCase().includes(q)) return false;
    if (S.filter === 'short') return it.got < it.qty;
    if (S.filter === 'nofee') return it.got >= it.qty && !isComplete(it);
    if (S.filter === 'done') return isComplete(it);
    return true;
  });
}

/* ================= 渲染 ================= */
function adminBarHTML(s) {
  const MB = 1024 * 1024, GB = MB * 1024;
  const fmt = n => {
    n = Number(n) || 0;
    return n >= GB ? (n / GB).toFixed(2) + ' GB' : n >= MB ? (n / MB).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB';
  };
  const sLeft = Math.max(0, GB - (s.storage_bytes || 0));
  const dLeft = Math.max(0, 500 * MB - (s.db_bytes || 0));
  return `<div class="adminbar" id="adminBar" title="点开看详情">
    <span class="ab-tag">管理员</span>
    <span class="ab-item"><b>${s.users || 0}</b> 用户</span>
    <span class="ab-sep">·</span>
    <span class="ab-item">存储剩 <b>${fmt(sLeft)}</b></span>
    <span class="ab-sep">·</span>
    <span class="ab-item">数据库剩 <b>${fmt(dLeft)}</b></span>
    <span class="ab-more">详情 ›</span>
  </div>`;
}

function bindAdminBar() {
  const bar = $('#adminBar');
  if (bar) bar.onclick = () => openAdminPanel();
}

function renderHome() {
  const board = $('#board');
  const adminBar = ADMIN_STATS ? adminBarHTML(ADMIN_STATS) : '';

  if (!S.lists.length) {
    board.innerHTML = adminBar + `<div class="empty"><b>还没有任何清单</b><p>点右上角「＋ 清单」建一份，一份清单就是一次采购</p></div>`;
    bindAdminBar();
    return;
  }
  board.innerHTML = adminBar + `<div class="homehead"><h1>全部清单</h1><span class="sub">共 ${S.lists.length} 份</span></div>
    <div class="homegrid">${S.lists.map(l => {
      const st = stats(l);
      const pct = st.total ? Math.round(st.done / st.total * 100) : 0;
      const full = st.total > 0 && st.done === st.total;
      return `<article class="lcard ${full ? 'full' : ''}" data-open="${l.id}">
        <h3>${esc(l.name)}</h3>
        <div class="lmeta">${esc(l.date)} · ${st.total} 项 · 缺 ${st.short}</div>
        <div class="lbar"><i style="width:${pct}%"></i></div>
        <div class="lfoot"><span>已齐 ${st.done}/${st.total}</span><span class="pct">${pct}%</span></div>
      </article>`;
    }).join('')}</div>`;
  bindAdminBar();
}

function goHome() {
  VIEW = 'home';
  SEL.clear();
  render();
}

function openList(id) {
  S.activeId = id;
  VIEW = 'list';
  SEL.clear();
  save_quiet();
  render();
}

function render() {
  const isHome = VIEW === 'home';
  const list = cur();

  $('#btnHome').hidden = isHome;
  $('#btnListMenu').hidden = isHome;
  $('#btnExport').hidden = isHome;
  $('#stats').hidden = isHome;
  const filters = document.querySelector('.filters');
  if (filters) filters.hidden = isHome;
  const brand = $('#brandText');
  if (brand) brand.textContent = isHome ? '耗材采购台账' : (list ? list.name : '耗材采购台账');
  document.title = isHome ? '耗材采购台账' : (list ? list.name + ' · 耗材采购台账' : '耗材采购台账');

  const intake = $('#intake');
  if (isHome) { if (intake) intake.hidden = true; renderHome(); updateSelbar(); return; }
  if (!list) { VIEW = 'home'; renderHome(); updateSelbar(); return; }

  if (intake) intake.hidden = !canEditList(list.id);

  // 统计
  const st = stats(list);
  $('#stTotal').textContent = st.total;
  $('#stDone').textContent = st.done;
  $('#stShort').textContent = st.short;
  $('#stFee').textContent = st.fee;

  // 主体
  const board = $('#board');
  const items = visibleItems(list);

  if (!list.items.length) {
    board.innerHTML = `<div class="empty">
      <b>这份清单还是空的</b>
      <p>展开上面的「录入耗材表」，把表格粘进去，妾身会自己分类</p>
      <button class="btn btn-ghost btn-sm" id="btnDemo" style="margin-top:18px">载入一组示例看看</button>
    </div>`;
    const bd = $('#btnDemo');
    if (bd) bd.onclick = loadDemo;
    updateSelbar();
    return;
  }
  if (!items.length) {
    board.innerHTML = `<div class="empty"><b>没有符合筛选的物品</b><p>换个筛选条件，或者清空搜索词看看</p></div>`;
    updateSelbar();
    return;
  }

  const groups = new Map();
  for (const it of items) {
    const c = it.category || '其他';
    if (!groups.has(c)) groups.set(c, []);
    groups.get(c).push(it);
  }
  const order = ALL_CATS.concat(Array.from(groups.keys()).filter(c => !ALL_CATS.includes(c)));
  const cats = order.filter(c => groups.has(c));

  board.innerHTML = cats.map(cat => {
    const arr = groups.get(cat);
    const sum = arr.reduce((a, b) => a + (b.qty || 0), 0);
    const doneN = arr.filter(isComplete).length;
    return `<section class="cat">
      <div class="cat-head">
        <h2>${esc(cat)}</h2>
        <span class="cat-meta">${arr.length} 项 · 合计 ${sum} · 已齐 ${doneN}</span>
      </div>
      <div class="grid">${arr.map(it => cardHTML(list, it)).join('')}</div>
    </section>`;
  }).join('');

  updateSelbar();
}

const money = n => '¥' + (Math.round(Number(n) * 100) / 100);

function priceLine(it) {
  const has = v => v !== '' && v != null && isFinite(Number(v));
  if (!has(it.price) && !has(it.total)) return '';
  const parts = [];
  if (has(it.price)) parts.push(money(it.price));
  if (has(it.total)) parts.push('合计 ' + money(it.total));
  return `<p class="item-price">${esc(parts.join(' · '))}</p>`;
}

function cardHTML(list, it) {
  const state = itemState(it);
  const gap = Math.max(0, it.qty - it.got);
  const pct = it.qty > 0 ? Math.min(100, Math.round(it.got / it.qty * 100)) : 0;
  const hasPhoto = it.photos && it.photos.length > 0;
  const hasInv = !!it.invoiceId;
  const picked = SEL.has(it.id);
  return `<article class="item ${picked ? 'picked' : ''}" data-st="${state}" data-id="${it.id}">
    <div class="pick" data-act="pick" data-id="${it.id}">✓</div>
    <h3 class="item-name">${esc(it.name)}</h3>
    <p class="item-spec ${it.spec ? '' : 'blank'}">${it.spec ? esc(it.spec) : '未填型号'}</p>
    ${priceLine(it)}
    <div class="item-qty">
      <b>${it.got}</b><span class="slash">/</span><span class="need">${it.qty}</span>
      <span class="unit">${esc(it.unit || '件')}</span>
    </div>
    <div class="bar"><i style="width:${pct}%"></i></div>
    <div class="item-foot">
      <span class="dot ${hasPhoto ? 'on' : ''}">照</span>
      <span class="dot ${hasInv ? 'on' : ''}">票</span>
      ${state === 'done' ? `<span class="item-gap ok">已齐</span>` : `<span class="item-gap">缺 ${gap}</span>`}
    </div>
  </article>`;
}

function updateSelbar() {
  const bar = $('#selbar');
  SEL = new Set(Array.from(SEL).filter(id => cur() && findItem(cur(), id)));
  $('#selCount').textContent = SEL.size;
  bar.classList.toggle('on', SEL.size > 0);
  $$('.item').forEach(el => el.classList.toggle('picked', SEL.has(el.dataset.id)));
}

/* ================= 事件 ================= */
$('#btnHome').addEventListener('click', goHome);

$$('.chip').forEach(c => c.addEventListener('click', () => {
  $$('.chip').forEach(x => x.classList.remove('on'));
  c.classList.add('on');
  S.filter = c.dataset.filter;
  render();
}));

$('#search').addEventListener('input', e => { S.query = e.target.value; render(); });

$('#board').addEventListener('click', e => {
  const opener = e.target.closest('[data-open]');
  if (opener) { openList(opener.dataset.open); return; }
  const pick = e.target.closest('[data-act="pick"]');
  if (pick) {
    e.stopPropagation();
    const id = pick.dataset.id;
    if (SEL.has(id)) SEL.delete(id); else SEL.add(id);
    const card = pick.closest('.item');
    if (card) card.classList.toggle('picked', SEL.has(id));
    updateSelbar();
    return;
  }
  const card = e.target.closest('.item');
  if (card) openItem(card.dataset.id);
});

$('#btnClearSel').addEventListener('click', () => { SEL.clear(); updateSelbar(); });

$('#btnNewList').addEventListener('click', () => {
  openSheet('新建清单', `
    <div class="field"><label>清单名称</label><input class="input" id="nlName" placeholder="例如：10月耗材采购"></div>
    <div class="field"><label>说明（可不填）</label><input class="input" id="nlNote" placeholder="例如：实验室日常补货"></div>
  `, [['取消', 'ghost', closeSheet], ['创建', 'primary', () => {
    const name = $('#nlName').value.trim() || ('清单 ' + today());
    const l = newList(name);
    l.note = $('#nlNote').value.trim();
    S.lists.unshift(l);
    S.activeId = l.id;
    VIEW = 'list';
    SEL.clear();
    save(); closeSheet(); render();
  }]]);
  setTimeout(() => $('#nlName') && $('#nlName').focus(), 50);
});

$('#btnParse').addEventListener('click', () => {
  const text = $('#pasteArea').value;
  if (!text.trim()) { toast('先粘点内容进来'); return; }
  const rows = parseInput(text);
  if (!rows.length) { toast('没解析出东西，检查下格式'); return; }
  const list = cur();
  let added = 0;
  for (const r of rows) {
    const cat = r.cat && ALL_CATS.includes(r.cat) ? r.cat : classify(r.name, r.spec);
    list.items.push({
      id: uuid(),
      name: r.name,
      spec: r.spec || '',
      unit: r.unit || '件',
      qty: r.qty || 1,
      got: 0,
      category: cat,
      photos: [],
      invoiceId: null,
      note: r.note || '',
      price: r.price === '' || r.price == null ? '' : r.price,
      total: r.total === '' || r.total == null ? '' : r.total,
      link: r.link || ''
    });
    added++;
  }
  list.updatedAt = Date.now();
  save();
  $('#pasteArea').value = '';
  $('#intake').open = false;
  render();
  toast(`已录入 ${added} 项，自动分了 ${new Set(list.items.map(i => i.category)).size} 类`);
});

$('#btnClearPaste').addEventListener('click', () => { $('#pasteArea').value = ''; });

$('#fileInput').addEventListener('change', async e => {
  const f = e.target.files[0];
  if (!f) return;
  e.target.value = '';

  if (/\.(xlsx|xls|xlsm)$/i.test(f.name)) {
    if (!window.XLSX) { toast('Excel 解析库没加载起来，检查 vendor/xlsx.full.min.js'); return; }
    try {
      const buf = await f.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
      const tsv = rows.map(r => r.map(c => String(c == null ? '' : c)).join('\t')).join('\n');
      $('#pasteArea').value = tsv;
      $('#intake').open = true;
      toast(`已读入「${wb.SheetNames[0]}」${rows.length} 行，确认无误再点「解析并分类」`);
    } catch (err) {
      toast('读 Excel 失败：' + err.message);
    }
    return;
  }

  const r = new FileReader();
  r.onload = () => {
    $('#pasteArea').value = r.result;
    $('#intake').open = true;
    toast('已读入：' + f.name);
  };
  r.readAsText(f, 'utf-8');
});

/* ================= 弹窗骨架 ================= */
function openSheet(title, bodyHTML, buttons, opts = {}) {
  const mask = $('#mask'), sheet = $('#sheet');
  sheet.innerHTML = `
    <div class="sheet-head">
      <button class="sheet-back" data-back>‹ 返回</button>
      <h3>${esc(title)}</h3>
      <button class="x" data-close>×</button>
    </div>
    <div class="sheet-body">${bodyHTML}</div>
    ${buttons && buttons.length ? `<div class="sheet-foot">${buttons.map((b, i) => `<button class="btn btn-${b[1]}" data-btn="${i}">${esc(b[0])}</button>`).join('')}</div>` : ''}
  `;
  mask.classList.add('on');
  $$('[data-close]', sheet).forEach(b => b.onclick = closeSheet);
  const backBtn = sheet.querySelector('[data-back]');
  if (backBtn) backBtn.onclick = opts.onBack || closeSheet;
  if (buttons) {
    buttons.forEach((b, i) => {
      const el = sheet.querySelector(`[data-btn="${i}"]`);
      if (el) el.onclick = () => b[2]();
    });
  }
  mask.onclick = e => { if (e.target === mask) closeSheet(); };
  if (opts.wide) sheet.style.maxWidth = '680px';
}
function closeSheet() {
  if (chatTimer) { clearInterval(chatTimer); chatTimer = null; }
  chatPeer = null;
  $('#mask').classList.remove('on');
  $('#sheet').innerHTML = '';
  $('#sheet').style.maxWidth = '';
}

/* ================= 物品详情 ================= */
function openItem(id) {
  const list = cur();
  const it = findItem(list, id);
  if (!it) return;
  const inv = invoiceOf(list, it.invoiceId);

  const ro = !canEditList(list.id);
  const body = `
    <div id="edFields" style="display:flex;flex-direction:column;gap:15px">
    <div class="row2">
      <div class="field"><label>物品名称</label><input class="input" id="edName" value="${esc(it.name)}"></div>
      <div class="field"><label>型号 / 规格</label><input class="input" id="edSpec" value="${esc(it.spec)}" placeholder="如 10mm"></div>
    </div>
    <div class="row2">
      <div class="field"><label>分类</label>
        <select class="input" id="edCat">${ALL_CATS.map(c => `<option ${c === it.category ? 'selected' : ''}>${c}</option>`).join('')}</select>
      </div>
      <div class="field"><label>单位</label><input class="input" id="edUnit" value="${esc(it.unit || '件')}"></div>
    </div>

    <div class="row2">
      <div class="field"><label>单价（元）</label><input class="input" id="edPrice" type="number" step="0.01" value="${it.price === '' || it.price == null ? '' : it.price}" placeholder="可不填"></div>
      <div class="field"><label>总价（元）</label><input class="input" id="edTotal" type="number" step="0.01" value="${it.total === '' || it.total == null ? '' : it.total}" placeholder="可不填"></div>
    </div>

    <div class="field">
      <label>购买链接</label>
      <div style="display:flex;gap:8px">
        <input class="input" id="edLink" value="${esc(it.link || '')}" placeholder="https://...">
        <button class="btn btn-ghost btn-sm" id="edLinkOpen" style="flex:none">打开</button>
      </div>
    </div>

    <div class="field">
      <label>数量</label>
      <div class="stepper-line">
        <span class="lbl">需求</span>
        <div class="stepper">
          <button data-step="qty" data-d="-1">−</button>
          <input id="edQty" type="number" min="0" value="${it.qty}">
          <button data-step="qty" data-d="1">＋</button>
        </div>
      </div>
      <div class="stepper-line" style="margin-top:8px">
        <span class="lbl">已到货</span>
        <div class="stepper">
          <button data-step="got" data-d="-1">−</button>
          <input id="edGot" type="number" min="0" value="${it.got}">
          <button data-step="got" data-d="1">＋</button>
        </div>
        <button class="btn btn-ghost btn-sm" id="btnFull">全部到齐</button>
      </div>
    </div>

    <div class="field">
      <div class="sec-title">实物照片 <span class="n">${it.photos.length} 张</span></div>
      <div class="thumbs" id="thumbs">${photosHTML(it)}</div>
    </div>

    <div class="field">
      <div class="sec-title">发票 <span class="n">${inv ? '已挂' : '未挂'}</span></div>
      ${inv ? invoiceCardHTML(list, inv) : `<div class="inv-empty">这张物品还没挂发票</div>`}
      <button class="btn btn-ghost btn-sm" id="btnInvFromItem" style="align-self:flex-start;margin-top:8px">${inv ? '重新指定发票' : '为这项挂一张发票'}</button>
    </div>

    <div class="field">
      <label>备注</label>
      <input class="input" id="edNote" value="${esc(it.note || '')}" placeholder="可不填">
    </div>
    </div>

    ${ro ? '' : `<button class="btn btn-danger btn-sm" id="btnDelItem" style="align-self:flex-start">删除这项物品</button>`}
  `;

  const saveItem = () => {
    it.name = $('#edName').value.trim() || it.name;
    it.spec = $('#edSpec').value.trim();
    it.category = $('#edCat').value;
    it.unit = $('#edUnit').value.trim() || '件';
    it.qty = Math.max(0, parseFloat($('#edQty').value) || 0);
    it.got = Math.max(0, parseFloat($('#edGot').value) || 0);
    it.note = $('#edNote').value.trim();
    it.price = $('#edPrice').value === '' ? '' : (parseFloat($('#edPrice').value) || 0);
    it.total = $('#edTotal').value === '' ? '' : (parseFloat($('#edTotal').value) || 0);
    it.link = $('#edLink').value.trim();
    list.updatedAt = Date.now();
    save(); closeSheet(); render();
  };

  openSheet(it.name, body, ro
    ? [['关闭', 'ghost', closeSheet]]
    : [['完成', 'primary', saveItem]]);

  if (ro) {
    $$('#edFields input, #edFields select').forEach(el => { el.disabled = true; });
    $$('#edFields input, #edFields select').forEach(el => { el.style.background = '#f6f7f4'; });
  }

  // 数量步进
  $$('[data-step]').forEach(b => b.onclick = () => {
    const key = b.dataset.step;
    const inp = key === 'qty' ? $('#edQty') : $('#edGot');
    const v = Math.max(0, (parseFloat(inp.value) || 0) + Number(b.dataset.d));
    inp.value = v;
  });
  $('#btnFull').onclick = () => { $('#edGot').value = $('#edQty').value; };

  const linkBtn = $('#edLinkOpen');
  if (linkBtn) linkBtn.onclick = () => {
    const u = $('#edLink').value.trim();
    if (!u) { toast('还没填链接'); return; }
    window.open(u, '_blank', 'noopener');
  };

  // 传照片
  const thumbs = $('#thumbs');
  thumbs.addEventListener('click', async e => {
    const del = e.target.closest('[data-delphoto]');
    if (del) {
      const pid = del.dataset.delphoto;
      const idx = it.photos.findIndex(p => p.id === pid);
      if (idx >= 0) {
        const ph = it.photos[idx];
        it.photos.splice(idx, 1);
        await Files.del(pid); dropURL(pid);
        if (ph.path && cloudActive()) {
          try { await Cloud.sb.storage.from('ledger').remove([ph.path]); } catch (e) { /* 忽略 */ }
        }
        save();
        thumbs.innerHTML = photosHTML(it);
        render();
      }
      return;
    }
    const add = e.target.closest('[data-addphoto]');
    if (!add) return;
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = true;
    inp.onchange = async () => {
      const fs = Array.from(inp.files);
      for (const f of fs) {
        const fid = uuid();
        await Files.put(fid, f);
        const rec = { id: fid, name: f.name, type: f.type, size: f.size };
        if (cloudActive()) {
          const path = `${list.id}/photos/${fid}${extOf(f.name, f.type)}`;
          const { error } = await Cloud.sb.storage.from('ledger').upload(path, f, { upsert: true });
          if (!error) rec.path = path;
          else console.warn('照片上传失败：', error.message);
        }
        it.photos.push(rec);
      }
      save();
      thumbs.innerHTML = photosHTML(it);
      render();
      toast(fs.length > 1 ? `已添加 ${fs.length} 张照片` : '照片已添加');
    };
    inp.click();
  });

  $('#btnInvFromItem').onclick = () => {
    // 保存当前编辑
    it.name = $('#edName').value.trim() || it.name;
    it.spec = $('#edSpec').value.trim();
    it.qty = Math.max(0, parseFloat($('#edQty').value) || 0);
    it.got = Math.max(0, parseFloat($('#edGot').value) || 0);
    list.updatedAt = Date.now(); save();
    startInvoiceFlow([it.id], inv);
  };

  const delBtn = $('#btnDelItem');
  if (delBtn) delBtn.onclick = async () => {
    if (!confirm('删除「' + it.name + '」？照片和发票关联会一并清掉。')) return;
    const paths = [];
    for (const p of it.photos) {
      await Files.del(p.id); dropURL(p.id);
      if (p.path) paths.push(p.path);
    }
    for (const v of list.invoices) v.itemIds = (v.itemIds || []).filter(x => x !== it.id);
    const dead = list.invoices.filter(v => !(v.itemIds || []).length);
    for (const v of dead) {
      if (v.fileId) { await Files.del(v.fileId); dropURL(v.fileId); }
      if (v.path) paths.push(v.path);
    }
    if (paths.length && cloudActive()) {
      try { await Cloud.sb.storage.from('ledger').remove(paths); } catch (e) { /* 忽略 */ }
    }
    list.invoices = list.invoices.filter(v => (v.itemIds || []).length > 0);
    list.items = list.items.filter(x => x.id !== it.id);
    SEL.delete(it.id);
    list.updatedAt = Date.now();
    save(); closeSheet(); render();
  };
}

function photosHTML(it) {
  const thumbs = it.photos.map(p => `<div class="thumb" data-photoid="${p.id}">
      <img data-src="${p.id}" data-path="${esc(p.path || '')}" alt="${esc(p.name)}">
      <button class="del" data-delphoto="${p.id}" title="删除">×</button>
    </div>`).join('');
  setTimeout(() => {
    $$('#thumbs img[data-src]').forEach(async img => {
      const u = await fileURL(img.dataset.src, img.dataset.path);
      if (u) img.src = u;
    });
  }, 0);
  return thumbs + `<div class="addbox" data-addphoto="1" title="添加照片">＋</div>`;
}

function invoiceCardHTML(list, inv) {
  const items = (inv.itemIds || []).map(id => findItem(list, id)).filter(Boolean);
  return `<div class="invcard has">
    <div class="inv-top">
      <div class="ico">票</div>
      <div class="t">
        <b>${esc(inv.number || inv.fileName || '未命名发票')}</b>
        <span>${esc(inv.date || '未填日期')}${inv.amount ? ' · ¥' + esc(inv.amount) : ''}${inv.verified ? ' · 已核' : ''}</span>
      </div>
    </div>
    <div class="inv-items">${items.map(i => `<em>${esc(i.name)}</em>`).join('')}</div>
  </div>`;
}

/* ================= 发票流程 ================= */
function pickFile(accept) {
  return new Promise(res => {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = accept;
    inp.onchange = () => res(inp.files[0] || null);
    inp.click();
  });
}

async function renderInvPreview(box, fid, fname, fpath) {
  const u = await fileURL(fid, fpath);
  if (!u) {
    box.innerHTML = `<span style="color:var(--miss)">文件没读到，请重新上传</span>`;
    return;
  }
  const blob = await Files.get(fid);
  const isImg = blob ? blob.type.startsWith('image/') : /\.(png|jpe?g|webp|gif)$/i.test(fname || '');
  if (isImg) {
    box.innerHTML = `<img src="${u}" style="max-height:150px;max-width:100%;border-radius:9px;box-shadow:0 1px 3px rgba(0,0,0,.1)">`;
  } else {
    box.innerHTML = `<div style="display:flex;align-items:center;gap:9px;padding:11px;background:#f1f3ef;border-radius:9px">
      <span style="font-size:17px">📄</span>
      <span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink-2)">${esc(fname || '发票文件')}</span>
      <span style="font-size:12px;color:var(--ink-3)">${blob ? fmtSize(blob.size) : ''}</span>
    </div>`;
  }
}

async function startInvoiceFlow(preselect, existing) {
  if (existing) { openInvoiceSheet(existing, preselect, null); return; }
  const f = await pickFile('image/*,.pdf');
  if (!f) return;
  if (f.size > 40 * 1024 * 1024) {
    if (!confirm('这个文件有 ' + fmtSize(f.size) + '，上传会比较慢。仍要继续吗？')) return;
  }
  const fid = uuid();
  await Files.put(fid, f);
  let path = null;
  if (cloudActive()) {
    toast('正在上传发票…');
    const p = `${cur().id}/invoices/${fid}${extOf(f.name, f.type)}`;
    const { error } = await Cloud.sb.storage.from('ledger').upload(p, f, { upsert: true });
    if (error) { toast('发票上传失败：' + error.message); return; }
    path = p;
  }
  openInvoiceSheet(null, preselect, { fid, fname: f.name, fsize: f.size, path });
}

async function openInvoiceSheet(existing, preselect, pending) {
  const list = cur();
  const chosen = new Set(existing ? (existing.itemIds || []) : (preselect || []));
  const fid = existing ? (existing.fileId || existing.id) : pending.fid;
  const fname = existing ? existing.fileName : pending.fname;
  const fpath = existing ? (existing.path || null) : (pending.path || null);
  const editingId = existing ? existing.id : null;

  const body = `
    <div class="field">
      <label>发票文件</label>
      <div id="ivPreview" style="font-size:13px;color:var(--ink-3)">读取中…</div>
    </div>
    <div class="row2">
      <div class="field"><label>发票号码</label><input class="input" id="ivNo" value="${esc(existing ? existing.number : '')}" placeholder="可不填"></div>
      <div class="field"><label>开票日期</label><input class="input" id="ivDate" type="date" value="${esc(existing ? existing.date : today())}"></div>
    </div>
    <div class="row2">
      <div class="field"><label>金额（元）</label><input class="input" id="ivAmount" type="number" step="0.01" value="${esc(existing ? existing.amount : '')}" placeholder="可不填"></div>
      <div class="field"><label>供应商 / 厂家</label><input class="input" id="ivSupplier" value="${esc(existing ? existing.supplier : '')}" placeholder="可不填"></div>
    </div>
    <div class="field">
      <div class="sec-title">这张票包含哪些物品 <span class="n" id="ivPickCount"></span></div>
      <div class="picklist" id="invPickList"></div>
    </div>
    <div class="warnline" style="color:var(--ink-3);background:#f4f6f2">已经是灰勾打勾的，是别的发票已经挂走的物品，这里选不了。</div>
  `;

  openSheet(existing ? '编辑发票' : '上传发票', body, [
    ['取消', 'ghost', closeSheet],
    ['下一步', 'primary', () => goConfirm()]
  ], { wide: true });

  renderInvPreview($('#ivPreview'), fid, fname, fpath);

  const drawPick = () => {
    const box = $('#invPickList');
    box.innerHTML = list.items.map(it => {
      const holder = invoiceOfItem(list, it.id);
      const mine = !holder || holder.id === editingId;
      const label = esc(it.name) + (it.spec ? ' · ' + esc(it.spec) : '');
      if (!mine) {
        return `<div class="pickrow disabled" data-iid="${it.id}">
          <span class="cbox">✓</span>
          <span class="nm">${label}</span>
          <span class="tag">已挂票</span>
        </div>`;
      }
      return `<div class="pickrow ${chosen.has(it.id) ? 'on' : ''}" data-iid="${it.id}">
        <span class="cbox">✓</span>
        <span class="nm">${label}</span>
        <span class="cat-mini">${esc(it.category || '其他')}</span>
      </div>`;
    }).join('');
    $('#ivPickCount').textContent = `已选 ${chosen.size} 项`;
  };
  drawPick();

  $('#invPickList').addEventListener('click', e => {
    const row = e.target.closest('.pickrow');
    if (!row || row.classList.contains('disabled')) return;
    const id = row.dataset.iid;
    if (chosen.has(id)) chosen.delete(id); else chosen.add(id);
    row.classList.toggle('on', chosen.has(id));
    $('#ivPickCount').textContent = `已选 ${chosen.size} 项`;
  });

  const goConfirm = () => {
    if (!chosen.size) { toast('至少要选一项物品'); return; }
    const info = {
      number: $('#ivNo').value.trim(),
      date: $('#ivDate').value,
      amount: $('#ivAmount').value.trim(),
      supplier: $('#ivSupplier').value.trim()
    };
    openInvoiceConfirm(info, Array.from(chosen), { fid, fname }, existing, preselect);
  };
}

function openInvoiceConfirm(info, ids, fileMeta, existing, preselect) {
  const list = cur();
  const items = ids.map(id => findItem(list, id)).filter(Boolean);
  const body = `
    <div class="confirm-box">
      <div class="kv"><span>发票号</span><b>${esc(info.number || '未填')}</b></div>
      <div class="kv"><span>日期</span><b>${esc(info.date || '未填')}</b></div>
      <div class="kv"><span>金额</span><b>${info.amount ? '¥' + esc(info.amount) : '未填'}</b></div>
      <div class="kv"><span>供应商</span><b>${esc(info.supplier || '未填')}</b></div>
    </div>
    <div class="field">
      <div class="sec-title">这张票会携带 ${items.length} 项物品</div>
      <div class="confirm-list">${items.map(i => `<em>${esc(i.name)}${i.spec ? ' · ' + esc(i.spec) : ''}</em>`).join('')}</div>
    </div>
    <div class="warnline">确认之后，以上 ${items.length} 项物品就会被标记成「已有发票」。传错了还能再回来重编。</div>
  `;
  openSheet('确认一下', body, [
    ['返回修改', 'ghost', () => openInvoiceSheet(existing, ids, fileMeta)],
    ['确认上传', 'primary', async () => { await commitInvoice(info, ids, fileMeta, existing); }]
  ], { wide: true, onBack: () => openInvoiceSheet(existing, ids, fileMeta) });
}

function rebuildInvoiceLinks(list) {
  list.items.forEach(it => { it.invoiceId = null; });
  for (const v of list.invoices) {
    v.itemIds = (v.itemIds || []).filter(iid => findItem(list, iid));
    for (const iid of v.itemIds) {
      const it = findItem(list, iid);
      if (it) it.invoiceId = v.id;
    }
  }
}

async function commitInvoice(info, ids, fileMeta, existing) {
  const list = cur();
  if (existing) {
    existing.number = info.number;
    existing.date = info.date;
    existing.amount = info.amount;
    existing.supplier = info.supplier;
    existing.itemIds = ids.slice();
  } else {
    list.invoices.push({
      id: uuid(),
      fileId: fileMeta.fid,
      fileName: fileMeta.fname,
      fileSize: fileMeta.fsize || 0,
      path: fileMeta.path || null,
      number: info.number,
      date: info.date,
      amount: info.amount,
      supplier: info.supplier,
      verified: false,
      itemIds: ids.slice(),
      createdAt: Date.now()
    });
  }
  const emptyInv = list.invoices.filter(v => !(v.itemIds || []).length);
  for (const v of emptyInv) { if (v.fileId) { await Files.del(v.fileId); dropURL(v.fileId); } }
  list.invoices = list.invoices.filter(v => (v.itemIds || []).length > 0);

  rebuildInvoiceLinks(list);
  list.updatedAt = Date.now();
  SEL.clear();
  save();
  closeSheet();
  render();
  toast(existing ? '发票已更新' : `发票已上传，带了 ${ids.length} 项`);
}

function openInvoiceFromSelection() {
  const list = cur();
  const ids = Array.from(SEL).filter(id => {
    const it = findItem(list, id);
    return it && !it.invoiceId;
  });
  const blocked = Array.from(SEL).filter(id => {
    const it = findItem(list, id);
    return it && it.invoiceId;
  });
  if (blocked.length) toast(`有 ${blocked.length} 项已经挂过发票，已跳过`);
  if (!ids.length) { toast('选中的物品都已经有发票了'); return; }
  startInvoiceFlow(ids, null);
}

/* ================= 清单设置与删除 ================= */
function storageOf(list) {
  let bytes = 0, photos = 0, invs = 0;
  for (const it of list.items) {
    photos += it.photos.length;
    for (const p of it.photos) bytes += p.size || 0;
  }
  for (const v of list.invoices) { invs++; bytes += v.fileSize || 0; }
  return { bytes, photos, invs };
}

function openListMenu() {
  const list = cur();
  const st = stats(list);
  const su = storageOf(list);
  const allDone = st.total > 0 && st.done === st.total;

  const body = `
    <div class="field"><label>清单名称</label><input class="input" id="lsName" value="${esc(list.name)}"></div>
    <div class="row2">
      <div class="field"><label>日期</label><input class="input" id="lsDate" type="date" value="${esc(list.date)}"></div>
      <div class="field"><label>说明</label><input class="input" id="lsNote" value="${esc(list.note || '')}" placeholder="可不填"></div>
    </div>
    <div class="confirm-box">
      <div class="kv"><span>物品</span><b>${st.total} 项，已齐 ${st.done} 项，缺 ${st.short} 件</b></div>
      <div class="kv"><span>凭证</span><b>${su.photos} 张实物照，${su.invs} 张发票</b></div>
      <div class="kv"><span>占用</span><b>${fmtSize(su.bytes)}</b></div>
      <div class="kv"><span>我的权限</span><b>${ROLE_LABEL[roleOf(list.id) || (cloudActive() ? '—' : '本机')] || (cloudActive() ? '—' : '本机模式')}</b></div>
    </div>
    ${cloudActive() ? `<div class="field">
      <div class="sec-title">一起整理的人 <span class="n" id="mbCount"></span></div>
      <div class="picklist" id="mbList" style="max-height:220px"></div>
      ${canManageList(list.id) ? `<button class="btn btn-ghost btn-sm" id="btnInvite" style="align-self:flex-start">邀请好友</button>` : ''}
    </div>` : ''}
    ${allDone
      ? `<div class="warnline" style="color:var(--ok);background:#eef7f1">这份清单已经全部齐全，可以放心删除，把空间腾出来。</div>`
      : `<div class="warnline">还有 ${st.total - st.done} 项没齐。现在删也能删，但没齐的东西会一起没掉。</div>`}
    <button class="btn btn-danger" id="btnDelList">删除这份清单</button>
  `;

  openSheet('清单设置', body, [
    ['取消', 'ghost', closeSheet],
    ['保存', 'primary', () => {
      list.name = $('#lsName').value.trim() || list.name;
      list.date = $('#lsDate').value || list.date;
      list.note = $('#lsNote').value.trim();
      list.updatedAt = Date.now();
      save(); closeSheet(); render();
    }]
  ], { wide: true });

  if (cloudActive()) {
    drawMemberList(list);
    const inv = $('#btnInvite');
    if (inv) inv.onclick = () => openInviteSheet(list);
  }
  $('#btnDelList').onclick = () => deleteList(list, allDone, st, su);
}

function drawMemberList(list) {
  const box = $('#mbList');
  if (!box) return;
  const arr = MEMBERS[list.id] || [];
  const manage = canManageList(list.id);
  const cnt = $('#mbCount');
  if (cnt) cnt.textContent = arr.length ? arr.length + ' 位' : '';
  if (!arr.length) {
    box.innerHTML = `<div class="inv-empty">还没邀请别人，点下面「邀请好友」</div>`;
    return;
  }
  box.innerHTML = arr.map(m => {
    const isMe = Cloud.user && m.userId === Cloud.user.id;
    const canChange = manage && m.role !== 'owner' && !isMe;
    const roleUI = canChange
      ? `<select class="input" data-mb-role="${m.userId}" style="width:auto;flex:none;padding:4px 8px;font-size:12.5px">
           ${['full', 'edit', 'upload'].map(r => `<option value="${r}" ${r === m.role ? 'selected' : ''}>${ROLE_LABEL[r]}</option>`).join('')}
         </select>`
      : `<span class="cat-mini">${ROLE_LABEL[m.role] || m.role}</span>`;
    return `<div class="pickrow" style="cursor:default">
      <span class="nm">${esc(m.name)}${isMe ? '（我）' : ''}</span>
      ${roleUI}
      ${canChange ? `<button class="btn btn-text btn-sm" data-mb-del="${m.userId}">移除</button>` : ''}
    </div>`;
  }).join('');

  box.querySelectorAll('[data-mb-role]').forEach(sel => {
    sel.onchange = async () => {
      try {
        const { error } = await Cloud.sb.from('list_members')
          .update({ role: sel.value })
          .eq('list_id', list.id).eq('user_id', sel.dataset.mbRole);
        if (error) throw error;
        await loadSocial();
        drawMemberList(list);
        render();
        toast('权限已改成「' + ROLE_LABEL[sel.value] + '」');
      } catch (e) { toast('改权限失败：' + (e.message || e)); }
    };
  });

  box.querySelectorAll('[data-mb-del]').forEach(btn => {
    btn.onclick = async () => {
      const uid2 = btn.dataset.mbDel;
      const m = arr.find(x => x.userId === uid2);
      if (!confirm('把「' + (m ? m.name : '这位') + '」移出这份清单？')) return;
      try {
        const { error } = await Cloud.sb.from('list_members')
          .delete().eq('list_id', list.id).eq('user_id', uid2);
        if (error) throw error;
        await loadSocial();
        drawMemberList(list);
        toast('已移出');
      } catch (e) { toast('移出失败：' + (e.message || e)); }
    };
  });
}

function openInviteSheet(list) {
  const existing = new Set((MEMBERS[list.id] || []).map(m => m.userId));
  const avail = FRIENDS.filter(f => !existing.has(f.id));
  const chosen = new Set();

  if (!avail.length) {
    openSheet('邀请一起整理', `<div class="inv-empty">没有能邀请的好友。<br>先去「账号 → 好友」把对方加进来，或者对方已经在这份清单里了。</div>`,
      [['知道了', 'ghost', closeSheet]]);
    return;
  }

  const body = `
    <div class="field">
      <div class="sec-title">选好友 <span class="n">${avail.length} 位可选</span></div>
      <div class="picklist" id="ivList" style="max-height:260px">
        ${avail.map(f => `<div class="pickrow" data-iv="${f.id}">
          <span class="cbox">✓</span>
          <span class="nm">${esc(f.name)}</span>
        </div>`).join('')}
      </div>
    </div>
    <div class="field">
      <label>给他们什么权限</label>
      <select class="input" id="ivRole">
        <option value="edit">可编辑 —— 能加物品、改数量、传凭证</option>
        <option value="upload">仅可上传 —— 只能传实物照和发票</option>
        <option value="full">完全访问 —— 等同创建人，还能管成员</option>
      </select>
    </div>
  `;

  openSheet('邀请一起整理', body, [
    ['取消', 'ghost', closeSheet],
    ['邀请', 'primary', async () => {
      if (!chosen.size) { toast('至少选一位'); return; }
      const role = $('#ivRole').value;
      const rows = Array.from(chosen).map(uid2 => ({ list_id: list.id, user_id: uid2, role }));
      try {
        const { error } = await Cloud.sb.from('list_members').upsert(rows, { onConflict: 'list_id,user_id' });
        if (error) throw error;
        await loadSocial();
        closeSheet();
        openListMenu();
        toast(`已邀请 ${rows.length} 位，权限：${ROLE_LABEL[role]}`);
      } catch (e) { toast('邀请失败：' + (e.message || e)); }
    }]
  ], { wide: true });

  $('#ivList').addEventListener('click', e => {
    const row = e.target.closest('[data-iv]');
    if (!row) return;
    const id = row.dataset.iv;
    if (chosen.has(id)) chosen.delete(id); else chosen.add(id);
    row.classList.toggle('on', chosen.has(id));
  });
}

async function deleteList(list, allDone, st, su) {
  const msg = allDone
    ? `「${list.name}」里的 ${st.total} 项已经全部齐全。\n\n删除后会清掉：\n· ${st.total} 项物品\n· ${su.photos} 张实物照片\n· ${su.invs} 张发票\n共约 ${fmtSize(su.bytes)}\n\n删了就找不回来了，确定吗？`
    : `「${list.name}」还有 ${st.total - st.done} 项没齐！\n\n删除会一起清掉这 ${su.photos} 张照片和 ${su.invs} 张发票，共约 ${fmtSize(su.bytes)}。\n\n确定要删吗？`;
  if (!confirm(msg)) return;
  if (!confirm('最后确认一次：真的删除「' + list.name + '」？')) return;

  const paths = [];
  for (const it of list.items) {
    for (const p of it.photos) {
      await Files.del(p.id); dropURL(p.id);
      if (p.path) paths.push(p.path);
    }
  }
  for (const v of list.invoices) {
    if (v.fileId) { await Files.del(v.fileId); dropURL(v.fileId); }
    if (v.path) paths.push(v.path);
  }
  if (paths.length && cloudActive()) {
    try { await Cloud.sb.storage.from('ledger').remove(paths); } catch (e) { /* 忽略 */ }
  }

  if (cloudActive()) {
    try { await Cloud.sb.from('lists').delete().eq('id', list.id); }
    catch (e) { console.warn('云端删除失败', e); }
  }
  S.lists = S.lists.filter(l => l.id !== list.id);
  S.activeId = S.lists[0] ? S.lists[0].id : null;
  VIEW = 'home';
  SEL.clear();
  save();
  closeSheet();
  render();
  toast(`已删除，腾出 ${fmtSize(su.bytes)}`);
}

/* ================= 导出 ================= */
function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function extOf(name, type) {
  const m = String(name || '').match(/\.([a-z0-9]{1,6})$/i);
  if (m) return '.' + m[1].toLowerCase();
  if (type === 'image/png') return '.png';
  if (type === 'image/webp') return '.webp';
  if (type === 'application/pdf') return '.pdf';
  return '.jpg';
}

async function buildEntries(list) {
  const files = [];
  const addFile = (path, blob) => {
    let p = path, n = 2;
    while (files.some(f => f.path === p)) {
      const dot = path.lastIndexOf('.');
      p = dot > 0 ? path.slice(0, dot) + '_' + n + path.slice(dot) : path + '_' + n;
      n++;
    }
    files.push({ path: p, blob });
  };

  const root = `耗材采购_${safeName(list.name)}_${String(list.date).replace(/-/g, '')}`;

  for (const it of list.items) {
    const base = safeName(it.name + (it.spec ? '-' + it.spec : ''));
    const seen = new Set();
    for (let i = 0; i < it.photos.length; i++) {
      const p = it.photos[i];
      let blob = await Files.get(p.id);
      if (!blob && p.path && cloudActive()) {
        try {
          const { data } = await Cloud.sb.storage.from('ledger').download(p.path);
          if (data) blob = data;
        } catch (e) { /* 忽略 */ }
      }
      if (!blob) continue;
      let name = base + (i === 0 ? '' : '_' + (i + 1)) + extOf(p.name, p.type);
      let k = 2;
      while (seen.has(name)) { name = base + '_' + k + extOf(p.name, p.type); k++; }
      seen.add(name);
      addFile(`${root}/实物照片/${name}`, blob);
    }
  }

  for (const v of list.invoices) {
    let blob = await Files.get(v.fileId || v.id);
    if (!blob && v.fileId && v.id !== v.fileId) blob = await Files.get(v.id);
    if (!blob && v.path && cloudActive()) {
      try {
        const { data } = await Cloud.sb.storage.from('ledger').download(v.path);
        if (data) { blob = data; await Files.put(v.id, data); }
      } catch (e) { /* 忽略 */ }
    }
    if (!blob) continue;
    const linked = (v.itemIds || []).map(id => findItem(list, id)).filter(Boolean);
    const ext = extOf(v.fileName, blob.type);
    let name;
    if (linked.length === 1) {
      name = safeName(linked[0].name + (linked[0].spec ? '-' + linked[0].spec : '')) + '_' + safeName(v.number || '发票') + ext;
    } else {
      name = '发票_' + safeName(v.number || v.date || v.id) + '_含' + linked.length + '项' + ext;
    }
    addFile(`${root}/发票/${name}`, blob);
  }

  const head = ['分类', '物品名称', '规格型号', '单价', '需求数量', '单位', '总价', '已到货', '缺口', '是否齐全', '实物照片数', '发票号码', '开票日期', '发票金额', '供应商', '购买链接', '备注'];
  const lines = [head.join(',')];
  for (const it of list.items) {
    const v = invoiceOf(list, it.invoiceId);
    lines.push([
      it.category, it.name, it.spec,
      it.price === '' || it.price == null ? '' : it.price,
      it.qty, it.unit,
      it.total === '' || it.total == null ? '' : it.total,
      it.got,
      Math.max(0, it.qty - it.got),
      isComplete(it) ? '是' : '否',
      it.photos.length,
      v ? v.number : '', v ? v.date : '', v ? v.amount : '', v ? v.supplier : '',
      it.link || '',
      it.note || ''
    ].map(csvCell).join(','));
  }
  const csv = '\uFEFF' + lines.join('\r\n');
  files.push({ path: `${root}/清单.csv`, text: csv });

  const st = stats(list);
  const su = storageOf(list);
  const un = list.items.filter(it => !isComplete(it));
  if (un.length) {
    const rows = un.map(it => {
      const lack = [];
      if (it.got < it.qty) lack.push(`缺 ${it.qty - it.got} ${it.unit || '件'}`);
      if (!it.photos.length) lack.push('无实物照');
      if (!it.invoiceId) lack.push('无发票');
      return `· ${it.name}${it.spec ? '（' + it.spec + '）' : ''}：${lack.join('、')}`;
    });
    files.push({
      path: `${root}/未齐清单.txt`,
      text: '以下物品还没齐全：\r\n\r\n' + rows.join('\r\n') + `\r\n\r\n共 ${un.length} 项未齐。\r\n`
    });
  }

  files.push({
    path: `${root}/导出说明.txt`,
    text: [
      '耗材采购台账 · 导出说明',
      '========================',
      `清单名称：${list.name}`,
      `清单日期：${list.date}`,
      `导出时间：${new Date().toLocaleString('zh-CN')}`,
      list.note ? `清单说明：${list.note}` : '',
      '',
      `物品总数：${st.total}`,
      `已齐全：${st.done}`,
      `缺口总数：${st.short} 件`,
      `实物照片：${su.photos} 张`,
      `发票：${su.invs} 张`,
      `占用空间：${fmtSize(su.bytes)}`,
      '',
      '文件说明',
      '--------',
      '清单.csv        可用 Excel 或 WPS 直接打开',
      '实物照片/       按「物品名-型号」命名，同一项多张加 _2 _3',
      '发票/           挂单项的按「物品名_发票号」命名；一票多物的按「发票_号_含N项」命名',
      '未齐清单.txt    仅当有未齐项时生成',
      '',
      '齐全标准：数量到齐 + 有实物照 + 有发票，三样缺一不算齐。'
    ].filter(l => l !== '').join('\r\n')
  });

  return files;
}

/* ---- 极简 ZIP（store 无压缩，零依赖） ---- */
const CRC_T = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(u8) {
  let crc = -1;
  for (let i = 0; i < u8.length; i++) crc = (crc >>> 8) ^ CRC_T[(crc ^ u8[i]) & 0xFF];
  return (crc ^ -1) >>> 0;
}

async function buildZip(files) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xFFFF;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xFFFF;

  const parts = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    let data;
    if (f.text != null) data = enc.encode(f.text);
    else data = new Uint8Array(await f.blob.arrayBuffer());
    const nameBytes = enc.encode(f.path);
    const crc = crc32(data);

    const lh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);
    parts.push(lh, data);

    const ch = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    central.push(ch);

    offset += lh.length + data.length;
  }

  const cdSize = central.reduce((a, b) => a + b.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob(parts.concat(central, [eocd]), { type: 'application/zip' });
}

function downloadBlob(blob, name) {
  const a = document.createElement('a');
  const u = URL.createObjectURL(blob);
  a.href = u;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(u); a.remove(); }, 1500);
}

async function doExport() {
  const list = cur();
  if (!list.items.length) { toast('这份清单还没有物品'); return; }
  const st = stats(list);
  if (st.done < st.total) {
    if (!confirm(`「${list.name}」还有 ${st.total - st.done} 项没齐。\n\n仍然导出吗？未齐的会列在 未齐清单.txt 里。`)) return;
  }
  toast('正在打包，照片多的话会慢一点…');
  try {
    const files = await buildEntries(list);
    const blob = await buildZip(files);
    downloadBlob(blob, `耗材采购_${safeName(list.name)}_${String(list.date).replace(/-/g, '')}.zip`);
    toast(`导出完成，共 ${files.length} 个文件`);
  } catch (err) {
    console.error(err);
    alert('导出失败：' + (err && err.message ? err.message : err));
  }
}

/* ================= 绑定与启动 ================= */
/* ================= 账号 ================= */
let AUTH_MODE = 'login';

function updateAccountBtn() {
  const b = $('#btnAccount');
  const fb = $('#btnFriendsTop');
  if (fb) fb.hidden = !Cloud.user;
  if (!b) return;
  if (Cloud.user) {
    const meta = Cloud.user.user_metadata || {};
    const name = meta.display_name || (Cloud.user.email || '').split('@')[0] || '我';
    b.textContent = name;
    b.className = 'btn btn-primary btn-sm';
  } else {
    b.textContent = '登录';
    b.className = 'btn btn-ghost btn-sm';
  }
}

function openAccount() {
  if (Cloud.user) openAccountPanel();
  else openAuthPanel('login');
}

function drawAuthFields(mode) {
  const box = $('#authFields');
  if (!box) return;
  const hint = $('#authHint');
  if (mode === 'login') {
    box.innerHTML = `
      <div class="field"><label>邮箱或账号</label><input class="input" id="auEmail" autocomplete="username" placeholder="凤梨 或 you@example.com"></div>
      <div class="field"><label>密码</label><input class="input" id="auPass" type="password" autocomplete="current-password"></div>
    `;
    if (hint) hint.textContent = '输账号名也能登（如果有设的话）。还没有账号？切到「用邀请码注册」。';
  } else {
    box.innerHTML = `
      <div class="field"><label>昵称</label><input class="input" id="auName" placeholder="社团里怎么称呼您"></div>
      <div class="row2">
        <div class="field"><label>邮箱</label><input class="input" id="auEmail" type="email" autocomplete="username"></div>
        <div class="field"><label>密码（至少 6 位）</label><input class="input" id="auPass" type="password" autocomplete="new-password"></div>
      </div>
      <div class="field"><label>邀请码</label><input class="input" id="auCode" placeholder="找社长要"></div>
    `;
    if (hint) hint.textContent = '邀请码只能被用掉一次。';
  }
}

function openAuthPanel(mode) {
  AUTH_MODE = mode || 'login';
  const body = `
    <div style="display:flex;gap:8px">
      <button class="chip ${AUTH_MODE === 'login' ? 'on' : ''}" data-auth="login">登录</button>
      <button class="chip ${AUTH_MODE === 'signup' ? 'on' : ''}" data-auth="signup">用邀请码注册</button>
    </div>
    <div id="authFields" style="display:flex;flex-direction:column;gap:12px"></div>
    <div class="warnline" id="authHint" style="color:var(--ink-3);background:#f4f6f2"></div>
  `;
  openSheet('账号', body, [
    ['取消', 'ghost', closeSheet],
    ['确定', 'primary', () => submitAuth()]
  ]);
  drawAuthFields(AUTH_MODE);
  $$('[data-auth]').forEach(b => { b.onclick = () => openAuthPanel(b.dataset.auth); });
}

async function submitAuth() {
  if (!Cloud.booted) { toast('Supabase 没加载起来，检查 vendor/supabase.js'); return; }
  const emailEl = $('#auEmail'), passEl = $('#auPass');
  const email = emailEl ? emailEl.value.trim() : '';
  const pass = passEl ? passEl.value : '';
  if (!email || !pass) { toast('邮箱和密码都要填'); return; }

  const btn = $('#sheet [data-btn="1"]');
  if (btn) { btn.disabled = true; btn.textContent = '处理中…'; }

  try {
    if (AUTH_MODE === 'login') {
      let realEmail = email;
      if (email.indexOf('@') < 0) {
        try {
          const { data } = await Cloud.sb.rpc('email_of_login', { p_login: email });
          const found = Array.isArray(data) ? data[0] : data;
          if (!found) { toast('没有「' + email + '」这个账号'); return; }
          realEmail = found;
        } catch (e) {
          toast('查账号失败：' + (e.message || e));
          return;
        }
      }
      await Cloud.signIn(realEmail, pass);
      closeSheet();
      updateAccountBtn();
      await afterLogin();
    } else {
      const nameEl = $('#auName'), codeEl = $('#auCode');
      const name = (nameEl ? nameEl.value.trim() : '') || email.split('@')[0];
      const code = (codeEl ? codeEl.value.trim() : '');
      if (!code) { toast('要填邀请码'); return; }
      const ok = await Cloud.checkInvite(code);
      if (!ok) { toast('邀请码无效，或者已经被用掉了'); return; }
      const data = await Cloud.signUp(email, pass, name);
      if (data && data.session) {
        Cloud.user = data.user;
        await Cloud.claimInvite(code);
        closeSheet();
        updateAccountBtn();
        await afterLogin();
      } else {
        closeSheet();
        toast('注册好了，但还需要邮箱验证——请去收信');
      }
    }
  } catch (e) {
    toast(e.message || '出错了');
  } finally {
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = '确定'; }
  }
}

async function afterLogin() {
  const backup = JSON.parse(JSON.stringify(S.lists));
  try {
    const r = await pullAll();
    render();
    if (r === 'cloud-empty') {
      if (confirm('云端还是空的。要把本机这份清单传上去吗？')) {
        await pushAll();
        render();
        toast('已上传到云端');
      }
    } else {
      toast('已登录，云端数据加载好了');
    }
  } catch (e) {
    toast('云端读取失败：' + (e.message || e));
    S.lists = backup;
    render();
  }
}

async function openAccountPanel() {
  const meta = Cloud.user.user_metadata || {};
  let name = meta.display_name || (Cloud.user.email || '').split('@')[0];
  let nextAt = null;
  try {
    const { data } = await Cloud.sb.rpc('my_nickname_info');
    const row = Array.isArray(data) ? data[0] : data;
    if (row) {
      if (row.display_name) name = row.display_name;
      if (row.next_change_at) nextAt = new Date(row.next_change_at);
    }
  } catch (e) { /* 表里还没加列也没关系 */ }

  let isAdmin = false;
  try {
    const { data: ad } = await Cloud.sb.rpc('is_admin');
    isAdmin = !!ad;
  } catch (e) { /* 没这个函数就是还没跑 SQL */ }

  const canRename = !nextAt || nextAt.getTime() <= Date.now();
  const body = `
    <div class="confirm-box">
      <div class="kv"><span>昵称</span><b>${esc(name)}</b></div>
      <div class="kv"><span>邮箱</span><b>${esc(Cloud.user.email || '')}</b></div>
      <div class="kv"><span>清单</span><b>${S.lists.length} 份</b></div>
      <div class="kv"><span>下次可改名</span><b>${nextAt ? nextAt.toLocaleDateString('zh-CN') : '随时'}</b></div>
    </div>
    <div class="warnline" style="color:var(--ok);background:#eef7f1">数据实时存在云端，换个设备登录同一账号就能看到同一份。</div>
    <div style="display:flex;gap:9px;flex-wrap:wrap">
      <button class="btn btn-primary btn-sm" id="btnRename" ${canRename ? '' : 'disabled'}>修改昵称</button>
      ${isAdmin ? `<button class="btn btn-primary btn-sm" id="btnAdmin">管理面板</button>` : ''}
      <button class="btn btn-ghost btn-sm" id="btnSyncNow">立刻同步一次</button>
      <button class="btn btn-ghost btn-sm" id="btnPushLocal">本机数据推到云端</button>
      <button class="btn btn-danger btn-sm" id="btnSignOut">退出登录</button>
    </div>
  `;
  openSheet('我的账号', body, [['关闭', 'ghost', closeSheet]]);

  const rn = $('#btnRename');
  if (rn) rn.onclick = () => openRename(name, nextAt);
  const ab = $('#btnAdmin');
  if (ab) ab.onclick = () => openAdminPanel();

  $('#btnSyncNow').onclick = async () => {
    toast('同步中…');
    try { await pushAll(); await pullAll(); render(); toast('同步完成'); }
    catch (e) { toast('同步失败：' + (e.message || e)); }
  };
  $('#btnPushLocal').onclick = async () => {
    if (!confirm('把本机数据覆盖到云端？云端现有的会被替换。')) return;
    try { await pushAll(); toast('已推到云端'); }
    catch (e) { toast('推送失败：' + (e.message || e)); }
  };
  $('#btnSignOut').onclick = async () => {
    if (!confirm('退出登录？本机缓存会保留。')) return;
    await Cloud.signOut();
    updateAccountBtn();
    closeSheet();
    toast('已退出');
  };
}

function openRename(current, nextAt) {
  if (nextAt && nextAt.getTime() > Date.now()) {
    toast('改名要到 ' + nextAt.toLocaleDateString('zh-CN') + ' 之后');
    return;
  }
  const body = `
    <div class="field">
      <label>新昵称</label>
      <input class="input" id="rnName" value="${esc(current)}" maxlength="24" placeholder="最多 24 个字">
    </div>
    <div class="warnline" style="color:var(--ink-3);background:#f4f6f2">改完 30 天内不能再改。昵称只影响显示，登录还是用邮箱。</div>
  `;
  openSheet('修改昵称', body, [
    ['取消', 'ghost', closeSheet],
    ['确定', 'primary', async () => {
      const v = $('#rnName').value.trim();
      if (!v) { toast('昵称不能为空'); return; }
      try {
        const { data, error } = await Cloud.sb.rpc('change_nickname', { p_name: v });
        if (error) throw error;
        const res = String(data || '');
        if (res === 'OK') {
          try {
            const { data: up } = await Cloud.sb.auth.updateUser({ data: { display_name: v } });
            if (up && up.user) Cloud.user = up.user;
          } catch (e) { /* 元数据同步失败不影响主体 */ }
          updateAccountBtn();
          closeSheet();
          toast('昵称已改成「' + v + '」');
          await loadSocial();
          render();
        } else if (res.indexOf('TOO_SOON:') === 0) {
          toast('一个月只能改一次，下次是 ' + res.slice(9));
        } else if (res === 'TOO_LONG') {
          toast('昵称最多 24 个字');
        } else if (res === 'EMPTY') {
          toast('昵称不能为空');
        } else {
          toast('没改成：' + res);
        }
      } catch (e) {
        toast('改名失败：' + (e.message || e));
      }
    }]
  ]);
  setTimeout(() => { const el = $('#rnName'); if (el) { el.focus(); el.select(); } }, 60);
}

/* ================= 管理面板 ================= */
async function openAdminPanel() {
  openSheet('管理员面板', `<div id="adminBody"><div class="chatempty">读统计中…</div></div>`,
    [['关闭', 'ghost', closeSheet]], { wide: true });
  try {
    const { data, error } = await Cloud.sb.rpc('admin_stats');
    if (error) throw error;
    const s = typeof data === 'string' ? JSON.parse(data) : data;
    renderAdminStats(s);
  } catch (e) {
    const box = $('#adminBody');
    if (box) {
      box.innerHTML = `<div class="warnline">读不到统计：${esc(e.message || e)}<br><br>如果提示 not_admin 或者函数不存在，说明 supabase/admin.sql 还没跑，先把那段跑了。</div>`;
    }
  }
}

function renderAdminStats(s) {
  const KB = 1024, MB = KB * 1024, GB = MB * 1024;
  const fmt = n => {
    n = Number(n) || 0;
    return n >= GB ? (n / GB).toFixed(2) + ' GB'
      : n >= MB ? (n / MB).toFixed(1) + ' MB'
      : n >= KB ? Math.round(n / KB) + ' KB' : '0 KB';
  };
  const storageQuota = GB;
  const dbQuota = 500 * MB;
  const sp = Math.min(100, Math.round((s.storage_bytes || 0) / storageQuota * 100));
  const dp = Math.min(100, Math.round((s.db_bytes || 0) / dbQuota * 100));
  const barColor = p => p >= 90 ? 'var(--miss)' : p >= 70 ? 'var(--short)' : 'var(--ok)';

  const box = $('#adminBody');
  if (!box) return;
  box.innerHTML = `
    <div class="statgrid">
      <div class="statbox"><b>${s.users || 0}</b><span>注册用户 · 管理员 ${s.admins || 0}</span></div>
      <div class="statbox"><b>${s.lists || 0}</b><span>清单总数</span></div>
      <div class="statbox"><b>${s.items || 0}</b><span>物品条目</span></div>
      <div class="statbox"><b>${s.messages || 0}</b><span>聊天消息</span></div>
    </div>

    <div class="field">
      <div class="sec-title">文件存储 <span class="n">${s.storage_files || 0} 个文件</span></div>
      <div class="bar" style="height:7px"><i style="width:${sp}%;background:${barColor(sp)}"></i></div>
      <p class="adminline">已用 <b>${fmt(s.storage_bytes)}</b> / 免费 1 GB，还剩 <b>${fmt(Math.max(0, storageQuota - (s.storage_bytes || 0)))}</b></p>
    </div>

    <div class="field">
      <div class="sec-title">数据库</div>
      <div class="bar" style="height:7px"><i style="width:${dp}%;background:${barColor(dp)}"></i></div>
      <p class="adminline">已用 <b>${fmt(s.db_bytes)}</b> / 免费 500 MB</p>
    </div>

    <div class="confirm-box">
      <div class="kv"><span>发票</span><b>${s.invoices || 0} 张</b></div>
      <div class="kv"><span>实物照</span><b>${s.photos || 0} 张</b></div>
      <div class="kv"><span>好友关系</span><b>${s.friendships || 0} 条</b></div>
    </div>

    <div class="warnline" style="color:var(--ink-3);background:#f4f6f2">
      空间快满就删掉已经齐全的老清单，照片和发票会一并清掉。数据库 500 MB 一般用不完。
    </div>
  `;
}

/* ================= 好友界面 ================= */
async function loadChatSummary() {
  CHAT_SUMMARY = {};
  if (!cloudActive()) return;
  const me = Cloud.user.id;
  try {
    const { data } = await Cloud.sb
      .from('messages')
      .select('sender_id,receiver_id,body,created_at,read_at')
      .or(`sender_id.eq.${me},receiver_id.eq.${me}`)
      .order('created_at', { ascending: false })
      .limit(400);
    for (const m of (data || [])) {
      const other = m.sender_id === me ? m.receiver_id : m.sender_id;
      if (!CHAT_SUMMARY[other]) CHAT_SUMMARY[other] = { last: '', at: null, unread: 0 };
      const s = CHAT_SUMMARY[other];
      if (!s.last) { s.last = m.body; s.at = m.created_at; }
      if (m.receiver_id === me && !m.read_at) s.unread++;
    }
  } catch (e) { console.warn('聊天摘要加载失败', e); }
}

function openFriends() {
  if (!cloudActive()) { toast('先登录才能加好友'); return; }
  const body = `
    <div class="field">
      <label>加好友（填对方注册用的邮箱）</label>
      <div style="display:flex;gap:8px">
        <input class="input" id="frEmail" placeholder="friend@example.com">
        <button class="btn btn-primary btn-sm" id="frAdd" style="flex:none">添加</button>
      </div>
    </div>
    <div class="field">
      <div class="sec-title">我的好友 <span class="n" id="frCount">${FRIENDS.length} 位</span></div>
      <div class="frlist" id="frList"></div>
    </div>
  `;
  openSheet('好友', body, [['关闭', 'ghost', closeSheet]]);
  drawFriendList();
  const addBtn = $('#frAdd');
  if (addBtn) addBtn.onclick = doAddFriend;
  const em = $('#frEmail');
  if (em) em.addEventListener('keydown', e => { if (e.key === 'Enter') doAddFriend(); });
  loadChatSummary().then(() => drawFriendList());
}

function drawFriendList() {
  const box = $('#frList');
  if (!box) return;
  const cnt = $('#frCount');
  if (cnt) cnt.textContent = FRIENDS.length + ' 位';
  if (!FRIENDS.length) {
    box.innerHTML = `<div class="inv-empty">还没有好友，上面输入对方的注册邮箱加一个</div>`;
    return;
  }
  box.innerHTML = FRIENDS.map(f => {
    const s = CHAT_SUMMARY[f.id] || {};
    const preview = s.last ? esc(String(s.last).slice(0, 60)) : '<i style="color:var(--ink-3)">还没聊过</i>';
    let when = '';
    if (s.at) {
      const d = new Date(s.at);
      const now = new Date();
      when = d.toDateString() === now.toDateString()
        ? String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
        : (d.getMonth() + 1) + '/' + d.getDate();
    }
    return `<div class="frrow">
      <span class="fr-avatar">${esc((f.name || '?').slice(0, 1))}</span>
      <span class="fr-main">
        <b>${esc(f.name)}${s.unread ? `<span class="badge">${s.unread > 99 ? '99+' : s.unread}</span>` : ''}</b>
        <small>${preview}</small>
      </span>
      <span class="fr-time">${when}</span>
      <button class="btn btn-ghost btn-sm" data-chat="${f.id}">聊天</button>
      <button class="btn btn-text btn-sm" data-delfriend="${f.id}">移除</button>
    </div>`;
  }).join('');
  box.querySelectorAll('[data-chat]').forEach(b => {
    b.onclick = () => {
      const f = FRIENDS.find(x => x.id === b.dataset.chat);
      if (f) openChat(f);
    };
  });
  box.querySelectorAll('[data-delfriend]').forEach(b => {
    b.onclick = async () => {
      const fid = b.dataset.delfriend;
      const f = FRIENDS.find(x => x.id === fid);
      if (!confirm('把「' + (f ? f.name : '这位') + '」从好友里移除？')) return;
      try {
        await Cloud.sb.rpc('remove_friend', { p_friend: fid });
        await loadSocial();
        drawFriendList();
        toast('已移除');
      } catch (e) { toast('移除失败：' + (e.message || e)); }
    };
  });
}

async function doAddFriend() {
  const el = $('#frEmail');
  const email = (el ? el.value : '').trim();
  if (!email) { toast('先填邮箱'); return; }
  const btn = $('#frAdd');
  if (btn) { btn.disabled = true; btn.textContent = '找…'; }
  try {
    const { data, error } = await Cloud.sb.rpc('add_friend', { p_email: email });
    if (error) throw error;
    const res = String(data || '');
    if (res === 'NOT_FOUND') { toast('没找到这个邮箱，让对方先用这个邮箱注册'); return; }
    if (res === 'SELF') { toast('不能加自己当好友'); return; }
    if (res.startsWith('OK:')) {
      await loadSocial();
      drawFriendList();
      if (el) el.value = '';
      toast('已添加：' + res.slice(3));
    } else {
      toast('没加上：' + res);
    }
  } catch (e) {
    toast('添加失败：' + (e.message || e));
  } finally {
    if (btn && document.body.contains(btn)) { btn.disabled = false; btn.textContent = '添加'; }
  }
}

/* ================= 聊天 ================= */
function openChat(friend) {
  chatPeer = friend;
  const body = `
    <div class="chatbox">
      <div class="chatlist" id="chatList"><div class="chatempty">读消息中…</div></div>
      <div class="chatinput">
        <input class="input" id="chatInput" placeholder="说点什么…" autocomplete="off" maxlength="2000">
        <button class="btn btn-primary btn-sm" id="chatSend" style="flex:none">发送</button>
      </div>
    </div>
  `;
  openSheet(friend.name, body, [['关闭', 'ghost', closeSheet]]);
  loadMessages(friend, false);
  markRead(friend);
  if (chatTimer) clearInterval(chatTimer);
  chatTimer = setInterval(() => {
    if (!document.querySelector('#chatList')) { clearInterval(chatTimer); chatTimer = null; return; }
    loadMessages(friend, true);
  }, 3000);
  const sendBtn = $('#chatSend');
  if (sendBtn) sendBtn.onclick = sendMessage;
  const inp = $('#chatInput');
  if (inp) inp.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
}

async function markRead(friend) {
  if (!cloudActive() || !friend) return;
  const me = Cloud.user.id;
  try {
    await Cloud.sb.from('messages')
      .update({ read_at: new Date().toISOString() })
      .eq('receiver_id', me)
      .eq('sender_id', friend.id)
      .is('read_at', null);
  } catch (e) { /* 读不到就算了 */ }
}

async function loadMessages(friend, silent) {  if (!cloudActive() || !friend) return;
  const me = Cloud.user.id;
  const { data, error } = await Cloud.sb
    .from('messages')
    .select('id,sender_id,body,created_at')
    .or(`and(sender_id.eq.${me},receiver_id.eq.${friend.id}),and(sender_id.eq.${friend.id},receiver_id.eq.${me})`)
    .order('created_at', { ascending: true })
    .limit(200);
  if (error) {
    if (!silent) toast('读消息失败：' + error.message);
    return;
  }
  renderMessages(data || []);
}

function renderMessages(msgs) {
  const box = $('#chatList');
  if (!box) return;
  if (!msgs.length) {
    box.innerHTML = `<div class="chatempty">还没有消息，说点什么吧</div>`;
    return;
  }
  const me = Cloud.user.id;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.innerHTML = msgs.map(m => {
    const mine = m.sender_id === me;
    const d = new Date(m.created_at);
    const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    return `<div class="msg ${mine ? 'me' : 'them'}">${esc(m.body)}<span class="t">${hh}</span></div>`;
  }).join('');
  if (nearBottom || !box.dataset.drawn) box.scrollTop = box.scrollHeight;
  box.dataset.drawn = '1';
}

async function sendMessage() {
  const inp = $('#chatInput');
  if (!inp || !chatPeer || !cloudActive()) return;
  const text = inp.value.trim();
  if (!text) return;
  inp.value = '';
  try {
    const { error } = await Cloud.sb.from('messages').insert({
      sender_id: Cloud.user.id,
      receiver_id: chatPeer.id,
      body: text
    });
    if (error) throw error;
    await loadMessages(chatPeer, true);
  } catch (e) {
    toast('发送失败：' + (e.message || e));
    inp.value = text;
  }
}

async function syncFromCloud() {
  try {
    const r = await pullAll();
    if (r === 'cloud-empty') {
      await pushAll().catch(e => console.warn('初次上云失败', e));
    }
    render();
  } catch (e) {
    console.warn('云端加载失败', e);
  }
}

const DEMO_ROWS = [
  ['M3 不锈钢螺丝', '10mm', 200, '颗'],
  ['M3 不锈钢螺丝', '15mm', 100, '颗'],
  ['A4 复印纸', '70g 500张/包', 5, '包'],
  ['杜邦线', '20cm 母对母', 40, '根'],
  ['PLA 打印耗材', '1.75mm 白色', 2, '卷'],
  ['一次性口罩', '独立包装', 100, '只'],
  ['气泡膜', '50cm 宽', 3, '卷'],
  ['贴片电阻', '10K 0805', 50, '个'],
  ['硒鼓', 'HP 88A', 1, '个'],
  ['示波器探头', '100MHz', 2, '根']
];

function loadDemo() {
  const list = cur();
  for (const [name, spec, qty, unit] of DEMO_ROWS) {
    list.items.push({
      id: uuid(),
      name, spec, unit, qty,
      got: 0,
      category: classify(name, spec),
      photos: [],
      invoiceId: null,
      note: '',
      price: '',
      total: '',
      link: ''
    });
  }
  list.updatedAt = Date.now();
  save();
  render();
  toast('示例已载入，随便点着玩');
}

$('#btnUploadInv').addEventListener('click', openInvoiceFromSelection);
$('#btnExport').addEventListener('click', doExport);
$('#btnListMenu').addEventListener('click', openListMenu);
$('#btnAccount').addEventListener('click', openAccount);
$('#btnFriendsTop').addEventListener('click', openFriends);

load();
render();
updateAccountBtn();

if (Cloud.boot()) {
  Cloud.restore().then(user => {
    updateAccountBtn();
    if (user) syncFromCloud();
  }).catch(() => { });
} else {
  console.warn('Supabase 未加载：vendor/supabase.js 可能缺失');
}


