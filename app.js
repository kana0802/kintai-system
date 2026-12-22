/**
 * 勤怠打刻アプリ（タブレット側 / RC-S300 を WebUSB で制御）
 *
 * 操作の流れ:
 *   1. 画面を開くと PASORI RC-S300 に WebUSB で自動接続（初回だけ「リーダーに接続」で許可）
 *   2. ユーザーが【出勤】または【退勤】ボタンを押す（種別が決まる）
 *   3. カードをかざすと、その種別＋IDm を GAS へ送信し記録
 *   4. 結果を表示 → 自動で最初のボタン選択画面に戻る
 *
 * RC-S300 のコマンド列は動作実績のある実装を参照:
 *   https://github.com/con3code/pasorich (Scratch3 拡張 scratch3_pasorich/index.js)
 *   https://sakura-system.com/ (RC-S300 コマンド解説シリーズ)
 */

const SONY_VENDOR_ID = 0x054c; // Sony

let device = null;
let epIn = 0, epOut = 0;
let seq = 0;
let polling = false;
let lastIdm = '';           // 直近に検出したIDm（連続検出の抑制用）
let lastSeenAt = 0;         // 直近にカードを検出した時刻
const RETAP_RESET_MS = 2500; // カードが離れて再度読めるまでの間隔

// ---- デバッグ表示 ----------------------------------------------------
// タブレットでは開発者ツールが使えないため、リーダーからの生の応答を
// 画面下部のログに出せるようにする（原因調査用。通常運用ではOFF）
let debugMode = false;
let lastDebugHexF = '';     // FeliCa応答: 同じ内容を連続表示しないための直前値
let lastDebugHexA = '';     // MIFARE応答: 同上

// ---- 画面の状態 -------------------------------------------------------
// 'idle'    … 出勤/退勤ボタンの選択待ち
// 'armed'   … 種別を選び、カードをかざす待ち
// 'result'  … 打刻結果の表示中
// 'enroll'  … 社員証の登録で、カードをかざす待ち
// 'histArm' … 打刻履歴を見るために、カードをかざす待ち
// 'history' … 打刻履歴の表示中
let uiState = 'idle';
let selectedType = '';      // '出勤' | '退勤'
let armTimer = null;        // かざし待ちの自動キャンセル用タイマー
let countTimer = null;      // 残り秒数カウントダウン
const ARM_TIMEOUT_SEC = 30; // ボタンを押してからカード待ちの制限時間
const SEND_TIMEOUT_SEC = 20; // GASからの応答を待つ制限時間（無応答で固まるのを防ぐ）

// 履歴を開いたまま放置したときに自動で閉じるまでの秒数。
// タブレットは共用なので、他人が来たときに前の人の勤怠が残っていない状態にする。
const HISTORY_HOLD_SEC = 60;

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 画面(index.html)が古いキャッシュのままでも落ちないようにするための入れ物。
// 後から追加した入力欄（職員番号・合言葉）は、古い画面には存在しないため
// そのまま触ると例外になり、以降の処理がすべて止まってしまう。
const elVal     = (id) => { const el = $(id); return el ? el.value : ''; };
const setElVal  = (id, v) => { const el = $(id); if (el) el.value = v; };
const setElText = (id, v) => { const el = $(id); if (el) el.textContent = v; };
const setElDisp = (id, v) => { const el = $(id); if (el) el.style.display = v; };
const onEl      = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };

// 打刻できたときに画面へ出す（そして読み上げる）ひとこと。打刻種別ごとに変える。
const GREETINGS = {
  '出勤': '本日もよろしくお願いします',
  '退勤': 'お疲れさまでした',
};
// 完了音（約0.4秒）と重ならないよう、これだけ置いてから読み上げる
const SPEAK_DELAY_MS = 500;
const hex2 = (v) => ('0' + (v & 0xff).toString(16).toUpperCase()).slice(-2);

// ---- 設定（GAS URL / 合言葉） ----------------------------------------
function getGasUrl() { return localStorage.getItem('gasUrl') || ''; }
function setGasUrl(u) { localStorage.setItem('gasUrl', u); }
// 合言葉。GASで setupToken() を実行して発行した文字列を入れる。
// GAS側が未設定のうちは空欄のままでも動く。
function getGasToken() { return localStorage.getItem('gasToken') || ''; }
function setGasToken(t) { localStorage.setItem('gasToken', t); }

// ---- 時計表示 --------------------------------------------------------
function tickClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  $('clock').textContent = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
setInterval(tickClock, 1000); tickClock();

