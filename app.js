/* ============================================================================
 * 衝刺測驗通｜通用離線測驗 PWA 核心引擎
 * IndexedDB 獨立錯題小資料庫 + SRS 間隔重複 + 同考點舉一反三 + 通用多題庫殼
 * ============================================================================ */

const DB_NAME = "QuizSprintPWA_DB";
const DB_VERSION = 1;
const ERROR_TAG_OPTIONS = ["數字記錯", "法條字眼看反", "漏看「非／錯誤」", "觀念不懂", "計算粗心"];
const SRS_STEPS_DAYS = [1, 3, 7, 14];

let db = null;
let deferredInstallPrompt = null;

// 記憶體快取（僅針對目前啟用題庫，寫入一律同步落盤至 IndexedDB）
let state = {
  decks: [],
  activeDeck: null,
  questions: [],
  qMap: new Map(),
  flashcards: [],
  mistakes: new Map(),     // uid -> mistake record
  topicStats: new Map(),   // topic_tag -> stat record
  seen: new Map(),         // uid -> seen record
  sessions: [],
  settings: {
    key: "global",
    active_deck_id: "osh_class_a_2026",
    exam_date: "",
    daily_goal_q: 60,
    graduate_streak: 2,
    require_24h_gap: false,
    shuffle_options: true,
    exclude_extended: true,
    booster_size: 15,
    today_date: "",
    today_count: 0
  }
};

// 練題篩選狀態
let pracFilters = {
  only2026: false,
  onlyMust: false,
  onlyOfficial: false,
  excludeExt: true,
  onlyUnseen: false
};

// 錯題清單篩選
let mistakeListFilter = "active";

// 字卡狀態
let fcState = {
  ordered: [],
  idx: 0,
  mode: "flip"
};

// 作答引擎狀態（支援 refresh / mistake / booster / mask / exam 五種模式）
let runner = {
  active: false,
  mode: "refresh",
  title: "",
  items: [],         // [{ qObj, dispOpts: [{label, origKey, text}], userOrigKey, revealedMask }]
  idx: 0,
  flags: new Set(),
  secondsLeft: 0,
  totalSeconds: 0,
  timerHandle: null,
  retryFn: null,
  lastResult: null
};

// 動態計算狀態
let calcState = { current: null, answered: null, total: 0, correct: 0 };

/* ==================== 工具函式 ==================== */
function todayISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, s => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[s]));
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => t.classList.add("hidden"), 2600);
}

function openModal(html) {
  document.getElementById("modalContent").innerHTML = html;
  document.getElementById("modalBackdrop").classList.remove("hidden");
}

function closeModal() {
  document.getElementById("modalBackdrop").classList.add("hidden");
}