// ---- ログ ------------------------------------------------------------
function log(msg) {
  const d = new Date();
  const t = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}`;
  const el = document.createElement('div');
  el.textContent = `${t}  ${msg}`;
  $('log').prepend(el);
  while ($('log').childElementCount > 30) $('log').lastChild.remove();
}

// ==== 音（打刻者に「今どの段階か」を耳で知らせる） =====================
//
// 音声ファイルは持たず、その場で音を合成する（追加ファイル不要・オフラインでも鳴る）。
// ブラウザは「利用者が操作する前」には音を出せない決まりなので、
// 出勤/退勤ボタンや接続ボタンを押した時点で鳴らせる状態にする（unlockAudio）。
//
//   出勤/退勤を押す … コッ、コッ…（ここから鳴りはじめる）
//   カード読取       … ピッ（読めた合図。くり返し音は続く）
//   記録が終わる     … 結果の音を鳴らして、くり返し音を止める
//
// つまり「音が鳴っている間は待つ」「音が止まったら終わり」で判断できる。
//
// 音の作り方について（タブレットで大きく聞こえるようにするための工夫）:
//   1. 低音を使わない
//      小さなスピーカーは低い音をほとんど鳴らせない。
//   2. 高さを 1500〜3000Hz にそろえる
//      人の耳はこのあたりが最も敏感で、同じ音量でもいちばん大きく聞こえる。
//      タブレットのスピーカーもこの範囲がよく鳴る。
//   3. 矩形波（square）を使う
//      倍音を多く含むので、同じ音量でも通る音になる。
//   4. コンプレッサーを通してから増幅する
//      音の大きい部分だけ自動で抑えてくれるので、
//      全体を持ち上げても音が割れない。これがいちばん効く。

let audioCtx = null;
let audioBus = null;    // 各音の入り口（コンプレッサー）
let waitingTimer = null;

// コンプレッサーを通したあとに全体を何倍にするか。
// 音が割れる寸前まで上げてある。これ以上は歪みが目立つ。
const MASTER_MAKEUP = 1.8;

// 音量の段階。ボタンを押すたびにこの順で切り替わる。
const VOL_STEPS = [
  { label: '🔇 音なし', gain: 0 },
  { label: '🔈 音 小', gain: 0.35 },
  { label: '🔊 音 中', gain: 0.65 },
  { label: '📢 音 大', gain: 1.0 },
];
const VOL_DEFAULT = 3; // 既定は「大」

/** 現在の音量段階（0=音なし 〜 3=大） */
function soundLevel() {
  const raw = localStorage.getItem('soundLevel');
  // 以前の ON/OFF だけの設定から引き継ぐ
  if (raw === null) return (localStorage.getItem('soundOff') === '1') ? 0 : VOL_DEFAULT;
  const n = parseInt(raw, 10);
  return (n >= 0 && n < VOL_STEPS.length) ? n : VOL_DEFAULT;
}
function setSoundLevel(n) { localStorage.setItem('soundLevel', String(n)); }
function soundEnabled() { return soundLevel() > 0; }
/** 音量のかけ算係数 */
function volGain() { return VOL_STEPS[soundLevel()].gain; }

/** 音を鳴らせる状態にする（利用者の操作の中から呼ぶこと） */
function unlockAudio() {
  try {
    if (!audioCtx) {
      const Ctx = window.AudioContext || window['webkitAudioContext'];
      if (!Ctx) return;               // 非対応の端末では音なしで動く
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    if (!audioBus) audioBus = buildAudioBus();
  } catch (e) { audioCtx = null; audioBus = null; }
}

/**
 * 音の通り道を作る:  各音 → コンプレッサー → 増幅 → スピーカー
 *
 * コンプレッサーが大きすぎる部分だけ自動的に抑えてくれるので、
 * そのあとで全体を持ち上げても音が割れない。
 * 単純に音量を上げるより、はっきり大きく聞こえる。
 */
function buildAudioBus() {
  if (!audioCtx.createDynamicsCompressor) return audioCtx.destination; // 非対応ならそのまま鳴らす
  const comp = audioCtx.createDynamicsCompressor();
  comp.threshold.value = -22;  // この大きさを超えた分を抑える
  comp.knee.value = 6;
  comp.ratio.value = 12;
  comp.attack.value = 0.003;
  comp.release.value = 0.15;

  const makeup = audioCtx.createGain();
  makeup.gain.value = MASTER_MAKEUP;

  comp.connect(makeup);
  makeup.connect(audioCtx.destination);
  return comp;
}

/**
 * 単音を鳴らす。
 * delay 秒あとに freq ヘルツの音を dur 秒鳴らす。
 * 音の出だしと終わりを滑らかにしないと「プツッ」というノイズが入るため、
 * 音量を短時間で上げ下げしている。
 */
function tone(freq, dur, delay, gain) {
  if (!audioCtx || !audioBus || !soundEnabled()) return;
  try {
    const peak = ((gain === undefined) ? 0.9 : gain) * volGain();
    if (peak <= 0) return;

    const t0 = audioCtx.currentTime + (delay || 0);
    const osc = audioCtx.createOscillator();
    const amp = audioCtx.createGain();
    osc.type = 'square';  // 矩形波。小さなスピーカーでも聞き取りやすい
    osc.frequency.value = freq;
    amp.gain.setValueAtTime(0.0001, t0);
    amp.gain.exponentialRampToValueAtTime(peak, t0 + 0.006);
    amp.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(amp); amp.connect(audioBus);
    osc.start(t0);
    osc.stop(t0 + dur + 0.03);
  } catch (e) { /* 音が出せなくても打刻は続行する */ }
}

// ---- 読み上げ（打刻後のひとことを声で伝える） ------------------------
//
// ブラウザの読み上げ機能を使うので、音声ファイルは要らない。
// ただし実際に声が出るかは端末しだい（日本語の読み上げデータが入っていること）。
// 使えない端末では黙って何もしない。画面には文字が出るので支障はない。

let jaVoice = null;      // 日本語の声（見つからなければ端末の既定にまかせる）
let lastCancelAt = 0;    // 直前に読み上げを止めた時刻

// 読み上げを止めた直後は、Chromeが次の読み上げを取りこぼす。
// この時間だけ間を空けてから読み上げると確実に声が出る。
const SPEAK_AFTER_CANCEL_MS = 150;

function pickVoice() {
  try {
    const list = window.speechSynthesis.getVoices() || [];
    jaVoice = list.filter(v => /^ja/i.test(v.lang))[0] || null;
  } catch (e) { jaVoice = null; }
}

// 声の一覧は少し遅れて用意されることがあるため、届いた時点で選び直す
if (window.speechSynthesis) {
  pickVoice();
  window.speechSynthesis.onvoiceschanged = pickVoice;
}

/**
 * 文字を読み上げる。
 *
 * 注意: ここで speechSynthesis.cancel() を呼んではいけない。
 * Chrome には cancel() の直後の speak() が無視される不具合があり、
 * 「何も言わない」状態になる。前の読み上げを止めるのは stopSpeaking() の役目。
 */
function speak(text) {
  if (!text || !soundEnabled()) return;
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
    log('読み上げ: この端末は読み上げ機能に対応していません');
    return;
  }
  try {
    const synth = window.speechSynthesis;
    if (synth.paused) synth.resume(); // 一時停止したまま止まっていることがある

    const u = new window.SpeechSynthesisUtterance(text);
    u.lang = 'ja-JP';
    if (jaVoice) u.voice = jaVoice;
    u.rate = 1.0;
    u.pitch = 1.0;
    u.volume = 1.0;
    // 実際に声が出たかどうかを画面のログで分かるようにする（原因調査用）
    u.onstart = () => log('読み上げ: 開始「' + text + '」');
    u.onend   = () => log('読み上げ: 終了');
    u.onerror = (e) => log('読み上げ: 失敗（' + ((e && e.error) ? e.error : '原因不明') + '）');

    // 止めた直後だと取りこぼされるので、そのときだけ少し間を置いてから読み上げる
    const since = Date.now() - lastCancelAt;
    if (since < SPEAK_AFTER_CANCEL_MS) {
      setTimeout(() => { try { synth.speak(u); } catch (err) {} }, SPEAK_AFTER_CANCEL_MS - since);
    } else {
      synth.speak(u);
    }
  } catch (e) {
    log('読み上げ: 失敗（' + e.message + '）');
  }
}

/** 読み上げの利用状況を調べて画面のログに出す（声が出ないときの原因調査用） */
function reportSpeechStatus() {
  if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
    log('読み上げ調査: この端末は読み上げ機能に対応していません');
    return;
  }
  let list = [];
  try { list = window.speechSynthesis.getVoices() || []; } catch (e) {}
  const ja = list.filter(v => /^ja/i.test(v.lang));
  log('読み上げ調査: 使える声 ' + list.length + '種類 / うち日本語 ' + ja.length + '種類');
  if (ja.length) log('読み上げ調査: 日本語の声「' + ja[0].name + '」を使います');
  else if (list.length) log('読み上げ調査: 日本語の声がありません（端末の「テキスト読み上げ」設定を確認）');
  else log('読み上げ調査: 声が1つも見つかりません（端末に読み上げエンジンが無い可能性）');
}

/** 読み上げを止める（次の人の操作が始まったとき） */
function stopSpeaking() {
  try {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    lastCancelAt = Date.now();
  } catch (e) {}
}

/** カードを読めた合図（いちばんよく通る高さ） */
function beepRead() { tone(2600, 0.11, 0, 1.0); }

/**
 * 待っている間ずっと鳴らす。
 * 出勤/退勤を押した時点から鳴りはじめ、記録が終わったら stopWaiting() で止める。
 * ずっと聞くことになるので、合図の音より少し控えめにする。
 */
function startWaiting() {
  stopWaiting();
  if (!audioCtx || !soundEnabled()) return;
  const tick = () => tone(1500, 0.08, 0, 0.62);
  tick();
  waitingTimer = setInterval(tick, 700);
}

function stopWaiting() {
  if (waitingTimer) { clearInterval(waitingTimer); waitingTimer = null; }
}

/** 打刻できた（上がる2音） */
function beepOk() { tone(2000, 0.13, 0, 1.0); tone(2800, 0.28, 0.14, 1.0); }

/** 連続打刻でスキップした（同じ高さで2回） */
function beepSkip() { tone(1800, 0.12, 0, 0.9); tone(1800, 0.12, 0.18, 0.9); }

/**
 * エラー（打刻できなかった）＝ 警告音。
 *
 * 2つの高さを息つぎなしで交互にくり返す、サイレン型の警告音。
 * 救急車や医療機器のアラームと同じ作りで、「異常」だと直感的に伝わる。
 *
 * 2音の高さの比を約1.41倍（増四度）にしてあるのがポイント。
 * この組み合わせは不安定に響き、人が落ち着かない音として警報によく使われる。
 * 打刻できていないのに気づかず立ち去るのが一番困るため、
 * 他の音（一瞬で終わる短い音）とは明らかに違う、長く鳴り続ける音にしている。
 */
// 他の音（1500〜2800Hz）よりはっきり低くして、ブザーに近い重い響きにしてある。
// ただし 600Hz を下回るとタブレットのスピーカーが鳴らしきれず、
// せっかくの警告が聞こえにくくなるため、そこは下限とする。
const NG_HI = 880;       // 高いほう
const NG_LO = 622;       // 低いほう（880 ÷ 622 ≒ 1.41 の関係）
const NG_STEP = 0.13;    // 1音の長さ（秒）
const NG_COUNT = 10;     // 交互に鳴らす回数（全体で約1.3秒）

function beepNg() {
  for (let i = 0; i < NG_COUNT; i++) {
    // 音と音のあいだにわずかな切れ目を作る（続けて鳴らすと「プツッ」と鳴るため）
    tone(i % 2 === 0 ? NG_HI : NG_LO, NG_STEP * 0.92, i * NG_STEP, 1.0);
  }
}

// ==== 画面遷移 =========================================================

/** ①出勤/退勤の選択画面に戻す */
function toIdle() {
  clearArmTimers();
  closeHistory();  // 前の人の勤怠を画面に残さない
  stopWaiting();   // どの経路で戻ってきても記録中の音を残さない
  uiState = 'idle';
  selectedType = '';
  lastIdm = '';
  $('status').textContent = '打刻の種類を選んでください';
  $('choose').style.display = 'flex';
  setElDisp('subActions', 'flex');
  $('armed').style.display  = 'none';
  $('panel').style.display  = 'none';
  $('panel').classList.remove('flash-ok', 'flash-ng');
  setElText('rMsg', ''); // 前の人へのひとことが残らないようにする
}

/** ②種別を選んで「カードをかざしてください」画面へ */
function toArmed(type) {
  if (!device || !polling) { alertReaderNotReady(); return; }
  unlockAudio();   // ボタンを押した「今」なら音を鳴らせる状態にできる
  stopSpeaking();  // 前の人へのひとことが残っていれば止める
  clearArmTimers();
  uiState = 'armed';
  selectedType = type;
  lastIdm = ''; // 直前の読み取りを引きずらない

  $('status').textContent = '';
  $('choose').style.display = 'none';
  setElDisp('subActions', 'none');
  $('panel').style.display  = 'none';
  $('armed').style.display  = 'flex';

  const badge = $('armedBadge');
  badge.textContent = type;
  badge.className = 'badge ' + (type === '出勤' ? 'in' : 'out');

  // ボタンを押した時点から音を鳴らしはじめる。
  // 記録が終わる（showResult）か、時間切れ・キャンセルで戻るまで鳴り続ける。
  startWaiting();

  // 制限時間のカウントダウン（無操作なら自動でidleに戻す）
  let remain = ARM_TIMEOUT_SEC;
  $('count').textContent = `（${remain}秒以内にかざしてください）`;
  countTimer = setInterval(() => {
    remain--;
    $('count').textContent = remain > 0 ? `（${remain}秒以内にかざしてください）` : '';
  }, 1000);
  armTimer = setTimeout(() => { log('時間切れのため選択に戻ります'); toIdle(); }, ARM_TIMEOUT_SEC * 1000);
}

function clearArmTimers() {
  if (armTimer)  { clearTimeout(armTimer);  armTimer = null; }
  if (countTimer){ clearInterval(countTimer); countTimer = null; }
}

/** ③結果を表示 → 一定時間後にidleへ */
function showResult(data) {
  clearArmTimers();
  stopWaiting(); // 応答が返ったので「記録中」の音を止める
  uiState = 'result';
  $('choose').style.display = 'none';
  setElDisp('subActions', 'none');
  $('armed').style.display  = 'none';
  const panel = $('panel');
  panel.style.display = 'block';

  if (data.ok && !data.duplicated) {
    const type = data.type || selectedType || '';
    // 未送信でも打刻はできている扱い。見た目と音は通常の打刻と同じにする。
    $('status').textContent = data.queued ? '打刻しました（未送信）' : '打刻しました';
    $('rName').textContent = data.name || (data.queued ? '打刻を受け付けました' : '（未登録カード）');
    $('rType').textContent = type;
    $('rTime').textContent = data.time || '';
    // 打刻できたときだけ、出勤/退勤に応じたひとことを出す
    const greeting = GREETINGS[type] || '';
    setElText('rMsg', greeting);
    panel.classList.remove('flash-ng'); panel.classList.add('flash-ok');
    beepOk();
    // 完了音と重ならないよう、少し置いてから読み上げる
    if (greeting) setTimeout(() => speak(greeting), SPEAK_DELAY_MS);
  } else if (data.ok && data.duplicated) {
    $('status').textContent = '連続打刻のためスキップ';
    $('rName').textContent = data.name || '';
    $('rType').textContent = ''; $('rTime').textContent = '';
    setElText('rMsg', '');
    panel.classList.remove('flash-ok'); panel.classList.add('flash-ng');
    beepSkip();
  } else {
    $('status').textContent = 'エラー';
    $('rName').textContent = data.message || '不明なエラー';
    $('rType').textContent = ''; $('rTime').textContent = '';
    setElText('rMsg', '');
    panel.classList.remove('flash-ok'); panel.classList.add('flash-ng');
    beepNg();
  }

  setTimeout(toIdle, 3500);
}

// ==== USB 送受信（RC-S300 CCID風フレーム） ============================
async function send(data) {
  const payload = new Uint8Array(data);
  const len = payload.length;
  const pkt = new Uint8Array(10 + len);
  pkt[0] = 0x6b;               // メッセージ種別
  pkt[1] = len & 0xff;         // データ長（4バイト リトルエンディアン）
  pkt[2] = (len >> 8) & 0xff;
  pkt[3] = (len >> 16) & 0xff;
  pkt[4] = (len >> 24) & 0xff;
  pkt[5] = 0x00;               // スロット番号
  pkt[6] = (++seq) & 0xff;     // シーケンス番号
  if (len) pkt.set(payload, 10);
  await device.transferOut(epOut, pkt);
  await sleep(20);
}

async function receive(maxLen = 512) {
  const res = await device.transferIn(epIn, maxLen);
  const d = res.data;
  if (!d) return new Uint8Array(0);
  // .buffer だけを渡すと「確保した器のサイズ」になってしまうため、
  // 実際に届いたバイト数(byteLength)だけを切り出す。
  return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
}

/** バイト列を "12 34 AB" 形式にする（デバッグ表示用） */
function toHexString(bytes) {
  return Array.from(bytes).map(hex2).join(' ');
}

/**
 * 応答の中から指定タグの中身を取り出す。
 *
 * RC-S300 の応答は、先頭10バイトの通信ヘッダの後ろに
 *   [タグ][長さ][中身...][タグ][長さ][中身...]
 * という並び（TLV形式）が続く。例:
 *   C0 03 00 90 00 / 92 01 00 / 96 02 00 00 / 97 14 (カードからの応答20バイト)
 * カードからの応答は タグ 0x97 に入っている。
 */
function findTlv(res, tag) {
  let i = 10; // 通信ヘッダ10バイトの後ろから並びが始まる
  while (i + 2 <= res.length) {
    const t = res[i];
    const len = res[i + 1];
    const start = i + 2;
    if (start + len > res.length) break; // 長さが合わない＝解釈できないので終了
    if (t === tag) return res.slice(start, start + len);
    i = start + len;
  }
  return null;
}

/** デバッグ用: カードからの応答部分（タグ0x97の中身）を取り出す */
function getCardResponse(res) {
  return findTlv(res, 0x97);
}

/**
 * FeliCa Polling の応答から IDm を取り出す。
 *
 * カードからの応答（タグ0x97の中身）は次の形:
 *   [長さ][応答コード 0x01][IDm 8バイト][PMm 8バイト](+[システムコード 2バイト])
 * カードが無い場合はこの中身が空、または応答コードが 0x01 にならない。
 */
function extractIdm(res) {
  const card = getCardResponse(res);
  if (!card || card.length < 10 || card[1] !== 0x01) return null;

  let idm = '';
  for (let j = 2; j < 10; j++) idm += hex2(card[j]);
  if (/^0+$/.test(idm)) return null; // 全ゼロは無効なIDm
  return idm;
}

/**
 * MIFARE (Type A) の GET UID 応答から UID を取り出す。
 *
 * GET UID コマンド(FF CA 00 00)の応答は末尾が成功ステータス 90 00 で、
 * その直前に UID（4バイトまたは7バイト）が入る:
 *   [...通信ヘッダ...][UID 4 or 7バイト][90 00]
 * カードが無い / 失敗のときは 90 00 で終わらない（63 00 等になる）。
 */
function extractUidA(res) {
  if (res.length < 4) return null;
  // 末尾が 90 00（成功）でなければUIDは取れていない
  if (res[res.length - 2] !== 0x90 || res[res.length - 1] !== 0x00) return null;

  // 90 00 の手前にあるデータ部を取り出す。通信ヘッダ(先頭10バイト)は除く。
  const body = res.slice(10, res.length - 2);
  if (body.length < 4 || body.length > 10) return null; // UIDは通常4 or 7バイト

  let uid = '';
  for (let j = 0; j < body.length; j++) uid += hex2(body[j]);
  if (/^0+$/.test(uid)) return null;
  return uid;
}

// ---- リーダー制御コマンド（共通） ------------------------------------
const CMD_END_SESSION   = [0xff, 0x50, 0x00, 0x00, 0x02, 0x82, 0x00, 0x00];
const CMD_START_SESSION = [0xff, 0x50, 0x00, 0x00, 0x02, 0x81, 0x00, 0x00];
const CMD_RF_OFF        = [0xff, 0x50, 0x00, 0x00, 0x02, 0x83, 0x00, 0x00];
const CMD_RF_ON         = [0xff, 0x50, 0x00, 0x00, 0x02, 0x84, 0x00, 0x00];

// ---- FeliCa（Type F）を1回読む --------------------------------------
async function readOnceFelica() {
  await send(CMD_END_SESSION);   await receive();
  await send(CMD_START_SESSION); await receive();
  await send(CMD_RF_OFF);        await receive();
  await send(CMD_RF_ON);         await receive();
  await send([0xff, 0x50, 0x00, 0x02, 0x04, 0x8f, 0x02, 0x03, 0x00, 0x00]); await receive(); // protocol type F

  // FeliCa Polling（システムコード FFFF / リクエストコード 01）
  await send([0xff, 0x50, 0x00, 0x01, 0x00, 0x00, 0x11, 0x5f, 0x46, 0x04,
              0xa0, 0x86, 0x01, 0x00, 0x95, 0x82, 0x00, 0x06, 0x06, 0x00,
              0xff, 0xff, 0x01, 0x00, 0x00, 0x00, 0x00]);
  const res = await receive();

  await send(CMD_END_SESSION); await receive();
  return res;
}

// ---- MIFARE（Type A）を1回読む --------------------------------------
async function readOnceTypeA() {
  await send(CMD_END_SESSION);   await receive();
  await send(CMD_START_SESSION); await receive();
  await send(CMD_RF_OFF);        await receive();
  await send(CMD_RF_ON);         await receive();
  await send([0xff, 0x50, 0x00, 0x02, 0x04, 0x8f, 0x02, 0x00, 0x03, 0x00]); await receive(); // protocol type A

  // GET UID（PC/SC標準）: FF CA 00 00 00
  await send([0xff, 0xca, 0x00, 0x00, 0x00]);
  const res = await receive();

  await send(CMD_END_SESSION); await receive();
  return res;
}

// ---- 1回分のポーリング（FeliCa→ダメならMIFARE） ---------------------
async function readOnce() {
  // ① まず FeliCa（Suica等）を試す
  const resF = await readOnceFelica();
  const idm = extractIdm(resF);

  if (debugMode) {
    const keyF = toHexString(resF.slice(10));
    if (keyF !== lastDebugHexF) {
      lastDebugHexF = keyF;
      const card = getCardResponse(resF);
      log(`F応答${resF.length}B: ${keyF}`);
      if (card && card.length > 0) log(`→ FeliCaカード応答${card.length}B: ${toHexString(card)}`);
      log(idm ? `→ FeliCa IDm = ${idm}` : '→ FeliCaでは読めず（MIFAREを試します）');
    }
  }
  if (idm) return { type: 'F', id: idm };

  // ② FeliCaで読めなければ MIFARE（Type A）を試す
  const resA = await readOnceTypeA();
  const uid = extractUidA(resA);

  if (debugMode) {
    const keyA = toHexString(resA.slice(10));
    if (keyA !== lastDebugHexA) {
      lastDebugHexA = keyA;
      log(`A応答${resA.length}B: ${keyA}`);
      log(uid ? `→ MIFARE UID = ${uid}` : '→ MIFAREでも読めず（末尾が90 00でない＝UID未取得）');
    }
  }
  if (uid) return { type: 'A', id: uid };

  return null;
}

// ---- ポーリングループ ------------------------------------------------
// 開き直したあとに古いループが動き続けないよう、ループごとに番号を振る
let pollGen = 0;

async function pollLoop() {
  const gen = ++pollGen;
  let errors = 0;
  while (polling && device && gen === pollGen) {
    let card;
    try {
      card = await withTimeout(readOnce(), READ_TIMEOUT_MS); // { type:'F'|'A', id } または null
      errors = 0;
    } catch (err) {
      if (gen !== pollGen) return;
      // 抜かれた場合は disconnect イベントの側で片付くので、ここでは何もしない
      if (!device) return;
      if (err.message === 'TIMEOUT') { recoverReader('応答がありません'); return; }
      errors++;
      log('読取エラー: ' + err.message);
      if (errors >= MAX_READ_ERRORS) { recoverReader('読み取りエラーが続きました'); return; }
      await sleep(500);
      continue;
    }
    if (gen !== pollGen) return;
    try {
      const now = Date.now();
      if (card) {
        // 同じカードが載りっぱなしの間は1回だけ処理する
        const isNew = (card.id !== lastIdm) || (now - lastSeenAt > RETAP_RESET_MS);
        lastSeenAt = now;
        if (isNew) {
          lastIdm = card.id;
          await onCardDetected(card.id);
        }
      } else {
        // カードが離れたら状態リセット（同じカードの再タッチを許可）
        if (now - lastSeenAt > RETAP_RESET_MS) lastIdm = '';
      }
    } catch (err) {
      log('処理エラー: ' + err.message);
      await sleep(500);
    }
    await sleep(400);
  }
}

// ==== 未送信の打刻（通信が切れている間の打刻を溜めて、つながったら送る）====
//
// タブレットは回線が切れていても画面が開きカードも読める（sw.js がキャッシュを持つ）。
// 送信だけができないので、打刻を端末に溜めて、つながってから「いつ打刻したか」を
// at に載せて送る。打刻した人は普段どおり完了音を聞いて立ち去れる。
//
// 溜まったまま同期されないと勤怠が欠けるので、未送信の件数は画面上部に出し続ける。
// （職員ではなく、管理する人が気づくための表示）

const QUEUE_KEY = 'punchQueue';
const QUEUE_MAX = 500;            // 端末に溜める上限。超えたら古いものから捨てる
const QUEUE_RETRY_MS = 60000;     // 未送信が残っている間、この間隔で送信を試す
const NAME_CACHE_KEY = 'nameByIdm'; // オフラインでも氏名を出せるように控えておく

let flushing = false;
let queueTimer = null;

function loadQueue() {
  try {
    const q = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    return Array.isArray(q) ? q : [];
  } catch (e) { return []; }
}

function saveQueue(q) {
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch (e) {}
  refreshQueueBadge();
}

/** 打刻を端末に溜める */
function enqueuePunch(item) {
  const q = loadQueue();
  q.push(item);
  while (q.length > QUEUE_MAX) q.shift(); // 上限を超えたら古いものから捨てる
  saveQueue(q);
  log(`未送信として保存しました（${q.length}件）`);
  scheduleQueueRetry();
}

/** 未送信の件数を画面上部に出す（0件なら消す） */
function refreshQueueBadge() {
  const el = $('queueBadge');
  if (!el) return;
  const n = loadQueue().length;
  el.textContent = n ? `未送信 ${n}件` : '';
  el.style.display = n ? 'inline-block' : 'none';
}

/** 未送信が残っている間だけ、定期的に送信を試す */
function scheduleQueueRetry() {
  if (queueTimer) return;
  queueTimer = setInterval(() => {
    if (!loadQueue().length) { clearInterval(queueTimer); queueTimer = null; return; }
    flushQueue();
  }, QUEUE_RETRY_MS);
}

/**
 * 溜めた打刻を古いものから順に送る。
 *
 * 通信そのものが失敗したらそこで打ち切る（オフラインのまま残りを試しても無駄なため）。
 * サーバーが受け付けなかった打刻は消さずに残す。勝手に捨てると勤怠が欠けるので、
 * 未送信の件数として見え続けるようにしておく。
 */
async function flushQueue() {
  if (flushing) return;
  const queue = loadQueue();
  if (!queue.length) return;

  flushing = true;
  log(`未送信 ${queue.length}件の送信を試します`);
  let sent = 0;

  try {
    while (true) {
      const q = loadQueue();
      if (!q.length) break;
      const item = q[0];

      const res = await gasRequest({ idm: item.idm, type: item.type, at: item.at });

      if (res.transport === false) {   // まだつながっていない
        log('未送信の送信を中断しました（通信できません）');
        break;
      }

      const rest = loadQueue();
      if (res.ok) {
        // duplicated（すでに届いていた）も送信済みとして扱う
        rest.shift();
        saveQueue(rest);
        sent++;
        if (res.name) rememberName(item.idm, res.name);
      } else {
        // サーバーが受け付けなかった。消さずに末尾へ回して次を試す。
        item.tries = (item.tries || 0) + 1;
        item.error = res.message || '';
        rest.shift();
        rest.push(item);
        saveQueue(rest);
        log('送信できない打刻があります: ' + item.error);
        if (item.tries >= 3) break; // 一巡して直らないなら、いったんやめる
      }
    }
  } finally {
    flushing = false;
    refreshQueueBadge();
    const left = loadQueue().length;
    if (sent) log(`未送信 ${sent}件を送信しました（残り ${left}件）`);
    if (left) scheduleQueueRetry();
  }
}

// ---- 氏名の控え（オフラインでも打刻した人の名前を出すため）-----------

function loadNameCache() {
  try { return JSON.parse(localStorage.getItem(NAME_CACHE_KEY) || '{}') || {}; }
  catch (e) { return {}; }
}

function rememberName(idm, name) {
  if (!idm || !name) return;
  const c = loadNameCache();
  if (c[idm] === name) return;
  c[idm] = name;
  try { localStorage.setItem(NAME_CACHE_KEY, JSON.stringify(c)); } catch (e) {}
}

function knownName(idm) { return loadNameCache()[idm] || ''; }

// ---- GASへの通信（打刻・登録 共通） ----------------------------------
//
// fetch ではなく <script> タグで呼び出す（JSONP）。
// Googleアカウントにログイン中のブラウザだと、GASの応答が組織専用のアドレス
// （script.googleusercontent.com/a/macros/<ドメイン>/echo）へ転送され、
// そこが外部サイトからの読み取りを許可しないため fetch が遮断される。
// <script> タグでの読み込みはこの制限を受けないので、ログイン状態に左右されない。
//
// paramsObj 例: { idm, type } / { action:'register', idm, name, staffId }
let jsonpSeq = 0;

function gasRequest(paramsObj) {
  return new Promise((resolve) => {
    const url = getGasUrl();
    // transport:false は「GASまで届かなかった」印。未送信の打刻を捨てずに残す判断に使う。
    if (!url) { resolve({ ok: false, transport: false, message: 'GASのURLが未設定です（設定から入力）' }); return; }

    const cbName = '__gasCb' + (++jsonpSeq);
    const params = Object.assign({}, paramsObj);
    // 合言葉が設定されていれば一緒に送る（GAS側が未設定なら無視される）
    const token = getGasToken();
    if (token) params.token = token;
    params.callback = cbName;

    const qs = Object.entries(params)
      .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v))
      .join('&');

    const script = document.createElement('script');
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      delete window[cbName];
      if (script.parentNode) script.parentNode.removeChild(script);
      resolve(result);
    };

    // 応答が返らないまま固まるのを防ぐため制限時間を設ける
    const timer = setTimeout(
      () => finish({ ok: false, transport: false, message: `GASから${SEND_TIMEOUT_SEC}秒以内に応答がありません` }),
      SEND_TIMEOUT_SEC * 1000
    );

    window[cbName] = (data) => finish(data);
    script.onerror = () => finish({
      ok: false,
      transport: false,
      message: 'GASへの通信に失敗しました（設定のURLと公開設定を確認してください）',
    });

    script.src = url + '?' + qs;
    document.head.appendChild(script);
  });
}

// ---- カード検出時 ----------------------------------------------------
async function onCardDetected(idm) {
  log('カード検出 IDm=' + idm);

  // 登録モード中なら、そのカードを確認済みの職員番号で登録する
  if (uiState === 'enroll') {
    enrollCapture(idm);
    return;
  }

  // 履歴モード中はそのカードの持ち主の履歴を出す（打刻はしない）
  if (uiState === 'histArm') {
    await openHistory(idm);
    return;
  }

  // 出勤/退勤ボタンが押されていない間はカードを読んでも記録しない
  if (uiState !== 'armed') {
    log('種別未選択のため無視（先に出勤/退勤を押す）');
    return;
  }
  if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) { /* 非対応端末は無視 */ } }
  beepRead(); // 「カードは読めました」の合図。くり返し音はそのまま続く

  // 打刻した時刻はここで押さえる。通信に手間取っても、送信できた時刻ではなく
  // 実際にカードをかざした時刻が記録されるようにするため。
  const punchedAt = new Date().toISOString();

  // カードを読めた時点で「かざし待ち」は完了。
  // GASの応答が遅くても「時間切れ」にならないよう、ここでカウントダウンを止める。
  // （くり返し音は clearArmTimers では止めない。記録が終わるまで鳴らし続ける）
  clearArmTimers();
  $('count').textContent = '';
  $('status').textContent = '記録しています…';
  log('GASへ送信中…');

  const data = await gasRequest({ idm: idm, type: selectedType });
  log('送信結果: ' + JSON.stringify(data));

  // 通信が切れていた場合は、打刻を端末に溜めてから「打刻できた」として扱う。
  // 打刻した人にできることは無いので、その場で警告するより、
  // 未送信の件数を出し続けて管理する人が気づけるようにしている。
  if (data.transport === false) {
    enqueuePunch({ idm: idm, type: selectedType, at: punchedAt });
    showResult({
      ok: true, duplicated: false, queued: true,
      name: knownName(idm), type: selectedType, time: localTimeText(punchedAt),
    });
    return;
  }

  if (data.ok && data.name) rememberName(idm, data.name);
  showResult(data);
  flushQueue(); // つながっているうちに、溜まっている分を送ってしまう
}

/** ISO文字列を画面表示用の 'yyyy-MM-dd HH:mm:ss'（端末の時刻）にする */
function localTimeText(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
         `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---- 社員証の登録（新入職員用） -------------------------------------