/* ==================== IndexedDB 封裝 ==================== */
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains("decks")) {
        d.createObjectStore("decks", { keyPath: "id" });
      }
      if (!d.objectStoreNames.contains("questions")) {
        const qs = d.createObjectStore("questions", { keyPath: "uid" });
        qs.createIndex("deck_id", "deck_id", { unique: false });
        qs.createIndex("topic_tag", "topic_tag", { unique: false });
      }
      if (!d.objectStoreNames.contains("flashcards")) {
        const fc = d.createObjectStore("flashcards", { keyPath: "uid" });
        fc.createIndex("deck_id", "deck_id", { unique: false });
      }
      if (!d.objectStoreNames.contains("mistake_bank")) {
        const mb = d.createObjectStore("mistake_bank", { keyPath: "uid" });
        mb.createIndex("deck_id", "deck_id", { unique: false });
      }
      if (!d.objectStoreNames.contains("topic_stats")) {
        const ts = d.createObjectStore("topic_stats", { keyPath: "key" });
        ts.createIndex("deck_id", "deck_id", { unique: false });
      }
      if (!d.objectStoreNames.contains("seen_questions")) {
        const sq = d.createObjectStore("seen_questions", { keyPath: "uid" });
        sq.createIndex("deck_id", "deck_id", { unique: false });
      }
      if (!d.objectStoreNames.contains("study_sessions")) {
        const ss = d.createObjectStore("study_sessions", { keyPath: "session_id" });
        ss.createIndex("deck_id", "deck_id", { unique: false });
      }
      if (!d.objectStoreNames.contains("settings")) {
        d.createObjectStore("settings", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGet(store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function idbGetByIndex(store, idxName, val) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).index(idxName).getAll(val);
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(store, val) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(val);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbPutMany(store, list) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    for (const item of list) os.put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDeleteByDeck(store, deckId) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    const os = tx.objectStore(store);
    const req = os.index("deck_id").openKeyCursor(deckId);
    req.onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) {
        os.delete(cursor.primaryKey);
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function idbDelete(store, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/* ==================== 初始化與預設題庫灌入 ==================== */
async function seedDefaultDeckIfNeeded() {
  const bundle = window.DEFAULT_DECK_BUNDLE;
  if (!bundle) return;
  const existingDeck = await idbGet("decks", bundle.deck.id);
  if (!existingDeck || existingDeck.version !== bundle.deck.version) {
    await idbPut("decks", { ...bundle.deck, created_at: existingDeck?.created_at || Date.now() });
    const qRecords = bundle.questions.map(q => ({
      ...q,
      deck_id: bundle.deck.id,
      uid: `${bundle.deck.id}:${q.id}`
    }));
    await idbPutMany("questions", qRecords);

    // 保留字卡學習紀錄
    const existingFCs = await idbGetByIndex("flashcards", "deck_id", bundle.deck.id);
    const fcKeep = new Map(existingFCs.map(x => [x.uid, x]));
    const fcRecords = bundle.flashcards.map(fc => {
      const uid = `${bundle.deck.id}:${fc.id}`;
      const old = fcKeep.get(uid);
      return {
        ...fc,
        deck_id: bundle.deck.id,
        uid,
        known_count: old ? old.known_count : 0,
        review_flag: old ? old.review_flag : false
      };
    });
    await idbPutMany("flashcards", fcRecords);
  }
}

async function loadAllForActiveDeck() {
  const savedSet = await idbGet("settings", "global");
  if (savedSet) {
    state.settings = { ...state.settings, ...savedSet };
  }
  const t = todayISO();
  if (state.settings.today_date !== t) {
    state.settings.today_date = t;
    state.settings.today_count = 0;
    await idbPut("settings", state.settings);
  }

  state.decks = await idbGetAll("decks");
  let active = state.decks.find(d => d.id === state.settings.active_deck_id);
  if (!active && state.decks.length > 0) {
    active = state.decks[0];
    state.settings.active_deck_id = active.id;
    await idbPut("settings", state.settings);
  }
  state.activeDeck = active;
  pracFilters.excludeExt = !!state.settings.exclude_extended;

  const did = active.id;
  const [qs, fcs, mbs, tss, sqs, sss] = await Promise.all([
    idbGetByIndex("questions", "deck_id", did),
    idbGetByIndex("flashcards", "deck_id", did),
    idbGetByIndex("mistake_bank", "deck_id", did),
    idbGetByIndex("topic_stats", "deck_id", did),
    idbGetByIndex("seen_questions", "deck_id", did),
    idbGetByIndex("study_sessions", "deck_id", did)
  ]);

  state.questions = qs;
  state.qMap = new Map(qs.map(q => [q.uid, q]));
  state.flashcards = fcs;
  state.mistakes = new Map(mbs.map(m => [m.uid, m]));
  state.topicStats = new Map(tss.map(s => [s.topic_tag, s]));
  state.seen = new Map(sqs.map(s => [s.uid, s]));
  state.sessions = sss.sort((a, b) => b.created_at - a.created_at);

  document.getElementById("headerDeckName").textContent = `${active.short_name || active.name}（${qs.length.toLocaleString()}題）`;
  updateGlobalBadges();
}

function updateGlobalBadges() {
  const activeMistakes = [...state.mistakes.values()].filter(m => m.status === "active" && state.qMap.has(m.uid));
  const badge = document.getElementById("navMistakeBadge");
  if (activeMistakes.length > 0) {
    badge.textContent = activeMistakes.length > 99 ? "99+" : String(activeMistakes.length);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }
}

/* ==================== 弱點分數與 SRS 演算法 ==================== */
function getTopicWeaknessList() {
  const topicSet = new Set(state.questions.map(q => q.topic_tag));
  const activeByTopic = new Map();
  const wrongCntByTopic = new Map();
  for (const m of state.mistakes.values()) {
    if (!state.qMap.has(m.uid)) continue;
    if (m.status === "active") {
      activeByTopic.set(m.topic_tag, (activeByTopic.get(m.topic_tag) || 0) + 1);
      wrongCntByTopic.set(m.topic_tag, (wrongCntByTopic.get(m.topic_tag) || 0) + (m.wrong_count || 1));
    }
  }

  const list = [];
  for (const topic of topicSet) {
    const st = state.topicStats.get(topic) || { total_attempts: 0, wrong_attempts: 0 };
    const activeCnt = activeByTopic.get(topic) || 0;
    const errWeight = wrongCntByTopic.get(topic) || 0;
    const errRate = st.total_attempts > 0 ? st.wrong_attempts / st.total_attempts : 0;
    const score = activeCnt * 3.5 + errWeight * 1.5 + errRate * 10;
    const qTotal = state.questions.filter(q => q.topic_tag === topic && (!state.settings.exclude_extended || q.difficulty !== "乙級延伸")).length;
    list.push({
      topic,
      activeCnt,
      totalAttempts: st.total_attempts,
      wrongAttempts: st.wrong_attempts,
      errRate,
      weaknessScore: score,
      qTotal
    });
  }
  return list.sort((a, b) => b.weaknessScore - a.weaknessScore);
}

function getDueMistakes() {
  const now = Date.now();
  return [...state.mistakes.values()]
    .filter(m => m.status === "active" && state.qMap.has(m.uid) && (m.next_review_at || 0) <= now)
    .sort((a, b) => (b.wrong_count - a.wrong_count) || ((a.next_review_at || 0) - (b.next_review_at || 0)));
}

async function recordAnswerResult(qObj, isCorrect, mode) {
  const now = Date.now();
  const uid = qObj.uid;
  const did = state.activeDeck.id;

  // 1. 今日練題計數
  const t = todayISO();
  if (state.settings.today_date !== t) {
    state.settings.today_date = t;
    state.settings.today_count = 0;
  }
  state.settings.today_count += 1;
  await idbPut("settings", state.settings);

  // 2. 已做紀錄 (seen_questions)
  const prevSeen = state.seen.get(uid) || { uid, deck_id: did, seen_count: 0, correct_count: 0, last_seen_at: 0 };
  prevSeen.seen_count += 1;
  if (isCorrect) prevSeen.correct_count += 1;
  prevSeen.last_seen_at = now;
  state.seen.set(uid, prevSeen);
  await idbPut("seen_questions", prevSeen);

  // 3. 考點弱點統計 (topic_stats)
  const tsKey = `${did}:${qObj.topic_tag}`;
  const prevTs = state.topicStats.get(qObj.topic_tag) || {
    key: tsKey, deck_id: did, topic_tag: qObj.topic_tag, total_attempts: 0, wrong_attempts: 0, last_attempt_at: 0
  };
  prevTs.total_attempts += 1;
  if (!isCorrect) prevTs.wrong_attempts += 1;
  prevTs.last_attempt_at = now;
  state.topicStats.set(qObj.topic_tag, prevTs);
  await idbPut("topic_stats", prevTs);

  // 4. 獨立錯題小資料庫 (mistake_bank) + SRS 排程
  const gradThreshold = Number(state.settings.graduate_streak) || 2;
  const existingM = state.mistakes.get(uid);
  let feedbackMsg = "";

  if (!isCorrect) {
    const rec = existingM || {
      uid, deck_id: did, question_id: qObj.id, topic_tag: qObj.topic_tag,
      status: "active", wrong_count: 0, streak_correct: 0, srs_interval_days: 0,
      next_review_at: now, error_tags: [], user_note: "", last_wrong_at: now, last_reviewed_at: now, last_correct_at: 0
    };
    rec.status = "active";
    rec.wrong_count = (rec.wrong_count || 0) + 1;
    rec.streak_correct = 0;
    rec.srs_interval_days = 0;
    rec.next_review_at = now; // 立刻排入待複習
    rec.last_wrong_at = now;
    rec.last_reviewed_at = now;
    state.mistakes.set(uid, rec);
    await idbPut("mistake_bank", rec);
    feedbackMsg = `已收入錯題小資料庫（累計錯 ${rec.wrong_count} 次，連對歸零）`;
  } else if (existingM && existingM.status === "active") {
    const gapOk = !state.settings.require_24h_gap || !existingM.last_correct_at || (now - existingM.last_correct_at >= 24 * 3600 * 1000);
    if (gapOk) {
      existingM.streak_correct = (existingM.streak_correct || 0) + 1;
      existingM.last_correct_at = now;
      existingM.last_reviewed_at = now;
      if (existingM.streak_correct >= gradThreshold) {
        existingM.status = "mastered";
        existingM.srs_interval_days = 14;
        existingM.next_review_at = now + 14 * 86400000;
        feedbackMsg = `已連續答對 ${existingM.streak_correct} 次達畢業門檻，移出待複習清單！`;
      } else {
        const stepIdx = Math.min(existingM.streak_correct - 1, SRS_STEPS_DAYS.length - 1);
        const days = SRS_STEPS_DAYS[stepIdx];
        existingM.srs_interval_days = days;
        existingM.next_review_at = now + days * 86400000;
        feedbackMsg = `錯題連對 ${existingM.streak_correct} / ${gradThreshold} 次（SRS 排程 ${days} 天後再複習）`;
      }
      state.mistakes.set(uid, existingM);
      await idbPut("mistake_bank", existingM);
    } else {
      existingM.last_reviewed_at = now;
      state.mistakes.set(uid, existingM);
      await idbPut("mistake_bank", existingM);
      feedbackMsg = `24小時防假畢業已開啟：目前連對維持 ${existingM.streak_correct} / ${gradThreshold} 次，隔天答對即推進！`;
    }
  }

  updateGlobalBadges();
  return feedbackMsg;
}

async function manualAddGuessToMistakes(uid) {
  const qObj = state.qMap.get(uid);
  if (!qObj) return;
  const now = Date.now();
  const existing = state.mistakes.get(uid);
  const rec = existing || {
    uid, deck_id: state.activeDeck.id, question_id: qObj.id, topic_tag: qObj.topic_tag,
    status: "active", wrong_count: 0, streak_correct: 0, srs_interval_days: 0,
    next_review_at: now, error_tags: ["觀念不懂"], user_note: "", last_wrong_at: now, last_reviewed_at: now, last_correct_at: 0
  };
  rec.status = "active";
  rec.wrong_count = Math.max(1, rec.wrong_count);
  rec.streak_correct = 0;
  rec.next_review_at = now;
  rec.last_reviewed_at = now;
  state.mistakes.set(uid, rec);
  await idbPut("mistake_bank", rec);
  updateGlobalBadges();
  showToast("已將此「猜對題」加入獨立錯題小資料庫！");
  if (runner.active) renderRunnerQuestion();
}

async function toggleErrorTag(uid, tag) {
  let rec = state.mistakes.get(uid);
  if (!rec) return;
  const tags = new Set(rec.error_tags || []);
  if (tags.has(tag)) tags.delete(tag); else tags.add(tag);
  rec.error_tags = [...tags];
  state.mistakes.set(uid, rec);
  await idbPut("mistake_bank", rec);
  if (runner.active) renderRunnerQuestion();
  else renderMistakesView();
}

async function saveMistakeNote(uid, noteText) {
  let rec = state.mistakes.get(uid);
  if (!rec) return;
  rec.user_note = noteText.trim();
  state.mistakes.set(uid, rec);
  await idbPut("mistake_bank", rec);
  showToast("個人筆記已儲存");
}

async function toggleMistakeGraduation(uid) {
  const rec = state.mistakes.get(uid);
  if (!rec) return;
  if (rec.status === "active") {
    rec.status = "mastered";
    rec.streak_correct = Number(state.settings.graduate_streak) || 2;
    showToast("已手動標記畢業");
  } else {
    rec.status = "active";
    rec.streak_correct = 0;
    rec.next_review_at = Date.now();
    showToast("已重新移回待複習清單");
  }
  state.mistakes.set(uid, rec);
  await idbPut("mistake_bank", rec);
  updateGlobalBadges();
  renderMistakesView();
}

/* ==================== 頁面切換 ==================== */
function switchTab(tab) {
  if (runner.timerHandle) {
    clearInterval(runner.timerHandle);
    runner.timerHandle = null;
  }
  runner.active = false;

  const views = ["home", "practice", "mistakes", "cards", "settings", "runner", "result", "calc"];
  views.forEach(v => {
    const el = document.getElementById("view-" + v);
    if (el) el.classList.toggle("hidden", v !== tab);
  });

  document.querySelectorAll(".bnav-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });

  window.scrollTo({ top: 0, behavior: "instant" });

  if (tab === "home") renderHomeView();
  if (tab === "practice") renderPracticeView();
  if (tab === "mistakes") renderMistakesView();
  if (tab === "cards") renderCardsView();
  if (tab === "settings") renderSettingsView();
}

/* ==================== Tab 1: 今日任務 ==================== */
function renderHomeView() {
  const set = state.settings;
  const deck = state.activeDeck;

  // 倒數天數
  if (set.exam_date) {
    const diff = Math.ceil((new Date(set.exam_date + "T00:00:00") - new Date(todayISO() + "T00:00:00")) / 86400000);
    document.getElementById("heroCountdown").textContent = diff > 0 ? `倒數 ${diff} 天` : (diff === 0 ? "就是今天！" : "已過考試日");
    document.getElementById("heroExamDateLbl").textContent = `目標測驗日：${set.exam_date}`;
  } else {
    document.getElementById("heroCountdown").textContent = "未設考試日";
    document.getElementById("heroExamDateLbl").textContent = "點右上角「調整計畫」設定考試日期";
  }

  // 今日進度
  document.getElementById("heroTodayDone").textContent = `${set.today_count} / ${set.daily_goal_q}`;

  // 涵蓋率 & 預估實戰分數
  const coreQs = state.questions.filter(q => !set.exclude_extended || q.difficulty !== "乙級延伸");
  const seenCore = coreQs.filter(q => state.seen.has(q.uid)).length;
  const covPct = coreQs.length > 0 ? Math.round((seenCore / coreQs.length) * 100) : 0;
  document.getElementById("heroCoverage").textContent = `${covPct}%`;

  let totalAtt = 0, totalWrong = 0;
  for (const s of state.topicStats.values()) {
    totalAtt += s.total_attempts;
    totalWrong += s.wrong_attempts;
  }
  if (state.sessions.length > 0) {
    const recent3 = state.sessions.slice(0, 3);
    const avg = recent3.reduce((acc, x) => acc + x.score, 0) / recent3.length;
    document.getElementById("heroEstScore").textContent = `${avg.toFixed(1)} 分`;
  } else if (totalAtt >= 10) {
    const acc = ((totalAtt - totalWrong) / totalAtt) * 100;
    document.getElementById("heroEstScore").textContent = `${acc.toFixed(1)} 分`;
  } else {
    document.getElementById("heroEstScore").textContent = "-- 分";
  }

  // 四步驟任務提示
  const due = getDueMistakes();
  const activeCount = [...state.mistakes.values()].filter(m => m.status === "active" && state.qMap.has(m.uid)).length;
  document.getElementById("mDueSub").textContent = due.length > 0
    ? `目前有 ${due.length} 題到期必複習（待複習共 ${activeCount} 題，連對 ${set.graduate_streak} 次畢業）`
    : (activeCount > 0 ? `今日到期已清完！尚有 ${activeCount} 題等待下次 SRS 複習` : "目前無待複習錯題，直接刷新新題吧！");

  const weakList = getTopicWeaknessList();
  const topWeak = weakList.filter(x => x.activeCnt > 0 || x.wrongAttempts > 0);
  document.getElementById("mCardSub").textContent = topWeak.length > 0
    ? `最弱考點：「${topWeak[0].topic}」（待清錯題 ${topWeak[0].activeCnt} 題），字卡已自動置頂`
    : `共有 ${state.flashcards.length} 張必背數字與陷阱口訣翻轉卡`;

  document.getElementById("missionCalcRow").classList.toggle("hidden", !deck.has_calc_module);

  // 首頁弱點 Top 5
  const wrap = document.getElementById("homeWeakTopics");
  if (topWeak.length === 0) {
    wrap.innerHTML = `<p style="font-size:0.86rem; color:var(--muted); margin:0;">尚未累積答錯紀錄。先練一輪 20 題，系統就會自動診斷出你的弱點考點！</p>`;
  } else {
    wrap.innerHTML = topWeak.slice(0, 5).map(w => {
      const rate = w.totalAttempts > 0 ? Math.round(((w.totalAttempts - w.wrongAttempts) / w.totalAttempts) * 100) : 0;
      const barCls = rate >= 75 ? "ok" : rate >= 55 ? "warn" : "err";
      return `<div class="stat-row">
        <div class="stat-head">
          <span>${escapeHtml(w.topic)} <span style="color:var(--red); font-size:0.78rem;">(錯題 ${w.activeCnt})</span></span>
          <button class="btn btn-soft btn-sm" onclick="startTopicBooster('${escapeHtml(w.topic)}')">舉一反三加強</button>
        </div>
        <div style="font-size:0.76rem; color:var(--muted); margin-top:2px;">近答正確率 ${rate}%（已作答 ${w.totalAttempts} 題次）</div>
        <div class="prog-track"><div class="prog-fill ${barCls}" style="width:${rate}%"></div></div>
      </div>`;
    }).join("");
  }
}

/* ==================== Tab 2: 練題與考場 ==================== */
function renderPracticeView() {
  const deck = state.activeDeck;
  const sel = document.getElementById("pracUnitSel");
  const prev = sel.value;
  const units = [...new Set(state.questions.map(q => q.unit))];
  sel.innerHTML = `<option value="ALL">全部單元</option>` + units.map(u => `<option value="${escapeHtml(u)}">${escapeHtml(u)}</option>`).join("");
  if (units.includes(prev)) sel.value = prev;
  sel.onchange = updatePracPoolStat;

  document.getElementById("fltOnlyNewLaw").classList.toggle("active", pracFilters.only2026);
  document.getElementById("fltOnlyMust").classList.toggle("active", pracFilters.onlyMust);
  document.getElementById("fltOnlyOfficial").classList.toggle("active", pracFilters.onlyOfficial);
  document.getElementById("fltExcludeExt").classList.toggle("active", pracFilters.excludeExt);
  document.getElementById("fltOnlyUnseen").classList.toggle("active", pracFilters.onlyUnseen);

  document.getElementById("mockSpecDesc").textContent =
    `依當前題庫規格：${deck.exam_q_count} 題單選、限時 ${deck.exam_minutes} 分鐘、${deck.pass_score} 分及格、${deck.safe_score} 分安全過關線；答錯自動收入獨立錯題小資料庫。`;
  document.getElementById("pracCalcCard").classList.toggle("hidden", !deck.has_calc_module);
  updatePracPoolStat();
}

function togglePracFilter(key) {
  pracFilters[key] = !pracFilters[key];
  renderPracticeView();
}

function getFilteredPracticePool() {
  const unitSel = document.getElementById("pracUnitSel");
  const unit = unitSel ? unitSel.value : "ALL";
  return state.questions.filter(q => {
    if (unit && unit !== "ALL" && q.unit !== unit) return false;
    if (pracFilters.only2026 && q.is_2026 !== "是") return false;
    if (pracFilters.onlyMust && q.difficulty !== "必考") return false;
    if (pracFilters.onlyOfficial && !(q.id.startsWith("G") || q.id.startsWith("B"))) return false;
    if (pracFilters.excludeExt && q.difficulty === "乙級延伸") return false;
    if (pracFilters.onlyUnseen && state.seen.has(q.uid)) return false;
    return true;
  });
}

function updatePracPoolStat() {
  const pool = getFilteredPracticePool();
  const unseen = pool.filter(q => !state.seen.has(q.uid)).length;
  document.getElementById("pracPoolStat").textContent = `符合條件題庫：${pool.length} 題（其中未做新題 ${unseen} 題）`;
}

function buildDisplayOptions(qObj) {
  const raw = [
    { origKey: "A", text: qObj.A },
    { origKey: "B", text: qObj.B },
    { origKey: "C", text: qObj.C },
    { origKey: "D", text: qObj.D }
  ];
  const arranged = state.settings.shuffle_options ? shuffle(raw) : raw;
  const labels = ["A", "B", "C", "D"];
  return arranged.map((o, idx) => ({ label: labels[idx], origKey: o.origKey, text: o.text }));
}

function smartWeightedPick(pool, count) {
  const weakMap = new Map(getTopicWeaknessList().map(x => [x.topic, x.weaknessScore]));
  const now = Date.now();
  const scored = pool.map(q => {
    const seenRec = state.seen.get(q.uid);
    const mRec = state.mistakes.get(q.uid);
    let priority = 0;
    if (!seenRec) priority += 100; // 未做新題優先
    else {
      const daysOld = Math.min(30, (now - seenRec.last_seen_at) / 86400000);
      priority += daysOld * 1.5;
    }
    if (mRec && mRec.status === "active") priority += (mRec.next_review_at <= now ? 95 : 55);
    priority += Math.min(40, (weakMap.get(q.topic_tag) || 0) * 2);
    priority += Math.random() * 45; // 確保每次刷新都有新鮮變化
    return { q, priority };
  });
  scored.sort((a, b) => b.priority - a.priority);
  return scored.slice(0, Math.min(count, scored.length)).map(x => x.q);
}

function startSmartRefresh(forcedCount) {
  const count = forcedCount || Number(document.getElementById("pracCountSel")?.value || 20);
  const pool = getFilteredPracticePool();
  if (pool.length === 0) {
    showToast("目前篩選條件無符合題目，請放寬條件！");
    return;
  }
  const chosen = smartWeightedPick(pool, count);
  launchRunner({
    mode: "refresh",
    title: `智慧刷新（${chosen.length} 題）`,
    questions: chosen,
    retryFn: () => startSmartRefresh(count)
  });
}

function startMockExam() {
  const deck = state.activeDeck;
  const mode = document.getElementById("mockModeSel").value;
  let pool = state.questions.slice();
  if (mode === "CORE") pool = pool.filter(q => q.difficulty !== "乙級延伸");
  else if (mode === "OFFICIAL") pool = pool.filter(q => (q.id.startsWith("G") || q.id.startsWith("B")) && q.difficulty !== "乙級延伸");
  if (pool.length === 0) pool = state.questions.slice();

  const chosen = shuffle(pool).slice(0, Math.min(deck.exam_q_count || 80, pool.length));
  launchRunner({
    mode: "exam",
    title: `全真模擬考（${chosen.length} 題）`,
    questions: chosen,
    minutes: deck.exam_minutes || 100,
    retryFn: () => startMockExam()
  });
}

/* ==================== Tab 3: 獨立錯題小資料庫 ==================== */
function renderMistakesView() {
  const allM = [...state.mistakes.values()].filter(m => state.qMap.has(m.uid));
  const active = allM.filter(m => m.status === "active");
  const due = getDueMistakes();
  const stubborn = active.filter(m => (m.wrong_count || 1) >= 2);
  const mastered = allM.filter(m => m.status === "mastered");

  document.getElementById("mkActiveCnt").textContent = active.length;
  document.getElementById("mkDueCnt").textContent = due.length;
  document.getElementById("mkStubbornCnt").textContent = stubborn.length;
  document.getElementById("mkMasteredCnt").textContent = mastered.length;
  document.getElementById("mkRuleHint").textContent =
    `畢業門檻：連對 ${state.settings.graduate_streak} 次${state.settings.require_24h_gap ? "（隔日）" : ""}`;

  // 同考點弱點封鎖包清單
  const weakTopics = getTopicWeaknessList().filter(w => w.activeCnt > 0 || w.wrongAttempts > 0);
  const boosterEl = document.getElementById("mkTopicBoosterList");
  if (weakTopics.length === 0) {
    boosterEl.innerHTML = `<p style="font-size:0.84rem; color:var(--muted); margin:0;">目前尚無弱點考點；答錯後這裡會自動按考點歸納，提供「舉一反三」專項特訓包。</p>`;
  } else {
    boosterEl.innerHTML = weakTopics.slice(0, 8).map(w => `
      <div class="mission-item">
        <div class="mission-info">
          <div class="mission-name">${escapeHtml(w.topic)}</div>
          <div class="mission-sub">待清錯題 ${w.activeCnt} 題｜同考點題庫共 ${w.qTotal} 題</div>
        </div>
        <div class="btn-row">
          <button class="btn btn-outline btn-sm" onclick="openTopicFlashcardModal('${escapeHtml(w.topic)}')">字卡</button>
          <button class="btn btn-teal btn-sm" onclick="startTopicBooster('${escapeHtml(w.topic)}')">特訓</button>
        </div>
      </div>
    `).join("");
  }

  // 錯題明細清單
  let filtered = [];
  if (mistakeListFilter === "active") filtered = active.sort((a, b) => b.wrong_count - a.wrong_count);
  else if (mistakeListFilter === "stubborn") filtered = stubborn.sort((a, b) => b.wrong_count - a.wrong_count);
  else if (mistakeListFilter === "mastered") filtered = mastered.sort((a, b) => (b.last_reviewed_at || 0) - (a.last_reviewed_at || 0));
  else if (mistakeListFilter.startsWith("tag:")) {
    const tag = mistakeListFilter.slice(4);
    filtered = allM.filter(m => (m.error_tags || []).includes(tag));
  }

  const listEl = document.getElementById("mkListContainer");
  if (filtered.length === 0) {
    listEl.innerHTML = `<p style="font-size:0.86rem; color:var(--muted); text-align:center; padding:14px 0;">此分類目前沒有題目。</p>`;
    return;
  }

  const gradN = Number(state.settings.graduate_streak) || 2;
  const shown = filtered.slice(0, 80);
  listEl.innerHTML = shown.map(m => {
    const q = state.qMap.get(m.uid);
    const dueTag = m.status === "mastered"
      ? `<span class="badge b-ok">已畢業</span>`
      : ((m.next_review_at || 0) <= Date.now()
          ? `<span class="badge b-must">今日到期</span>`
          : `<span class="badge b-gray">排程中</span>`);
    const tagBtns = ERROR_TAG_OPTIONS.map(t => {
      const on = (m.error_tags || []).includes(t);
      return `<button class="chip ${on ? "err-active" : ""}" onclick="toggleErrorTag('${m.uid}','${t}')">${t}</button>`;
    }).join("");

    return `<div class="explain-panel ${m.status === "mastered" ? "ok" : ""}" style="margin-bottom:10px;">
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
        <div>
          ${dueTag}
          <span class="badge b-topic">${escapeHtml(q.topic_tag)}</span>
          <span class="badge b-gray">錯 ${m.wrong_count} 次｜連對 ${m.streak_correct}/${gradN}</span>
        </div>
        <button class="btn btn-outline btn-sm" onclick="toggleMistakeGraduation('${m.uid}')">${m.status === "active" ? "標記畢業" : "重回複習"}</button>
      </div>
      <div style="font-weight:700; margin:6px 0;">${escapeHtml(q.id)}. ${escapeHtml(q.q)}</div>
      <div style="font-size:0.86rem; color:var(--green); font-weight:700;">正解：${q.ans}（${escapeHtml(q[q.ans])}）</div>
      <div style="font-size:0.83rem; color:var(--slate); margin-top:3px;"><strong>依據：</strong>${escapeHtml(q.law)}</div>
      <div style="font-size:0.83rem; margin-top:2px;"><strong>解析：</strong>${escapeHtml(q.note)}</div>
      <div class="chip-wrap" style="margin-top:8px;">${tagBtns}</div>
      <div style="margin-top:8px; display:flex; gap:6px;">
        <input type="text" id="note_${escapeHtml(m.uid)}" value="${escapeHtml(m.user_note || "")}" placeholder="寫下自己的防錯口訣或筆記...">
        <button class="btn btn-soft btn-sm" style="flex-shrink:0;" onclick="saveMistakeNote('${m.uid}', document.getElementById('note_${escapeHtml(m.uid)}').value)">存筆記</button>
      </div>
    </div>`;
  }).join("") + (filtered.length > 80 ? `<p style="font-size:0.82rem; color:var(--muted);">共 ${filtered.length} 題，僅顯示前 80 題；請直接使用上方特訓按鈕連續練習。</p>` : "");
}

function setMistakeListFilter(f, btn) {
  mistakeListFilter = f;
  document.querySelectorAll("#mkFilterChips .chip").forEach(c => c.classList.remove("active"));
  if (btn) btn.classList.add("active");
  renderMistakesView();
}

function startDueMistakeDrill() {
  const due = getDueMistakes();
  if (due.length === 0) {
    const active = [...state.mistakes.values()].filter(m => m.status === "active" && state.qMap.has(m.uid));
    if (active.length === 0) { showToast("目前沒有待複習錯題！"); return; }
    showToast("今日無到期錯題，改為抽練全部待複習錯題");
    startAllActiveMistakeDrill();
    return;
  }
  const qs = due.slice(0, 25).map(m => state.qMap.get(m.uid));
  launchRunner({
    mode: "mistake",
    title: `SRS 到期錯題複習（${qs.length} 題）`,
    questions: qs,
    retryFn: () => startDueMistakeDrill()
  });
}

function startAllActiveMistakeDrill() {
  const active = [...state.mistakes.values()]
    .filter(m => m.status === "active" && state.qMap.has(m.uid))
    .sort((a, b) => b.wrong_count - a.wrong_count);
  if (active.length === 0) { showToast("目前沒有待複習錯題！"); return; }
  const qs = active.slice(0, 30).map(m => state.qMap.get(m.uid));
  launchRunner({
    mode: "mistake",
    title: `錯題小資料庫特訓（${qs.length} 題）`,
    questions: qs,
    retryFn: () => startAllActiveMistakeDrill()
  });
}

function startStubbornMaskDrill() {
  const active = [...state.mistakes.values()].filter(m => m.status === "active" && state.qMap.has(m.uid));
  let stubborn = active.filter(m => (m.wrong_count || 1) >= 2).sort((a, b) => b.wrong_count - a.wrong_count);
  if (stubborn.length === 0) {
    if (active.length === 0) { showToast("目前沒有待複習錯題！"); return; }
    showToast("尚無錯滿 2 次的頑固題，先以目前待複習錯題啟動遮罩覆誦！");
    stubborn = active;
  }
  const qs = stubborn.slice(0, 20).map(m => state.qMap.get(m.uid));
  launchRunner({
    mode: "mask",
    title: `頑固題遮罩覆誦（${qs.length} 題）`,
    questions: qs,
    retryFn: () => startStubbornMaskDrill()
  });
}

function startWeakestTopicBooster() {
  const weak = getTopicWeaknessList().filter(w => w.activeCnt > 0 || w.wrongAttempts > 0);
  if (weak.length === 0) { showToast("目前還沒有弱點紀錄，先練一輪題目吧！"); return; }
  startTopicBooster(weak[0].topic);
}

function startTopicBooster(topicTag) {
  const size = Number(state.settings.booster_size) || 15;
  const activeInTopic = [...state.mistakes.values()]
    .filter(m => m.status === "active" && m.topic_tag === topicTag && state.qMap.has(m.uid))
    .sort((a, b) => b.wrong_count - a.wrong_count)
    .map(m => state.qMap.get(m.uid));

  const pickedUids = new Set(activeInTopic.map(q => q.uid));
  // 補入同考點主題庫的變形題（舉一反三）
  const siblings = shuffle(state.questions.filter(q =>
    q.topic_tag === topicTag &&
    !pickedUids.has(q.uid) &&
    (!state.settings.exclude_extended || q.difficulty !== "乙級延伸")
  ));

  const combined = [...activeInTopic, ...siblings].slice(0, size);
  if (combined.length === 0) { showToast("此考點目前無可用題目"); return; }

  launchRunner({
    mode: "booster",
    title: `舉一反三特訓｜${topicTag}`,
    questions: combined,
    retryFn: () => startTopicBooster(topicTag)
  });
}

/* ==================== 通用作答引擎 (Runner) ==================== */
function launchRunner({ mode, title, questions, minutes = 0, retryFn = null }) {
  if (runner.timerHandle) {
    clearInterval(runner.timerHandle);
    runner.timerHandle = null;
  }
  runner = {
    active: true,
    mode,
    title,
    items: questions.map(qObj => ({
      qObj,
      dispOpts: buildDisplayOptions(qObj),
      userOrigKey: null,
      feedbackMsg: "",
      revealedMask: mode !== "mask"
    })),
    idx: 0,
    flags: new Set(),
    secondsLeft: minutes * 60,
    totalSeconds: minutes * 60,
    timerHandle: null,
    retryFn,
    lastResult: null
  };

  // 切換至作答視圖（保留底部導覽可隨時跳出）
  ["home", "practice", "mistakes", "cards", "settings", "result", "calc"].forEach(v => {
    document.getElementById("view-" + v).classList.add("hidden");
  });
  document.getElementById("view-runner").classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "instant" });

  const isExam = mode === "exam";
  document.getElementById("runTimer").classList.toggle("hidden", !isExam);
  document.getElementById("runSubmitExamBtn").classList.toggle("hidden", !isExam);
  document.getElementById("runExitBtn").classList.toggle("hidden", isExam);
  document.getElementById("runFlagBtn").classList.toggle("hidden", !isExam);
  document.getElementById("runExamGridCard").classList.toggle("hidden", !isExam);

  if (isExam) {
    updateRunTimer();
    runner.timerHandle = setInterval(() => {
      runner.secondsLeft--;
      updateRunTimer();
      if (runner.secondsLeft <= 0) {
        clearInterval(runner.timerHandle);
        runner.timerHandle = null;
        finishRunner(true);
      }
    }, 1000);
  }

  renderRunnerQuestion();
}

function updateRunTimer() {
  const m = Math.floor(runner.secondsLeft / 60);
  const s = runner.secondsLeft % 60;
  const el = document.getElementById("runTimer");
  el.textContent = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  el.classList.toggle("warn", runner.secondsLeft <= 600);
}

function renderRunnerQuestion() {
  const item = runner.items[runner.idx];
  const q = item.qObj;
  const total = runner.items.length;
  const isExam = runner.mode === "exam";
  const mRec = state.mistakes.get(q.uid);

  document.getElementById("runTitle").textContent = runner.title;
  document.getElementById("runCounter").textContent = `${runner.idx + 1} / ${total}`;

  // Badges
  let badges = `<span class="badge b-unit">${escapeHtml(q.unit)}</span>`;
  badges += `<span class="badge b-topic">${escapeHtml(q.topic_tag)}</span>`;
  badges += `<span class="badge b-gray">${escapeHtml(q.id)}</span>`;
  if (q.is_2026 === "是") badges += `<span class="badge b-new">2026新法</span>`;
  if (q.difficulty === "必考") badges += `<span class="badge b-must">必考</span>`;
  if (mRec && mRec.status === "active") {
    badges += `<span class="badge b-must">錯題庫｜錯${mRec.wrong_count}次 連對${mRec.streak_correct}/${state.settings.graduate_streak}</span>`;
  }
  document.getElementById("runBadges").innerHTML = badges;
  document.getElementById("runStem").textContent = `${runner.idx + 1}. ${q.q}`;

  // 遮罩覆誦判斷
  const maskBox = document.getElementById("runMaskBox");
  const optEl = document.getElementById("runOptions");
  if (!item.revealedMask) {
    maskBox.classList.remove("hidden");
    optEl.innerHTML = "";
  } else {
    maskBox.classList.add("hidden");
    optEl.innerHTML = item.dispOpts.map(o => {
      let cls = "";
      if (isExam) {
        if (item.userOrigKey === o.origKey) cls = "selected";
      } else if (item.userOrigKey) {
        if (o.origKey === q.ans) cls = "correct";
        else if (o.origKey === item.userOrigKey && o.origKey !== q.ans) cls = "wrong";
      }
      const disabled = (!isExam && item.userOrigKey) ? "disabled" : "";
      return `<button class="opt-btn ${cls}" onclick="selectRunnerOption('${o.origKey}')" ${disabled}>
        <span class="opt-key">${o.label}</span>
        <span>${escapeHtml(o.text)}</span>
      </button>`;
    }).join("");
  }

  // 即時解析區（非模考且已作答）
  const expWrap = document.getElementById("runExplainWrap");
  if (!isExam && item.userOrigKey) {
    const isOk = item.userOrigKey === q.ans;
    const correctDisp = item.dispOpts.find(o => o.origKey === q.ans);
    const curM = state.mistakes.get(q.uid);
    const hasFC = state.flashcards.some(f => f.topic_tag === q.topic_tag);

    let errTagHtml = "";
    if (curM && curM.status === "active") {
      const chips = ERROR_TAG_OPTIONS.map(t => {
        const on = (curM.error_tags || []).includes(t);
        return `<button class="chip ${on ? "err-active" : ""}" onclick="toggleErrorTag('${q.uid}','${t}')">${t}</button>`;
      }).join("");
      errTagHtml = `
        <div style="margin-top:10px; padding-top:8px; border-top:1px dashed rgba(0,0,0,0.12);">
          <div style="font-size:0.78rem; font-weight:700; color:var(--slate);">標記錯因（方便考前篩選加強）：</div>
          <div class="chip-wrap">${chips}</div>
          <div style="margin-top:8px; display:flex; gap:6px;">
            <input type="text" id="runNoteInput" value="${escapeHtml(curM.user_note || "")}" placeholder="寫下自己的助記口訣...">
            <button class="btn btn-soft btn-sm" style="flex-shrink:0;" onclick="saveMistakeNote('${q.uid}', document.getElementById('runNoteInput').value)">存筆記</button>
          </div>
        </div>`;
    }

    expWrap.classList.remove("hidden");
    expWrap.innerHTML = `<div class="explain-panel ${isOk ? "ok" : "err"}">
      <div style="font-weight:800;">${isOk ? "答對！" : "答錯！"} 正解：選項 ${correctDisp.label}（${escapeHtml(correctDisp.text)}）</div>
      ${item.feedbackMsg ? `<div style="font-size:0.82rem; font-weight:700; color:var(--navy); margin-top:4px;">${escapeHtml(item.feedbackMsg)}</div>` : ""}
      <div style="margin-top:6px;"><strong>法條依據：</strong>${escapeHtml(q.law)}</div>
      <div style="margin-top:3px;"><strong>陷阱解析：</strong>${escapeHtml(q.note)}</div>
      <div class="btn-row" style="margin-top:10px;">
        ${isOk && (!curM || curM.status !== "active") ? `<button class="btn btn-amber btn-sm" onclick="manualAddGuessToMistakes('${q.uid}')">其實我用猜的 → 送進錯題庫</button>` : ""}
        ${hasFC ? `<button class="btn btn-outline btn-sm" onclick="openTopicFlashcardModal('${escapeHtml(q.topic_tag)}')">看此考點必背字卡</button>` : ""}
      </div>
      ${errTagHtml}
    </div>`;
  } else {
    expWrap.classList.add("hidden");
    expWrap.innerHTML = "";
  }

  // 導航按鈕
  document.getElementById("runPrevBtn").disabled = runner.idx === 0;
  const nextBtn = document.getElementById("runNextBtn");
  if (runner.idx === total - 1) {
    nextBtn.textContent = isExam ? "完成交卷" : "看本輪結算";
    nextBtn.className = "btn btn-success btn-sm";
    nextBtn.onclick = () => isExam ? confirmSubmitExam() : finishRunner(false);
  } else {
    nextBtn.textContent = "下一題";
    nextBtn.className = "btn btn-primary btn-sm";
    nextBtn.onclick = () => moveRunner(1);
  }

  if (isExam) {
    document.getElementById("runFlagBtn").textContent = runner.flags.has(runner.idx) ? "取消標記" : "標記此題";
    renderExamGrid();
  }
}

function revealMaskOptions() {
  runner.items[runner.idx].revealedMask = true;
  renderRunnerQuestion();
}

async function selectRunnerOption(origKey) {
  const item = runner.items[runner.idx];
  item.userOrigKey = origKey;
  if (runner.mode !== "exam") {
    const isOk = origKey === item.qObj.ans;
    item.feedbackMsg = await recordAnswerResult(item.qObj, isOk, runner.mode);
  }
  renderRunnerQuestion();
}

function moveRunner(delta) {
  const n = runner.idx + delta;
  if (n >= 0 && n < runner.items.length) {
    runner.idx = n;
    renderRunnerQuestion();
  }
}

function toggleExamFlag() {
  if (runner.flags.has(runner.idx)) runner.flags.delete(runner.idx);
  else runner.flags.add(runner.idx);
  renderRunnerQuestion();
}

function renderExamGrid() {
  const total = runner.items.length;
  const answered = runner.items.filter(x => x.userOrigKey !== null).length;
  document.getElementById("runExamStat").textContent = `已答 ${answered}/${total}｜標記 ${runner.flags.size}`;
  document.getElementById("runExamGrid").innerHTML = runner.items.map((it, i) => {
    const cls = [
      "q-cell",
      i === runner.idx ? "current" : "",
      it.userOrigKey ? "answered" : "",
      runner.flags.has(i) ? "flagged" : ""
    ].join(" ");
    return `<button class="${cls}" onclick="runner.idx=${i}; renderRunnerQuestion();">${i + 1}</button>`;
  }).join("");
}

function exitRunner() {
  if (runner.mode === "mistake" || runner.mode === "mask" || runner.mode === "booster") switchTab("mistakes");
  else switchTab("practice");
}

function confirmSubmitExam() {
  const unanswered = runner.items.filter(x => !x.userOrigKey).length;
  const msg = unanswered > 0 ? `還有 ${unanswered} 題未作答（不倒扣），確定直接交卷嗎？` : "確定交卷結算成績嗎？";
  if (confirm(msg)) finishRunner(true);
}

async function finishRunner(isExam) {
  if (runner.timerHandle) {
    clearInterval(runner.timerHandle);
    runner.timerHandle = null;
  }

  let correct = 0;
  const unitStats = {};
  for (const it of runner.items) {
    const q = it.qObj;
    const isOk = it.userOrigKey === q.ans;
    if (isOk) correct++;
    if (!unitStats[q.unit]) unitStats[q.unit] = { total: 0, right: 0 };
    unitStats[q.unit].total++;
    if (isOk) unitStats[q.unit].right++;

    // 模擬考交卷時才批次寫入錯題庫與統計
    if (isExam) {
      await recordAnswerResult(q, isOk, "exam");
    }
  }

  const total = runner.items.length;
  const score = Number(((correct / total) * 100).toFixed(2));
  const usedSec = isExam ? (runner.totalSeconds - runner.secondsLeft) : 0;

  if (isExam) {
    const sessionRec = {
      session_id: `S_${Date.now()}`,
      deck_id: state.activeDeck.id,
      mode: "exam",
      score,
      correct,
      total,
      duration_sec: usedSec,
      unit_scores: unitStats,
      created_at: Date.now()
    };
    state.sessions.unshift(sessionRec);
    await idbPut("study_sessions", sessionRec);
  }

  runner.lastResult = { isExam, score, correct, total, usedSec, unitStats };
  renderResultView();
}

function renderResultView() {
  const res = runner.lastResult;
  const deck = state.activeDeck;
  runner.active = false;

  ["home", "practice", "mistakes", "cards", "settings", "runner", "calc"].forEach(v => {
    document.getElementById("view-" + v).classList.add("hidden");
  });
  document.getElementById("view-result").classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "instant" });

  document.getElementById("resTitle").textContent = `${runner.title}｜成績診斷`;

  let bannerStyle = "background:var(--green-bg);color:var(--green);";
  let bannerTxt = `得分 ${res.score} 分｜已跨過 ${deck.safe_score} 分安全過關門檻！`;
  if (res.score < deck.pass_score) {
    bannerStyle = "background:var(--red-bg);color:var(--red);";
    bannerTxt = `得分 ${res.score} 分｜未達 ${deck.pass_score} 分及格線，答錯題目已全數收進錯題小資料庫，請優先加強！`;
  } else if (res.score < deck.safe_score) {
    bannerStyle = "background:var(--amber-bg);color:var(--amber);";
    bannerTxt = `得分 ${res.score} 分｜已及格，但尚未達 ${deck.safe_score} 分安全線，建議用同考點特訓補齊弱點。`;
  }
  document.getElementById("resBanner").innerHTML = `<div style="padding:12px 14px; border-radius:10px; font-weight:700; ${bannerStyle}">${bannerTxt}</div>`;

  document.getElementById("resKpis").innerHTML = `
    <div class="kpi-box"><div class="kpi-val">${res.score}</div><div class="kpi-lbl">本次得分</div></div>
    <div class="kpi-box ok"><div class="kpi-val">${res.correct}/${res.total}</div><div class="kpi-lbl">答對題數</div></div>
    <div class="kpi-box danger"><div class="kpi-val">${res.total - res.correct}</div><div class="kpi-lbl">收入錯題庫</div></div>
    <div class="kpi-box"><div class="kpi-val">${res.isExam ? Math.floor(res.usedSec/60) + "分" : "即時"}</div><div class="kpi-lbl">${res.isExam ? "模考耗時" : "練習模式"}</div></div>
  `;

  document.getElementById("resUnitBreakdown").innerHTML = Object.entries(res.unitStats).map(([u, st]) => {
    const rate = Math.round((st.right / st.total) * 100);
    const cls = rate >= 75 ? "ok" : rate >= 60 ? "warn" : "err";
    return `<div class="stat-row">
      <div class="stat-head"><span>${escapeHtml(u)}</span><span>${st.right}/${st.total}（${rate}%）</span></div>
      <div class="prog-track"><div class="prog-fill ${cls}" style="width:${rate}%"></div></div>
    </div>`;
  }).join("");

  const retryBtn = document.getElementById("resRetryBtn");
  retryBtn.onclick = () => { if (runner.retryFn) runner.retryFn(); else switchTab("practice"); };

  renderResultReview();
}

function renderResultReview() {
  const onlyWrong = document.getElementById("resOnlyWrong").checked;
  let html = "";
  runner.items.forEach((it, i) => {
    const q = it.qObj;
    const isOk = it.userOrigKey === q.ans;
    if (onlyWrong && isOk) return;
    const uText = it.userOrigKey ? `${it.userOrigKey}（${escapeHtml(q[it.userOrigKey])}）` : "未作答";
    html += `<div class="explain-panel ${isOk ? "ok" : "err"}" style="margin-bottom:10px;">
      <div><span class="badge b-topic">${escapeHtml(q.topic_tag)}</span><span class="badge b-gray">${escapeHtml(q.id)}</span></div>
      <div style="font-weight:700; margin:5px 0;">${i + 1}. ${escapeHtml(q.q)}</div>
      <div style="font-size:0.86rem;">你的作答：<strong>${uText}</strong> ｜ 正解：<strong>${q.ans}（${escapeHtml(q[q.ans])}）</strong></div>
      <div style="font-size:0.83rem; color:var(--slate); margin-top:3px;"><strong>依據：</strong>${escapeHtml(q.law)}</div>
      <div style="font-size:0.83rem; margin-top:2px;"><strong>解析：</strong>${escapeHtml(q.note)}</div>
    </div>`;
  });
  document.getElementById("resReviewList").innerHTML = html || `<p style="color:var(--green); font-weight:700;">本輪全對無錯題！</p>`;
}