//
// 職員番号を入れる → 人事管理システム（職員台帳）の氏名で確かめる → 社員証をかざす → 登録
// 氏名は手で入力させない。打ち間違いや表記ゆれが社員マスタに残らないようにするため。

let enrollStaffId = ''; // 確認が済んだ職員番号
let enrollName = '';    // その人の氏名（台帳のもの）

/** 「社員証を登録」: 職員番号の入力から始める */
function openEnroll() {
  // 番号を入れ終わってからリーダーが使えないと分かるのは二度手間なので、先に確かめる
  if (!device || !polling) { alertReaderNotReady(); return; }
  unlockAudio();
  stopSpeaking();
  clearArmTimers();
  uiState = 'enrollInput'; // 入力中はカードを読んでも何もしない
  enrollStaffId = '';
  enrollName = '';
  $('enrollStaffId').value = '';
  showEnrollFound(null);
  showEnrollMsg('');
  $('enrollDlg').showModal();
  setTimeout(() => $('enrollStaffId').focus(), 50);
}

function showEnrollMsg(text) {
  $('enrollMsg').textContent = text;
  $('enrollMsg').style.display = text ? 'block' : 'none';
}

/** 確認できた人を出す（null で消す）。出ている間だけ「登録」へ進める */
function showEnrollFound(person) {
  $('enrollFound').style.display = person ? 'block' : 'none';
  $('enrollNext').style.display = person ? '' : 'none';
  $('enrollLookup').style.display = person ? 'none' : '';
  if (!person) return;
  $('enrollName').textContent = person.name;
  $('enrollCards').textContent = person.cards > 0
    ? `すでに社員証が ${person.cards} 枚登録されています（もう1枚追加します）`
    : '';
}

/** 職員番号から氏名を引く */
async function enrollLookup() {
  const staffId = $('enrollStaffId').value.trim();
  if (!staffId) { showEnrollMsg('職員番号を入力してください'); return; }
  showEnrollMsg('');
  $('enrollLookup').disabled = true;
  $('enrollLookup').textContent = '確認しています…';

  const data = await gasRequest({ action: 'staffname', staffId: staffId });
  log('氏名の確認: ' + (data.ok ? 'OK' : (data.message || 'NG')));

  $('enrollLookup').disabled = false;
  $('enrollLookup').textContent = '氏名を確認';
  // 確認している間に番号が書き換えられていたら、古い結果は使わない
  if ($('enrollStaffId').value.trim() !== staffId) return;

  if (data.ok) {
    enrollStaffId = staffId;
    enrollName = data.name;
    showEnrollFound(data);
  } else {
    showEnrollMsg(data.message || '確認できませんでした');
  }
}

/** 番号を書き換えたら、確認をやり直してもらう */
function enrollStaffIdChanged() {
  if (!enrollStaffId) return;
  enrollStaffId = '';
  enrollName = '';
  showEnrollFound(null);
}

function enrollCancel() {
  $('enrollDlg').close();
  toIdle();
}

/** 登録モードに入る（カードをかざす待ち） */
function toEnroll() {
  if (!enrollStaffId) return;
  $('enrollDlg').close();
  if (!device || !polling) { alertReaderNotReady(); toIdle(); return; }
  clearArmTimers();
  uiState = 'enroll';
  lastIdm = '';

  $('status').textContent = `登録：${enrollName} さんの社員証をかざしてください`;
  $('choose').style.display = 'none';
  setElDisp('subActions', 'none');
  $('panel').style.display  = 'none';
  $('armed').style.display  = 'flex';

  const badge = $('armedBadge');
  badge.textContent = '登録';
  badge.className = 'badge in';

  startWaiting(); // 登録も「かざし待ち」なので同じように鳴らす

  // 無操作なら自動で選択画面に戻す
  let remain = ARM_TIMEOUT_SEC;
  $('count').textContent = `（${remain}秒以内にかざしてください）`;
  countTimer = setInterval(() => {
    remain--;
    $('count').textContent = remain > 0 ? `（${remain}秒以内にかざしてください）` : '';
  }, 1000);
  armTimer = setTimeout(() => { log('時間切れのため選択に戻ります'); toIdle(); }, ARM_TIMEOUT_SEC * 1000);
}