/* ==================== Tab 4: 記憶字卡與速查表 ==================== */
function renderCardsView() {
  if (state.flashcards.length === 0) {
    document.getElementById("fcFlipView").innerHTML = `<p style="color:var(--muted);">此題庫包目前沒有內建字卡。</p>`;
    document.getElementById("fcTableView").innerHTML = `<p style="color:var(--muted);">此題庫包目前沒有速查表。</p>`;
    return;
  }
  const weakRank = new Map(getTopicWeaknessList().map((x, idx) => [x.topic, x.weaknessScore]));
  fcState.ordered = state.flashcards.slice().sort((a, b) => {
    const wa = (weakRank.get(a.topic_tag) || 0) + (a.review_flag ? 25 : 0) - (a.known_count || 0) * 2;
    const wb = (weakRank.get(b.topic_tag) || 0) + (b.review_flag ? 25 : 0) - (b.known_count || 0) * 2;
    return wb - wa;
  });
  if (fcState.idx >= fcState.ordered.length) fcState.idx = 0;
  setCardMode(fcState.mode);
}

function setCardMode(mode) {
  fcState.mode = mode;
  document.getElementById("fcFlipView").classList.toggle("hidden", mode !== "flip");
  document.getElementById("fcTableView").classList.toggle("hidden", mode !== "table");
  document.getElementById("fcModeFlipBtn").className = `btn btn-sm ${mode === "flip" ? "btn-primary" : "btn-outline"}`;
  document.getElementById("fcModeTableBtn").className = `btn btn-sm ${mode === "table" ? "btn-primary" : "btn-outline"}`;
  if (mode === "flip") renderCurrentFlashcard();
  else renderFlashcardTable();
}