/** 登録モードでカードを読めたら、そのまま登録する */
async function enrollCapture(idm) {
  clearArmTimers();
  uiState = 'result'; // 登録が終わるまで、次にかざされたカードは読まない
  $('count').textContent = '';
  if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
  beepRead();
  $('status').textContent = '登録しています…';

  const staffId = enrollStaffId;
  const name = enrollName;
  let data = await gasRequest({ action: 'register', idm: idm, staffId: staffId });

  // 別の人で登録済みのカード。退職者のカードを使い回すときに起きるので、聞いてから上書きする
  if (data.needConfirm) {
    stopWaiting();
    const yes = confirm(
      `このカードは「${data.currentName}」さんで登録されています。\n\n` +
      `「${name}」さんのカードとして登録し直しますか？\n` +
      `（${data.currentName} さんはこのカードで打刻できなくなります）`
    );
    if (!yes) {
      showResult({ ok: false, message: '登録を取りやめました' });
      return;
    }
    $('status').textContent = '登録しています…';
    startWaiting();
    data = await gasRequest({ action: 'register', idm: idm, staffId: staffId, overwrite: '1' });
  }
  log('登録結果: ' + (data.ok ? (data.message || 'OK') : (data.message || 'NG')));

  if (!data.ok) {
    showResult({ ok: false, message: data.message || '登録に失敗しました' });
    return;
  }
  rememberName(idm, data.name); // 通信が切れている日も氏名を出せるように
  const label = data.already ? '登録済みです'
    : data.updated ? '登録を切り替えました'
    : '登録完了';
  const note = data.otherCards > 0 ? `（${data.otherCards + 1}枚目のカード）` : '';
  showResult({ ok: true, duplicated: false, name: data.name, type: label, time: 'カードID ' + idm + note });
}

// ---- 打刻履歴（自分のカードをかざして自分の分だけ見る） --------------
//
// カードは持っている本人しか読めないので、それ自体が本人確認になっている。
// （PC打刻は氏名を選ぶだけで本人確認が無いため、そちらには履歴を出していない）
//
// タブレットは共用端末なので、開いたまま放置されないよう自動で閉じる。

let historyIdm = '';   // 表示中の履歴の持ち主（月を切り替えるときに使い回す）
let historyYm = '';    // 表示中の年月 'YYYY-MM'
let histTimer = null;  // 自動で閉じるタイマー
let histCountTimer = null;
let histLoading = false;

/** 履歴モードに入る（カードをかざす待ち） */
function toHistoryArmed() {
  if (!device || !polling) { alertReaderNotReady(); return; }
  unlockAudio();
  stopSpeaking();
  clearArmTimers();
  closeHistory();
  uiState = 'histArm';
  lastIdm = '';

  $('status').textContent = '';
  $('choose').style.display = 'none';
  setElDisp('subActions', 'none');
  $('panel').style.display  = 'none';
  $('armed').style.display  = 'flex';

  const badge = $('armedBadge');
  badge.textContent = '履歴';
  badge.className = 'badge in';

  // 無操作なら自動で選択画面に戻す（打刻のかざし待ちと同じ作り）
  let remain = ARM_TIMEOUT_SEC;
  $('count').textContent = `（${remain}秒以内にかざしてください）`;
  countTimer = setInterval(() => {
    remain--;
    $('count').textContent = remain > 0 ? `（${remain}秒以内にかざしてください）` : '';
  }, 1000);
  armTimer = setTimeout(() => { log('時間切れのため選択に戻ります'); toIdle(); }, ARM_TIMEOUT_SEC * 1000);
}

/** カードを読めたので、その人の今月の履歴を取りに行く */
async function openHistory(idm) {
  clearArmTimers();
  if (navigator.vibrate) { try { navigator.vibrate(80); } catch (e) {} }
  beepRead();
  historyIdm = idm;
  historyYm = '';
  $('count').textContent = '';
  $('status').textContent = '履歴を読み込んでいます…';
  await loadHistory('');
}

/** 指定した月の履歴を取得して表示する（ym が空なら今月） */
async function loadHistory(ym) {
  if (histLoading || !historyIdm) return;
  const idm = historyIdm; // 待っている間に閉じられたかどうかの判定に使う
  histLoading = true;
  setHistNavEnabled(false);

  const data = await gasRequest({ action: 'history', idm: idm, ym: ym || '' });
  histLoading = false;
  log('履歴取得: ' + (data.ok ? (data.label + ' ' + data.count + '件') : JSON.stringify(data)));

  if (historyIdm !== idm) return; // 応答を待つ間に閉じられていたら何も出さない

  if (!data.ok) {
    // 未登録カードなど。打刻の失敗と同じ見た目で知らせて選択画面へ戻す
    closeHistory();
    showResult({ ok: false, message: data.message || '履歴を取得できませんでした' });
    return;
  }
  renderHistory(data);
}

function setHistNavEnabled(on) {
  const p = $('hPrev'), n = $('hNext');
  if (p) p.disabled = !on;
  if (n) n.disabled = !on;
}

function renderHistory(data) {
  uiState = 'history';
  historyYm = data.ym;

  $('status').textContent = '';
  $('choose').style.display = 'none';
  setElDisp('subActions', 'none');
  $('armed').style.display  = 'none';
  $('panel').style.display  = 'none';
  setElDisp('history', 'flex');

  setElText('hWho', (data.name || '（氏名未登録）') + ' さんの打刻履歴');
  setElText('hMonth', data.label || '');
  setElText('hTotal', '合計 ' + (data.totalText || '0分'));
  setElText('hNote', data.note || '');

  const p = $('hPrev'), n = $('hNext');
  if (p) { p.disabled = !data.hasPrev; p.dataset.ym = data.prevYm || ''; }
  if (n) { n.disabled = !data.hasNext; n.dataset.ym = data.nextYm || ''; }

  const body = $('hBody');
  if (!body) return;
  body.innerHTML = '';

  const days = data.days || [];
  if (!days.length) {
    const d = document.createElement('div');
    d.className = 'hist-empty';
    d.textContent = 'この月の打刻はありません';
    body.appendChild(d);
  } else {
    body.appendChild(buildHistoryTable(days));
  }

  startHistoryTimer();
}