function renderCurrentFlashcard() {
  const fc = fcState.ordered[fcState.idx];
  if (!fc) return;
  document.getElementById("fcCardEl").classList.remove("flipped");
  document.getElementById("fcCounter").textContent = `${fcState.idx + 1} / ${fcState.ordered.length}`;
  document.getElementById("fcTopicBadge").textContent = fc.topic_tag;

  const hasWeak = [...state.mistakes.values()].some(m => m.status === "active" && m.topic_tag === fc.topic_tag);
  document.getElementById("fcWeakBadge").classList.toggle("hidden", !hasWeak && !fc.review_flag);
  document.getElementById("fcFrontText").textContent = fc.front;
  document.getElementById("fcBackText").textContent = fc.back;
  document.getElementById("fcTrapText").textContent = fc.trap || "無";
}

function flipFlashcard() {
  document.getElementById("fcCardEl").classList.toggle("flipped");
}

function moveFlashcard(delta) {
  const len = fcState.ordered.length;
  fcState.idx = (fcState.idx + delta + len) % len;
  renderCurrentFlashcard();
}

async function markFlashcard(isKnown) {
  const fc = fcState.ordered[fcState.idx];
  if (!fc) return;
  if (isKnown) {
    fc.known_count = (fc.known_count || 0) + 1;
    fc.review_flag = false;
    showToast("已標記熟記");
  } else {
    fc.review_flag = true;
    showToast("已標記「還不熟」，下次會優先排在最前面！");
  }
  await idbPut("flashcards", fc);
  moveFlashcard(1);
}