function buildHistoryTable(days) {
  const table = document.createElement('table');
  table.className = 'hist';

  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  ['日付', '曜', '出勤', '退勤', '勤務時間', ''].forEach((label) => {
    const th = document.createElement('th');
    th.textContent = label;
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  days.forEach((d) => {
    const tr = document.createElement('tr');
    if (d.wd === '土') tr.className = 'sat';
    if (d.wd === '日') tr.className = 'sun';

    const cells = [
      ['date num', d.date],
      ['', d.wd],
      ['num', d.in || '—'],
      ['num', d.out || '—'],
      ['num', d.time || '—'],
      ['warn', d.warn || ''],
    ];
    cells.forEach(([cls, text]) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      td.textContent = text;
      tr.appendChild(td);
    });
    tbody.appendChild(tr);
  });
  table.appendChild(tbody);
  return table;
}

/** 放置されたら自動で閉じる。月を切り替えるたびに数え直す。 */
function startHistoryTimer() {
  clearHistoryTimers();
  let remain = HISTORY_HOLD_SEC;
  const label = () => setElText('hClose', `閉じる（${remain}秒）`);
  label();
  histCountTimer = setInterval(() => { remain--; if (remain >= 0) label(); }, 1000);
  histTimer = setTimeout(() => { log('履歴を自動で閉じました'); toIdle(); }, HISTORY_HOLD_SEC * 1000);
}

function clearHistoryTimers() {
  if (histTimer) { clearTimeout(histTimer); histTimer = null; }
  if (histCountTimer) { clearInterval(histCountTimer); histCountTimer = null; }
}

/** 履歴の表示を消す（toIdle から呼ばれる。ここから toIdle を呼ばないこと） */
function closeHistory() {
  clearHistoryTimers();
  historyIdm = '';
  historyYm = '';
  setElDisp('history', 'none');
  const body = $('hBody');
  if (body) body.innerHTML = '';
  setElText('hWho', '');
  setElText('hTotal', '');
  setElText('hClose', '閉じる');
}

// ==== USB 接続処理 =====================================================
//
// 「リーダーに接続」ボタンを押さなくても、次のときに自動でつなぐ:
//   - 画面を開いたとき（一度でも許可したリーダーなら、確認ダイアログ無しで開ける）
//   - リーダーが差し込まれた／タブレットが認識し直したとき（USB の connect イベント）
//   - 画面が前面に戻ったとき（スリープ明けなど）
//   - 読み取りが続けて失敗したとき・応答が返ってこないとき（いったん閉じて開き直す）
//
// 自動接続は requestDevice（機器選択ダイアログ）を出せない（利用者の操作が要るため）。
// 一度も許可していない端末では、最初の1回だけボタンから接続してもらう。

const AUTO_RETRY_MS = [1000, 2000, 3000, 5000, 8000]; // 自動接続を試す間隔（全部失敗したら諦める）
const READ_TIMEOUT_MS = 5000;   // 1回の読み取りがこれ以上かかったら、リーダーが固まったとみなす
const MAX_READ_ERRORS = 5;      // 読み取りエラーがこの回数続いたら、開き直す

let connecting = false;         // 接続処理の二重実行を防ぐ
let autoTimer = null;

function findGranted_(list) {
  return list.find(d => d.vendorId === SONY_VENDOR_ID) || null;
}

/** リーダーを開いて読み取りを始める。失敗したら例外を投げる */
async function openReader(dev) {
  // 前回の接続が閉じきれずに残っていると open が失敗するので、先に閉じる
  if (dev.opened) { try { await dev.close(); } catch (e) {} }

  await dev.open();
  if (dev.configuration === null) await dev.selectConfiguration(1);

  // ベンダ固有インタフェース(class 255)を選ぶ
  const intf = dev.configuration.interfaces.find(
    i => i.alternate.interfaceClass === 255
  );
  if (!intf) throw new Error('対応インタフェースが見つかりません');
  epIn = intf.alternate.endpoints.find(e => e.direction === 'in').endpointNumber;
  epOut = intf.alternate.endpoints.find(e => e.direction === 'out').endpointNumber;
  await dev.claimInterface(intf.interfaceNumber);

  device = dev;
  setConnected(true);
  polling = true;
  pollLoop();
}

/** 読み取りを止めてリーダーを閉じる（抜かれていても例外にしない） */
async function closeReader() {
  polling = false;
  const dev = device;
  device = null;
  if (dev && dev.opened) { try { await dev.close(); } catch (e) {} }
}

/** 「リーダーに接続」「再接続」ボタン。許可が無ければ機器選択ダイアログを出す */
async function connect() {
  unlockAudio();
  if (connecting) return;
  connecting = true;
  cancelAutoConnect();
  try {
    await closeReader();
    // 既に許可済みのデバイスがあれば選択ダイアログ無しで使う
    let dev = findGranted_(await navigator.usb.getDevices());
    if (!dev) {
      dev = await navigator.usb.requestDevice({ filters: [{ vendorId: SONY_VENDOR_ID }] });
    }
    await openReader(dev);
    log('接続成功');
  } catch (err) {
    setConnected(false);
    log('接続失敗: ' + err.message);
    alert('接続に失敗しました: ' + err.message);
  } finally {
    connecting = false;
  }
}

/**
 * リーダーが使えない状態で出勤・退勤などが押されたときの案内。
 * 職員が自分で直せるよう、やることを具体的に書く。
 * （充電器の電気が途切れたあとは差し直すまで戻らない。2026-12-04 実機で確認）
 */
function alertReaderNotReady() {
  if (autoTimer || connecting) {
    alert('カードリーダーに接続しています。少し待ってから、もう一度押してください');
  } else {
    alert('カードリーダーがつながっていません。\nカードリーダーのケーブルを抜いて、差し直してください。\n\n直らないときは、画面下の「リーダーに接続」を押して、リーダー名を選んでください');
  }
}

function cancelAutoConnect() {
  if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
}

/**
 * 利用者の操作なしで接続する。失敗しても警告は出さず、間隔を空けて何度か試す。
 * （電源を入れた直後は、タブレットがリーダーを認識し終わるまで少し時間がかかる）
 */
function autoConnect(reason, attempt = 0) {
  if (!navigator.usb) return;
  cancelAutoConnect();
  if (attempt === 0) log('自動接続: ' + reason);
  autoTimer = setTimeout(async () => {
    autoTimer = null;
    if (device && polling) return;   // すでにつながっている
    if (connecting) return;
    connecting = true;
    let ok = false;
    try {
      const dev = findGranted_(await navigator.usb.getDevices());
      if (!dev) {
        // 抜けている・まだ認識されていない・この端末で一度も許可していない、のどれか
        if (attempt === 0) log('自動接続: リーダーが見つかりません（差し込むと自動でつなぎます）');
        $('status').textContent = 'リーダーを探しています…';
      } else {
        await openReader(dev);
        log('自動接続: 接続しました');
        ok = true;
      }
    } catch (err) {
      setConnected(false);
      log('自動接続: 失敗（' + (attempt + 1) + '回目）' + err.message);
    } finally {
      connecting = false;
    }
    if (!ok && attempt + 1 < AUTO_RETRY_MS.length) {
      autoConnect(reason, attempt + 1);
    } else if (!ok) {
      $('status').textContent = 'リーダーにつながりません。ケーブルを差し直してください。直らないときは、下の「リーダーに接続」を押してリーダー名を選んでください';
    }
  }, AUTO_RETRY_MS[attempt]);
}

/** 読み取り中にリーダーが固まったとき：閉じて開き直す */
async function recoverReader(why) {
  log('リーダーを開き直します: ' + why);
  const dev = device;
  polling = false;
  device = null;
  if (dev) {
    // reset で固まった転送を打ち切る。効かない機種もあるので close も行う
    try { await dev.reset(); } catch (e) {}
    try { if (dev.opened) await dev.close(); } catch (e) {}
  }
  setConnected(false);
  autoConnect('読み取りの不調から復旧');
}

/** 応答が返らないまま止まるのを防ぐため、時間切れで例外にする */
function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error('TIMEOUT')), ms); }),
  ]).finally(() => clearTimeout(t));
}

function setConnected(on) {
  $('dot').classList.toggle('on', on);
  $('connLabel').textContent = on ? '接続中' : '未接続';
  $('connectBtn').textContent = on ? '再接続' : 'リーダーに接続';
  if (on) toIdle();
}

// USBが抜かれたとき
if (navigator.usb) {
  navigator.usb.addEventListener('disconnect', (e) => {
    if (e.device === device) {
      polling = false; device = null; setConnected(false);
      log('リーダーが切断されました');
      $('status').textContent = 'リーダーが切断されました（ケーブルを差し直してください。直らないときは、下の「リーダーに接続」を押してください）';
    }
  });
  // 差し込まれたとき・タブレットが認識し直したとき
  navigator.usb.addEventListener('connect', (e) => {
    if (e.device.vendorId !== SONY_VENDOR_ID) return;
    if (device && polling) return;
    autoConnect('リーダーが差し込まれました');
  });
  // スリープ明けなどで画面が前面に戻ったとき
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !(device && polling)) {
      autoConnect('画面が表示されました');
    }
  });
}

// ==== UIイベント =======================================================
$('btnIn').addEventListener('click', () => toArmed('出勤'));
$('btnOut').addEventListener('click', () => toArmed('退勤'));
$('cancelBtn').addEventListener('click', toIdle);

$('connectBtn').addEventListener('click', connect);

// 打刻履歴（カードをかざした本人の分だけ表示する）
onEl('historyBtn', 'click', toHistoryArmed);
onEl('hClose', 'click', toIdle);
onEl('hPrev', 'click', (e) => { startHistoryTimer(); loadHistory(e.currentTarget.dataset.ym || ''); });
onEl('hNext', 'click', (e) => { startHistoryTimer(); loadHistory(e.currentTarget.dataset.ym || ''); });

// 社員証の登録
$('enrollBtn').addEventListener('click', openEnroll);
$('enrollLookup').addEventListener('click', enrollLookup);
$('enrollNext').addEventListener('click', toEnroll);
$('enrollCancel').addEventListener('click', enrollCancel);
// Esc や戻る操作でダイアログが閉じられたときも、選択画面へ戻す
$('enrollDlg').addEventListener('cancel', (e) => { e.preventDefault(); enrollCancel(); });
$('enrollStaffId').addEventListener('input', enrollStaffIdChanged);
$('enrollStaffId').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (enrollStaffId) toEnroll(); else enrollLookup();
});

$('settingsBtn').addEventListener('click', () => {
  $('gasUrl').value = getGasUrl();
  setElVal('gasToken', getGasToken());
  $('settings').showModal();
});
$('saveSettings').addEventListener('click', () => {
  setGasUrl($('gasUrl').value.trim());
  // 古い画面には合言葉欄が無い。その場合に空文字で上書きすると保存済みの合言葉が消えるので触らない。
  if ($('gasToken')) setGasToken(elVal('gasToken').trim());
  $('settings').close();
  log('設定を保存しました');
});
$('closeSettings').addEventListener('click', () => $('settings').close());

// GASへの疎通テスト。カードを使わず、保存中のURLへ実際に通信して原因を切り分ける。
$('testBtn').addEventListener('click', async () => {
  const url = getGasUrl();
  if (!url) { log('テスト: GAS URLが未設定です（設定から入力してください）'); return; }

  // 保存されているURLを画面に出して、正しい /exec かを目で確認できるようにする
  log('保存中URL: ' + url);
  if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/.test(url)) {
    log('⚠ URLの形が想定と違います。正しくは script.google.com/macros/s/.../exec で終わる形です');
  }

  // ① 稼働確認（実際の打刻と同じ経路で送る）
  log('テスト①稼働確認 送信中…');
  const r1 = await gasRequest({});
  log('テスト①結果: ' + JSON.stringify(r1));

  // ② 実際の打刻と同じ内容（ダミーIDm）で確認
  log('テスト②ダミー打刻 送信中…');
  const r2 = await gasRequest({ idm: 'TESTCARD00000001', type: '出勤' });
  log('テスト②結果: ' + JSON.stringify(r2));
});

// 音量の切り替え。押すたびに 音なし → 小 → 中 → 大 → 音なし… と変わる。
// 設定はこの端末に保存される（夜勤帯だけ音なしにする、といった使い方ができる）。
function refreshSoundBtn() {
  const b = $('soundBtn');
  if (b) b.textContent = VOL_STEPS[soundLevel()].label;
}
onEl('soundBtn', 'click', () => {
  const next = (soundLevel() + 1) % VOL_STEPS.length;
  setSoundLevel(next);
  refreshSoundBtn();
  if (next > 0) { unlockAudio(); beepOk(); } // 実際に鳴らして音量を確かめられるように
  else { stopWaiting(); stopSpeaking(); }
  log('音量を「' + VOL_STEPS[next].label.replace(/^\S+\s*/, '') + '」にしました');
});
refreshSoundBtn();

// 4種類の音を順に鳴らして、実際の聞こえ方を確かめるためのボタン。
// エラー音はわざと失敗させないと聞けないため、ここで確認できるようにしてある。
let soundTesting = false;
onEl('soundTestBtn', 'click', async () => {
  if (soundTesting) return;
  if (!soundEnabled()) { alert('いまは音なしの設定です。左の音量ボタンで音を出す設定にしてください。'); return; }
  soundTesting = true;
  unlockAudio();

  // まず読み上げの状況を調べて、ボタンを押したその場で読み上げてみる。
  // （待ち時間を置かずに試すことで、「操作直後でないと声が出ない」端末かどうかも分かる）
  reportSpeechStatus();
  speak('読み上げのテストです');
  await sleep(2600);

  const items = [
    ['① カードを読めたとき',     () => beepRead(), 1200],
    ['② 出勤の打刻ができたとき', () => { beepOk(); setTimeout(() => speak(GREETINGS['出勤']), SPEAK_DELAY_MS); }, 3800],
    ['③ 退勤の打刻ができたとき', () => { beepOk(); setTimeout(() => speak(GREETINGS['退勤']), SPEAK_DELAY_MS); }, 3200],
    ['④ 連続打刻のとき',         () => beepSkip(), 1400],
    ['⑤ エラーのとき（警告音）', () => beepNg(),   2200],
  ];
  for (const [label, play, waitMs] of items) {
    log('音を聞く: ' + label);
    play();
    await sleep(waitMs);
  }
  log('音を聞く: 終わりました');
  soundTesting = false;
});

$('debugBtn').addEventListener('click', () => {
  debugMode = !debugMode;
  lastDebugHexF = '';
  lastDebugHexA = '';
  $('debugBtn').textContent = debugMode ? 'デバッグOFF' : 'デバッグ';
  log(debugMode ? 'デバッグ表示を開始（リーダーの応答を表示します）' : 'デバッグ表示を停止');
});

// WebUSB 非対応チェック
if (!navigator.usb) {
  $('status').textContent = 'この端末/ブラウザは WebUSB 非対応です';
  $('choose').style.display = 'none';
  $('connectBtn').disabled = true;
} else {
  // 画面を開いたら、許可済みのリーダーへ自動でつなぐ
  autoConnect('画面を開きました');
}

// PWA: Service Worker 登録
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// 未送信の打刻: 起動時に件数を出し、つながっていればまとめて送る
refreshQueueBadge();
if (loadQueue().length) { scheduleQueueRetry(); flushQueue(); }
window.addEventListener('online', () => { log('通信が回復しました'); flushQueue(); });
onEl('queueBadge', 'click', () => { log('未送信の送信を手動で試します'); flushQueue(); });

// 初期表示
toIdle();