function launchDrillFromCurrentCard() {
  const fc = fcState.ordered[fcState.idx];
  if (fc) startTopicBooster(fc.topic_tag);
}

function renderFlashcardTable() {
  const kw = (document.getElementById("fcSearchInput").value || "").trim().toLowerCase();
  const rows = state.flashcards.filter(f => !kw || (f.topic_tag + f.front + f.back + f.trap).toLowerCase().includes(kw));
  if (rows.length === 0) {
    document.getElementById("fcTableContainer").innerHTML = `<p style="color:var(--muted);">查無相符關鍵字</p>`;
    return;
  }
  document.getElementById("fcTableContainer").innerHTML = `<table>
    <thead><tr><th style="width:22%;">考點</th><th style="width:45%;">核心標準與數字</th><th>陷阱口訣</th></tr></thead>
    <tbody>${rows.map(f => `<tr>
      <td><strong>${escapeHtml(f.topic_tag)}</strong></td>
      <td style="white-space:pre-line;">${escapeHtml(f.back)}</td>
      <td>${escapeHtml(f.trap)}</td>
    </tr>`).join("")}</tbody>
  </table>`;
}

function openTopicFlashcardModal(topicTag) {
  const fc = state.flashcards.find(f => f.topic_tag === topicTag);
  if (!fc) { showToast("此考點無對應字卡"); return; }
  openModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <span class="badge b-topic">${escapeHtml(fc.topic_tag)}</span>
      <button class="btn btn-outline btn-sm" onclick="closeModal()">關閉</button>
    </div>
    <h3 style="margin:0 0 10px; color:var(--navy); font-size:1.02rem;">${escapeHtml(fc.front)}</h3>
    <div style="font-size:0.92rem; white-space:pre-line; background:#F8FAFC; padding:12px; border-radius:8px; border:1px solid var(--border);">${escapeHtml(fc.back)}</div>
    <div style="margin-top:10px; padding:10px; background:var(--amber-bg); color:var(--amber); border-radius:8px; font-size:0.86rem;">
      <strong>陷阱口訣：</strong>${escapeHtml(fc.trap)}
    </div>
  `);
}

/* ==================== Tab 5: 儀表板、設定與通用多題庫管理 ==================== */
function renderSettingsView() {
  const set = state.settings;
  document.getElementById("setExamDate").value = set.exam_date || "";
  document.getElementById("setDailyGoal").value = set.daily_goal_q || 60;
  document.getElementById("setGradStreak").value = String(set.graduate_streak || 2);
  document.getElementById("setBoosterSize").value = String(set.booster_size || 15);
  document.getElementById("setRequire24h").checked = !!set.require_24h_gap;
  document.getElementById("setShuffleOpts").checked = !!set.shuffle_options;
  document.getElementById("setExcludeExt").checked = !!set.exclude_extended;

  // 各單元熟練度進度條
  const units = [...new Set(state.questions.map(q => q.unit))];
  document.getElementById("dashUnitBars").innerHTML = units.map(u => {
    const uQs = state.questions.filter(q => q.unit === u && (!set.exclude_extended || q.difficulty !== "乙級延伸"));
    const seenCnt = uQs.filter(q => state.seen.has(q.uid)).length;
    const cov = uQs.length > 0 ? Math.round((seenCnt / uQs.length) * 100) : 0;
    let att = 0, ok = 0;
    uQs.forEach(q => {
      const s = state.seen.get(q.uid);
      if (s) { att += s.seen_count; ok += s.correct_count; }
    });
    const acc = att > 0 ? Math.round((ok / att) * 100) : 0;
    const cls = acc >= 75 ? "ok" : acc >= 60 ? "warn" : "err";
    return `<div class="stat-row">
      <div class="stat-head">
        <span>${escapeHtml(u)}</span>
        <span style="font-size:0.8rem;">涵蓋 ${cov}%（${seenCnt}/${uQs.length}）｜正確率 ${att > 0 ? acc + "%" : "--"}</span>
      </div>
      <div class="prog-track"><div class="prog-fill ${att > 0 ? cls : ""}" style="width:${att > 0 ? acc : cov}%"></div></div>
    </div>`;
  }).join("");

  // 最近模考成績
  const histEl = document.getElementById("dashSessionHistory");
  if (state.sessions.length === 0) {
    histEl.innerHTML = `<p style="font-size:0.84rem; color:var(--muted); margin:0;">尚無計時模擬考紀錄。</p>`;
  } else {
    histEl.innerHTML = state.sessions.slice(0, 8).map(s => {
      const d = new Date(s.created_at);
      const dt = `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
      const cls = s.score >= state.activeDeck.safe_score ? "ok" : s.score >= state.activeDeck.pass_score ? "warn" : "err";
      return `<div class="stat-row">
        <div class="stat-head">
          <span>${dt}（${s.correct}/${s.total} 題）</span>
          <strong style="color:var(--${cls === "ok" ? "green" : cls === "warn" ? "amber" : "red"});">${s.score} 分</strong>
        </div>
        <div class="prog-track"><div class="prog-fill ${cls}" style="width:${Math.min(100, s.score)}%"></div></div>
      </div>`;
    }).join("");
  }

  // 多題庫清單
  document.getElementById("settingsDeckList").innerHTML = state.decks.map(d => {
    const isAct = d.id === state.activeDeck.id;
    return `<div class="mission-item">
      <div class="mission-info">
        <div class="mission-name">${escapeHtml(d.name)} ${isAct ? '<span class="badge b-ok">使用中</span>' : ''}</div>
        <div class="mission-sub">模考 ${d.exam_q_count} 題／${d.exam_minutes} 分鐘｜及格 ${d.pass_score} 分</div>
      </div>
      <div class="btn-row">
        ${!isAct ? `<button class="btn btn-primary btn-sm" onclick="switchActiveDeck('${d.id}')">切換</button>` : ""}
        ${!d.is_default ? `<button class="btn btn-danger btn-sm" onclick="deleteCustomDeck('${d.id}')">刪除</button>` : ""}
      </div>
    </div>`;
  }).join("");
}

async function saveUserSettings() {
  state.settings.exam_date = document.getElementById("setExamDate").value;
  state.settings.daily_goal_q = Math.max(10, Number(document.getElementById("setDailyGoal").value) || 60);
  state.settings.graduate_streak = Number(document.getElementById("setGradStreak").value) || 2;
  state.settings.require_24h_gap = document.getElementById("setRequire24h").checked;
  state.settings.shuffle_options = document.getElementById("setShuffleOpts").checked;
  state.settings.exclude_extended = document.getElementById("setExcludeExt").checked;
  state.settings.booster_size = Number(document.getElementById("setBoosterSize").value) || 15;
  pracFilters.excludeExt = state.settings.exclude_extended;
  await idbPut("settings", state.settings);
  showToast("設定已即時套用並儲存");
}

/* ==================== 通用多題庫切換與新增 ==================== */
function openDeckSwitcherModal() {
  const rows = state.decks.map(d => {
    const isAct = d.id === state.activeDeck.id;
    return `<div class="mission-item">
      <div class="mission-info">
        <div class="mission-name">${escapeHtml(d.name)}</div>
        <div class="mission-sub">${escapeHtml(d.description || "")}</div>
      </div>
      ${isAct ? '<span class="badge b-ok">目前使用</span>' : `<button class="btn btn-primary btn-sm" onclick="switchActiveDeck('${d.id}'); closeModal();">切換</button>`}
    </div>`;
  }).join("");
  openModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <strong style="color:var(--navy); font-size:1.05rem;">選擇考試題庫包</strong>
      <button class="btn btn-outline btn-sm" onclick="closeModal()">關閉</button>
    </div>
    ${rows}
    <div style="margin-top:12px;">
      <button class="btn btn-soft btn-block btn-sm" onclick="closeModal(); openNewDeckModal();">＋ 匯入 CSV 建立新考試題庫包</button>
    </div>
  `);
}

async function switchActiveDeck(deckId) {
  state.settings.active_deck_id = deckId;
  await idbPut("settings", state.settings);
  await loadAllForActiveDeck();
  switchTab("home");
  showToast(`已切換題庫：${state.activeDeck.short_name || state.activeDeck.name}`);
}

async function deleteCustomDeck(deckId) {
  const d = state.decks.find(x => x.id === deckId);
  if (!d || d.is_default) return;
  if (!confirm(`確定要刪除自訂題庫「${d.name}」及該題庫的所有錯題與紀錄嗎？`)) return;
  await Promise.all([
    idbDelete("decks", deckId),
    idbDeleteByDeck("questions", deckId),
    idbDeleteByDeck("flashcards", deckId),
    idbDeleteByDeck("mistake_bank", deckId),
    idbDeleteByDeck("topic_stats", deckId),
    idbDeleteByDeck("seen_questions", deckId),
    idbDeleteByDeck("study_sessions", deckId)
  ]);
  if (state.activeDeck.id === deckId) {
    state.settings.active_deck_id = "osh_class_a_2026";
    await idbPut("settings", state.settings);
  }
  await loadAllForActiveDeck();
  renderSettingsView();
  showToast("已刪除自訂題庫包");
}

function openNewDeckModal() {
  openModal(`
    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
      <strong style="color:var(--navy); font-size:1.05rem;">新增通用考試題庫包（匯入 CSV）</strong>
      <button class="btn btn-outline btn-sm" onclick="closeModal()">關閉</button>
    </div>
    <p style="font-size:0.82rem; color:var(--muted); margin:0 0 10px;">
      支援標準 12 欄 CSV（<code>題號,單元,是否為2026新法,難度,題目,選項A,選項B,選項C,選項D,正解,法條依據,陷阱解析</code>），或加上第 13 欄 <code>考點標籤</code>（若無則自動以單元當作考點標籤）。自動辨識 UTF-8 / Big5。
    </p>
    <div class="form-grid two" style="margin-bottom:10px;">
      <div><label class="field-lbl">考試題庫名稱 *</label><input type="text" id="ndName" placeholder="例：營造業甲種業務主管"></div>
      <div><label class="field-lbl">簡稱</label><input type="text" id="ndShort" placeholder="例：營造甲種"></div>
      <div><label class="field-lbl">模考題數</label><input type="number" id="ndQCount" value="80" min="5" max="200"></div>
      <div><label class="field-lbl">模考時間(分鐘)</label><input type="number" id="ndMins" value="100" min="5" max="240"></div>
      <div><label class="field-lbl">及格分數</label><input type="number" id="ndPass" value="60" min="1" max="100"></div>
      <div><label class="field-lbl">安全過關線</label><input type="number" id="ndSafe" value="75" min="1" max="100"></div>
    </div>
    <div class="dropzone" onclick="document.getElementById('ndCsvInput').click()">
      <strong id="ndFileLbl">點擊選擇 CSV 題庫檔案</strong>
      <div style="font-size:0.78rem; color:var(--muted); margin-top:4px;">純本機解析，不經過任何伺服器</div>
      <input type="file" id="ndCsvInput" accept=".csv,text/csv" class="hidden" onchange="document.getElementById('ndFileLbl').textContent = this.files[0]?.name || '已選取檔案'">
    </div>
    <button class="btn btn-primary btn-block" onclick="createCustomDeckFromCSV()">建立並切換至此題庫</button>
  `);
}

function parseCSV(text) {
  const rows = [];
  let row = [], cur = "", inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i], nxt = text[i + 1];
    if (inQ) {
      if (ch === '"' && nxt === '"') { cur += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cur += ch;
    } else {
      if (ch === '"') inQ = true;
      else if (ch === ',') { row.push(cur); cur = ""; }
      else if (ch === '\r' && nxt === '\n') { row.push(cur); rows.push(row); row = []; cur = ""; i++; }
      else if (ch === '\n' || ch === '\r') { row.push(cur); rows.push(row); row = []; cur = ""; }
      else cur += ch;
    }
  }
  if (cur.length > 0 || row.length > 0) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ""));
}

async function createCustomDeckFromCSV() {
  const name = (document.getElementById("ndName").value || "").trim();
  const file = document.getElementById("ndCsvInput").files[0];
  if (!name) { showToast("請填寫考試題庫名稱"); return; }
  if (!file) { showToast("請選擇 CSV 檔案"); return; }

  const buf = await file.arrayBuffer();
  let text = "";
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
  catch (e) {
    try { text = new TextDecoder("big5").decode(buf); }
    catch (e2) { text = new TextDecoder("utf-8").decode(buf); }
  }
  text = text.replace(/^\uFEFF/, "");
  const rows = parseCSV(text);
  if (rows.length < 2) { showToast("CSV 內容不足或格式錯誤"); return; }

  const deckId = "custom_" + Date.now();
  const qs = [];
  const seenQ = new Set();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i].map(x => x.trim());
    if (r.length < 10 || !r[4]) continue;
    const ans = (r[9] || "").toUpperCase();
    if (!["A", "B", "C", "D"].includes(ans)) continue;
    if (seenQ.has(r[4])) continue;
    seenQ.add(r[4]);
    const id = r[0] || `Q${String(i).padStart(3, "0")}`;
    const unit = r[1] || "綜合單元";
    const topic = r[12] || unit;
    qs.push({
      uid: `${deckId}:${id}`,
      deck_id: deckId,
      id,
      unit,
      topic_tag: topic,
      is_2026: r[2] === "是" ? "是" : "否",
      difficulty: r[3] || "基礎",
      q: r[4],
      A: r[5] || "",
      B: r[6] || "",
      C: r[7] || "",
      D: r[8] || "",
      ans,
      law: r[10] || "",
      note: r[11] || ""
    });
  }
  if (qs.length === 0) { showToast("未偵測到有效題目，請檢查欄位順序與正解(A/B/C/D)"); return; }

  const deckObj = {
    id: deckId,
    name,
    short_name: (document.getElementById("ndShort").value || "").trim() || name.slice(0, 10),
    description: `自訂匯入題庫（共 ${qs.length} 題）`,
    exam_q_count: Number(document.getElementById("ndQCount").value) || 80,
    exam_minutes: Number(document.getElementById("ndMins").value) || 100,
    pass_score: Number(document.getElementById("ndPass").value) || 60,
    safe_score: Number(document.getElementById("ndSafe").value) || 75,
    has_calc_module: false,
    is_default: false,
    created_at: Date.now()
  };

  await idbPut("decks", deckObj);
  await idbPutMany("questions", qs);
  closeModal();
  await switchActiveDeck(deckId);
  showToast(`已建立題庫「${name}」（載入 ${qs.length} 題）`);
}

/* ==================== CSV / JSON 匯出與完整備份還原 ==================== */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function makeCSVBlob(list) {
  const header = ["題號","單元","是否為2026新法","難度","題目","選項A","選項B","選項C","選項D","正解","法條依據","陷阱解析","考點標籤"];
  const esc = v => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines = [header.map(esc).join(",")];
  for (const q of list) {
    lines.push([q.id, q.unit, q.is_2026, q.difficulty, q.q, q.A, q.B, q.C, q.D, q.ans, q.law, q.note, q.topic_tag].map(esc).join(","));
  }
  return new Blob(["\uFEFF" + lines.join("\r\n")], { type: "text/csv;charset=utf-8;" });
}

function downloadBlankCSVTemplate() {
  const sample = [{
    id: "Q001", unit: "第一單元", is_2026: "否", difficulty: "基礎",
    q: "範例題目：請在此輸入題幹？", A: "選項一", B: "選項二", C: "選項三", D: "選項四",
    ans: "A", law: "法規或章節出處", note: "重點解析與防錯提示", topic_tag: "細項考點名稱"
  }];
  downloadBlob(makeCSVBlob(sample), "衝刺測驗通_標準題庫匯入範本.csv");
}

function exportActiveDeckCSV() {
  downloadBlob(makeCSVBlob(state.questions), `${state.activeDeck.short_name}_題庫_${state.questions.length}題.csv`);
}

function exportMistakesCSV() {
  const list = [...state.mistakes.values()]
    .filter(m => m.status === "active" && state.qMap.has(m.uid))
    .map(m => state.qMap.get(m.uid));
  if (list.length === 0) { showToast("目前沒有待複習錯題可匯出"); return; }
  downloadBlob(makeCSVBlob(list), `${state.activeDeck.short_name}_個人錯題小庫_${list.length}題.csv`);
}

async function exportFullBackupJSON() {
  const payload = {
    app: "QuizSprintPWA",
    version: 1,
    exported_at: new Date().toISOString(),
    data: {
      decks: await idbGetAll("decks"),
      questions: await idbGetAll("questions"),
      flashcards: await idbGetAll("flashcards"),
      mistake_bank: await idbGetAll("mistake_bank"),
      topic_stats: await idbGetAll("topic_stats"),
      seen_questions: await idbGetAll("seen_questions"),
      study_sessions: await idbGetAll("study_sessions"),
      settings: await idbGetAll("settings")
    }
  };
  const blob = new Blob([JSON.stringify(payload)], { type: "application/json;charset=utf-8" });
  downloadBlob(blob, `衝刺測驗通_完整備份_${todayISO()}.json`);
  showToast("已匯出完整離線備份檔 (.json)");
}

async function importFullBackupJSON(e) {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  if (!confirm("從備份檔還原將會合併／覆寫本機錯題庫與學習紀錄，確定要繼續嗎？")) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (parsed.app !== "QuizSprintPWA" || !parsed.data) {
      showToast("備份檔格式不符");
      return;
    }
    const stores = ["decks", "questions", "flashcards", "mistake_bank", "topic_stats", "seen_questions", "study_sessions", "settings"];
    for (const st of stores) {
      if (Array.isArray(parsed.data[st]) && parsed.data[st].length > 0) {
        await idbPutMany(st, parsed.data[st]);
      }
    }
    await loadAllForActiveDeck();
    switchTab("home");
    showToast("備份還原完成！所有錯題、筆記與題庫已恢復");
  } catch (err) {
    showToast("讀取備份檔失敗：" + err.message);
  }
}

/* ==================== 動態計算無限練 (甲種職安專用模組) ==================== */
function openCalcRunner() {
  ["home", "practice", "mistakes", "cards", "settings", "runner", "result"].forEach(v => {
    document.getElementById("view-" + v).classList.add("hidden");
  });
  document.getElementById("view-calc").classList.remove("hidden");
  window.scrollTo({ top: 0, behavior: "instant" });
  if (!calcState.current) nextCalcQ();
  else renderCalcQ();
}

function rInt(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }
function pick1(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

function buildCalcOpts(ansStr, dists) {
  const uniq = [ansStr];
  for (const d of dists) {
    if (d !== ansStr && !uniq.includes(d)) uniq.push(d);
    if (uniq.length === 4) break;
  }
  while (uniq.length < 4) uniq.push(String(rInt(10, 999)));
  const sh = shuffle(uniq);
  const labels = ["A", "B", "C", "D"];
  const map = {};
  let ansKey = "A";
  labels.forEach((k, i) => { map[k] = sh[i]; if (sh[i] === ansStr) ansKey = k; });
  return { ...map, ans: ansKey };
}

function nextCalcQ() {
  const t = document.getElementById("calcTypeSel").value;
  const gens = {
    FR: () => {
      const emp = pick1([150, 200, 250, 300, 400, 500]);
      const days = pick1([240, 250, 260]);
      const hrs = emp * days * 8;
      const dis = rInt(2, 11), light = rInt(2, 6), comm = rInt(1, 3);
      const raw = (dis * 1e6) / hrs;
      const trunc = (Math.floor(raw * 100) / 100).toFixed(2);
      const rnd = raw.toFixed(2);
      const w1 = (Math.floor(((dis + light) * 1e6 / hrs) * 100) / 100).toFixed(2);
      const w2 = (Math.floor(((dis + light + comm) * 1e6 / hrs) * 100) / 100).toFixed(2);
      const w3 = (Math.floor((raw + 0.01) * 100) / 100).toFixed(2);
      return {
        tag: "FR 失能傷害頻率",
        q: `某廠全年平均員工 ${emp} 人、工作 ${days} 天、每日 8 小時。全年發生 ${dis} 人次失能傷害，另有 ${light} 件輕傷害及 ${comm} 件通勤車禍。請問 FR 應記載為何？（小數第2位以下無條件捨去）`,
        ...buildCalcOpts(trunc, [rnd !== trunc ? rnd : w3, w1, w2, (raw * 0.5).toFixed(2)]),
        note: `總經歷工時＝${emp}×${days}×8＝${hrs.toLocaleString()}。輕傷害與通勤不計，僅計 ${dis} 人次。FR＝(${dis}×10⁶)÷${hrs.toLocaleString()}＝${raw.toFixed(4)}… → 無條件捨去為 <strong>${trunc}</strong>。`
      };
    },
    SR: () => {
      const hrs = pick1([300000, 400000, 500000, 600000, 800000, 1000000]);
      const fatal = Math.random() < 0.55;
      const sDay = rInt(2, 12), loss = rInt(5, 15), eDay = sDay + loss + 1;
      const base = fatal ? 6000 : rInt(10, 28);
      const tot = base + loss;
      const raw = (tot * 1e6) / hrs;
      const trunc = Math.floor(raw);
      return {
        tag: "SR 失能傷害嚴重率",
        q: `年度總經歷工時 ${hrs.toLocaleString()} 小時，${fatal ? "發生1名死亡災害，" : `發生1件暫時全失能損失${base}日，`}另有1人於 8月${sDay}日受傷、8月${eDay}日復工（含週末2天）。SR 應記載為何？（取整數無條件捨去）`,
        ...buildCalcOpts(trunc.toLocaleString(), [(Math.round(raw) !== trunc ? Math.round(raw) : trunc + 1).toLocaleString(), Math.floor(((base + loss + 2) * 1e6) / hrs).toLocaleString(), (trunc + 3).toLocaleString(), (fatal ? Math.floor(loss * 1e6 / hrs) : trunc + 6).toLocaleString()]),
        note: `8/${sDay} 傷、8/${eDay} 復工，扣頭尾含例假＝${eDay}-${sDay}-1＝${loss}日。總損失日數＝${base.toLocaleString()}+${loss}＝${tot.toLocaleString()}日。SR＝(${tot.toLocaleString()}×10⁶)÷${hrs.toLocaleString()}＝${raw.toFixed(2)}… → 無條件捨去為 <strong>${trunc.toLocaleString()}</strong>。`
      };
    },
    FSI: () => {
      const p = pick1([{fr:4,sr:250,f:1},{fr:10,sr:400,f:2},{fr:16,sr:250,f:2},{fr:9,sr:1000,f:3},{fr:20,sr:800,f:4},{fr:25,sr:1000,f:5}]);
      return {
        tag: "FSI 綜合傷害指數",
        q: `已知 FR＝${p.fr.toFixed(2)}、SR＝${p.sr.toLocaleString()}，依 FSI＝√(FR×SR÷1,000)，FSI 為何？`,
        ...buildCalcOpts(p.f.toFixed(2), [(p.f*p.f).toFixed(2), (p.f*10).toFixed(2), (p.f*0.5).toFixed(2), (p.f+1).toFixed(2)]),
        note: `FSI＝√(${p.fr}×${p.sr}÷1,000)＝√${p.fr*p.sr/1000}＝<strong>${p.f.toFixed(2)}</strong>。`
      };
    },
    HOURS: () => {
      const emp = pick1([150, 200, 250, 300]), d = pick1([20, 22]), ot = pick1([500, 800, 1200]), lv = pick1([200, 400, 600]);
      const base = emp * d * 8, tot = base + ot - lv;
      return {
        tag: "總經歷工時計算",
        q: `某月平均員工 ${emp} 人、工作 ${d} 天、每日 8 小時；全廠加班 ${ot} 小時，請假未出勤共 ${lv} 小時。總經歷工時為何？`,
        ...buildCalcOpts(`${tot.toLocaleString()} 小時`, [`${base.toLocaleString()} 小時`, `${(base+ot+lv).toLocaleString()} 小時`, `${(base-ot+lv).toLocaleString()} 小時`, `${(base-lv).toLocaleString()} 小時`]),
        note: `正常工時 ${emp}×${d}×8＝${base.toLocaleString()}，加加班 ${ot}、扣請假 ${lv} → <strong>${tot.toLocaleString()} 小時</strong>。`
      };
    },
    FIRSTAID: () => {
      const s1 = rInt(55, 210), s2 = rInt(15, 125);
      const r1 = Math.ceil(s1 / 50), r2 = Math.ceil(s2 / 50);
      return {
        tag: "急救人員配置計算",
        q: `某廠兩班輪班，早班 ${s1} 人、晚班 ${s2} 人。依《勞工健康保護規則》第 9 條，各班至少應置幾名急救人員？`,
        ...buildCalcOpts(`早班${r1}人、晚班${r2}人`, [`早班${Math.floor(s1/50)}人、晚班${Math.floor(s2/50)}人`, `早班${r1}人、晚班${s2<50?0:r2-1}人`, `早班${r1+1}人、晚班${r2+1}人`, `兩班共用${Math.ceil((s1+s2)/100)}人`]),
        note: `各輪班獨立無條件進位（每50人1人）：早班 ⌈${s1}/50⌉＝<strong>${r1}人</strong>；晚班 ⌈${s2}/50⌉＝<strong>${r2}人</strong>。`
      };
    },
    TRAIN: () => {
      const pool = shuffle(["操作生產性機械設備", "處置使用危害性化學品", "從事電焊熔接作業", "從事營造修繕作業"]);
      const n = pick1([1, 2, 3]), chosen = pool.slice(0, n), tot = 3 + n * 3;
      return {
        tag: "新進訓練時數疊加",
        q: `新僱勞工工作同時涵蓋「${chosen.join("」、「")}」，依法一般安全衛生教育訓練合計至少須滿幾小時？`,
        ...buildCalcOpts(`${tot} 小時`, ["3 小時", `${tot-3} 小時`, `${tot+3} 小時`, `${tot+6} 小時`]),
        note: `基本 3 小時 ＋ ${n} 項特定作業各增 3 小時 ＝ 3 + (${n}×3) ＝ <strong>${tot} 小時</strong>。`
      };
    }
  };
  calcState.current = (t === "ALL" ? pick1(Object.values(gens)) : gens[t])();
  calcState.answered = null;
  renderCalcQ();
}

function renderCalcQ() {
  const q = calcState.current;
  const pct = calcState.total > 0 ? Math.round((calcState.correct / calcState.total) * 100) : 0;
  document.getElementById("calcStatLbl").textContent = `${calcState.correct}/${calcState.total}（${pct}%）`;

  let html = `<span class="badge b-topic">${escapeHtml(q.tag)}</span><span class="badge b-new">隨機數值</span>`;
  html += `<div class="q-stem">${escapeHtml(q.q)}</div><div class="opt-list">`;
  ["A","B","C","D"].forEach(k => {
    let cls = "";
    if (calcState.answered) {
      if (k === q.ans) cls = "correct";
      else if (k === calcState.answered && k !== q.ans) cls = "wrong";
    }
    html += `<button class="opt-btn ${cls}" onclick="answerCalcQ('${k}')" ${calcState.answered ? "disabled" : ""}>
      <span class="opt-key">${k}</span><span>${escapeHtml(q[k])}</span>
    </button>`;
  });
  html += `</div>`;
  if (calcState.answered) {
    const ok = calcState.answered === q.ans;
    html += `<div class="explain-panel ${ok ? "ok" : "err"}">
      <div><strong>${ok ? "計算正確！" : "計算錯誤！"}</strong> 正解：${q.ans}（${escapeHtml(q[q.ans])}）</div>
      <div style="margin-top:6px;">${q.note}</div>
    </div>`;
  }
  html += `<div style="margin-top:14px;"><button class="btn btn-primary btn-block" onclick="nextCalcQ()">刷新下一題新數值</button></div>`;
  document.getElementById("calcBody").innerHTML = html;
}

function answerCalcQ(k) {
  calcState.answered = k;
  calcState.total++;
  if (k === calcState.current.ans) calcState.correct++;
  renderCalcQ();
}

/* ==================== PWA Service Worker 與安裝提示 ==================== */
function setupPWA() {
  const updateNet = () => {
    const el = document.getElementById("netStatusPill");
    el.textContent = navigator.onLine ? "離線就緒" : "目前離線中";
  };
  window.addEventListener("online", updateNet);
  window.addEventListener("offline", updateNet);
  updateNet();

  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  }

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    document.getElementById("installPwaBtn").classList.remove("hidden");
  });
}

async function triggerInstallPWA() {
  if (!deferredInstallPrompt) return;
  deferredInstallPrompt.prompt();
  await deferredInstallPrompt.userChoice;
  deferredInstallPrompt = null;
  document.getElementById("installPwaBtn").classList.add("hidden");
}

/* ==================== App 啟動入口 ==================== */
async function bootstrap() {
  try {
    db = await openDB();
    await seedDefaultDeckIfNeeded();
    await loadAllForActiveDeck();
    setupPWA();
    switchTab("home");
  } catch (err) {
    console.error(err);
    document.getElementById("headerDeckName").textContent = "初始化失敗：" + err.message;
  }
}

document.addEventListener("DOMContentLoaded", bootstrap);
