import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, VRMSpringBoneJoint } from '@pixiv/three-vrm';
import { VRMAnimationLoaderPlugin, createVRMAnimationClip } from '@pixiv/three-vrm-animation';

// ===== fix56: 診断ログ（main の userData/pointer.log へ IPC 中継で書き出す） =====
// 「動画の再生が始まるとクリックが全部死ぬ」不具合の切り分け用。
// DevTools のコンソールが開かない環境でも読めるよう、ファイルに残す。
// plog は観測専用で、呼び出し元の挙動には一切影響しない。
const plog = m => { try { if (window.api && api.ptrLog) api.ptrLog(String(m)); } catch { /* ログで本体を落とさない */ } };
const tgtName = e => { const t = e && e.target; if (!t || !t.tagName) return '?'; return t.tagName.toLowerCase() + (t.id ? '#' + t.id : ''); };

// ===== 調整用設定 =====
const CFG = {
  framing: 'upper',   // 既定の表示範囲: 'face' 顔アップ / 'upper' 上半身（太もも切り） / 'full' 全身。メニューで切替・保存される
  // 姿勢は状態遷移で変える（真横プロファイルは使わない）:
  //   peek = 窓を覗く: 体は正面から左へ38°、頭はさらに窓側へ28°
  //   face = こちらを向く: マウス接近時。体8°、頭0°で顔と両手の判定が正面に来る
  peekYawDeg: -38, peekHeadYawDeg: -28,
  faceYawDeg: -8, faceHeadYawDeg: 0,
  faceTimeoutMs: 2500,  // マウスが離れてから覗き姿勢に戻るまでの時間
  headroom: 0.06,     // 頭上の余白(m)
  videoW: 356, videoH: 200, border: 30,   // 動画サイズ（YouTube最小は200x200）と額縁の太さ(px)
  dollW: 320,                             // ドール表示領域(px)=ステージの幅（髪の広いモデル向けに+20）
  dollH: { face: 320, upper: 360, full: 550 },  // 表示範囲ごとのステージの高さ(px)。全身は窓ごと高くしてドールを大きく
  fps: 30,            // fix58: 負荷と静けさのため上限30fps。ループは実経過時間 dt 駆動なので、間引いてもポーズ遷移・仕草・時計類の速度は変わらない
  idleFps: 15         // fix117: 省電力 ON の時、「何も起きていない間」だけの上限（CFG.fps は動いている間の値として据え置き）。判定は loop 手前の fix117 ブロック
};

// ===== レイアウト（窓の大きさは設定から計算。fix47: ドール用キャンバスは窓全体に広げ、
// clip-path の L 字で動画矩形だけを描画範囲から外す。額縁には被るが動画には絶対に被らない） =====
const FX = 10, FY = 46;   // FYは上部の櫛飾り（クレスト）の居場所ぶん
let videoW = CFG.videoW;  // スキンによって変わる（ゴシック絵は開口部が横長なので動画幅を広げる）
let videoH = CFG.videoH;  // 同上（ビクトリアンは開口部比に合わせて高さも変わる）
let curSkin = 'victorian';      // 現在の窓枠スキン（レイアウト計算用）
let FT = FY;              // 枠の上端（スキンで変わる）
let skinML = 0;           // スキン用の左マージン（カーテン/ビクトリアン）
// fix54: 表示モード（窓枠／シンプル）。cfg.viewMode = 'frame'（従来・既定）| 'simple'。
// FB は「枠の内側余白（padding）」の実効値で、従来モードでは常に CFG.border と同じ。
// シンプルモードでは装飾を全て消し、FB を小さい余白に切り替えて専用の幾何で組む。
// layout / applyCanvas / applyFraming は CFG.border ではなく FB を参照する。
let FB = CFG.border;
let simpleMode = false;
const SIMPLE = { margin: 8, barH: 28, barGap: 6 };   // シンプルモードの余白とコントロールバーの寸法(px)
const POMO_H = 40;   // fix75: ポモドーロ視覚タイマーの居場所（シンプルモードでバーの下に必要な高さ px）。fix79: 数値を約2倍・バーを太くしたぶん居場所を広げた
const viewMode = () => cfg.viewMode === 'simple' ? 'simple' : 'frame';
// 左側カラム（枠まわり）が最低限必要とする窓の高さ。従来モードは従来式（FT+FH+24）のまま。
// シンプルモードは「動画の下端＋バーの隙間＋バー＋下余白」まで。
function frameMinH() { return simpleMode ? (FT + FB + videoH + SIMPLE.barGap + SIMPLE.barH + SIMPLE.margin + POMO_H) : (FT + FH + 24); }   // fix75: シンプルではバーの下に視覚タイマーの居場所も確保する（枠モードは FT+FH+24 の余白で足りる）
const BTNS = {            // 絵スキン上のボタン位置（画像内座標・実測）: [中心x, 中心y, 半径]
  victorian: { btnGem: [410, 47, 30], btnPrev: [116, 220, 38], btnNext: [700, 226, 38] },
};
const ARTS = {            // 絵スキンの画像内開口部（実測値）
  victorian: { src: 'frame-victorian.png', w: 819, h: 437, ox: 171, oy: 86, ow: 480, oh: 270 },
};
let FW = 0, FH = 0, WIN_W = 0;
let dollWCur = CFG.dollW;   // ドールのステージ幅(px)。fix47: キャンバス実寸ではなく「従来キャンバス幅」に相当する量（窓幅と錨位置の算出に使う）
let dollH = CFG.dollH.upper, WIN_H = 0;
let fullH = 550;   // 全身表示の高さ: 起動時/切替時に作業領域（タスクバー除く）の高さへ更新する
let workH = 0, workW = 0;     // 作業領域の高さ・幅（アプリ内座標 = CSS px）。refreshFullH で fullH と一緒に更新し、fix48 の倍率クランプと fix87 の横幅クランプに使う
// fix108: 全体の大きさ（UIスケール）。内部幾何はすべて倍率1の座標
// （CSS px）で計算し、OS 境界（窓サイズ・注入クリック・右クリック座標・
// 作業領域）でのみ uiScale を掛ける/割る。表示そのものは main の
// ページズーム（webContents.setZoomFactor）が一様に拡大するので、
// 動画とドールの比率・頭ライン等の相対位置は倍率によらず不変。
// uiScale = 実効倍率。cfg.uiScale（'auto' | 1 | 1.5 | 2）から
// refreshFullH が解決する。'auto' の決定には物理px の作業高さを使う。
let uiScale = 1;
let workDipH = 0, workDipW = 0;   // fix108: main から届いた作業領域そのもの（物理px）。'auto' の倍率決定用
async function refreshFullH() {
  try {
    const wa = await api.workArea();   // 物理px（main は force-device-scale-factor=1）
    if (wa && wa.height > 300) workDipH = wa.height;
    if (wa && wa.width > 300) workDipW = wa.width;
  } catch { /* 取れなければ前回値を保つ */ }
  const prev = uiScale;
  uiScale = uiScaleEffectiveFor(uiScaleSettingFor(cfg), workDipH);
  if (workDipH > 0) { workH = workDipH / uiScale; fullH = Math.round(workH * 0.75); }   // 作業領域の75%: 画面いっぱいは邪魔だったので上限を設ける
  if (workDipW > 0) workW = workDipW / uiScale;
  if (uiScale !== prev) applyUiScale();   // 倍率が変わった時だけ OS 境界へ反映する（×1 固定の環境では一度も発火しない）
}
// fix108: 実効倍率を OS 境界へ反映する。ページズームで CSS レイアウト・
// 文字・プレイヤーごと一様に拡大し、ドールの描画バッファは pixelRatio
// で追随させる（バッファが表示サイズと 1:1 になり、拡大でぼやけない）。
// 窓サイズは applyCanvas が uiScale を掛けて送るので、送信済み記録を
// 戻して必ず送り直させる。
function applyUiScale() {
  try { if (window.api && api.setUiZoom) api.setUiZoom(uiScale); } catch { /* 送れなければ ×1 表示のまま */ }
  if (renderer) { try { renderer.setPixelRatio(uiScale); } catch { /* バッファ追随が失敗しても表示はズームで追随する */ } }
  lastSentWinSize = null;
  try { applyCanvas(!!renderer); } catch { /* 初期 layout 前なら次の applyCanvas で送られる */ }
}
const dollHFor = m => m === 'full' ? fullH : (CFG.dollH[m] || CFG.dollH.upper);
// fix48: ドールサイズ（改善リスト1番）。見かけの大きさだけを変える全体倍率。
// cfg.dollScale = ユーザーが選ぶ全体倍率（メニュー4択 / Ctrl+ホイール、0.70〜1.50 で保存される。fix78 で上限を 1.30→1.50 に拡張し「特大」を追加）。
// cfg.modelScale = 改善リスト5番（モデルごと補正）のための保存フィールドのみで、今回は常に 1.0。
// effectiveScale = dollScale × modelScale の形だけ先に作っておく（5番の UI は作らない）。
const DOLL_SCALE_MIN = 0.70, DOLL_SCALE_MAX = 1.50;
const dollScaleSetting = () => 1.0;   // Web版: ドールサイズは ×1 固定（以前の保存値も無効）
const modelScaleSetting = () => { const v = parseFloat(cfg.modelScale); return Number.isFinite(v) && v > 0 ? v : 1.0; };
// 実際に使う倍率: 設定倍率に「倍率適用後のステージ高さ（dollH×倍率）が作業領域を超えない」
// 上限クランプを掛けたもの。workH 未取得（api.workArea 失敗時）はクランプなし。
// 通常経路では fullH = 作業領域の75% なので上限は 1/0.75 = 1.333 となる。fix78 で設定上限が
// 1.50 になったため、全身モードで 1.333 超を選ぶとこのクランプが実際に効き、実効倍率は
// 1.333（＝窓の高さが作業領域いっぱい）で止まる。setDollScale のトーストが実効値を知らせる。
// 顔アップ/上半身は dollH が小さい（320/360）ため、通常の画面では 1.50 がそのまま効く。
function effectiveDollScale(mode) {
  let f = dollScaleSetting() * modelScaleSetting();
  if (workH > 0) f = Math.min(f, workH / dollHFor(mode));
  const bc = bandScaleCap(mode, f);   // fix87: 顔アップ/上半身の横はみ出し対策の最終手段クランプ（通常は Infinity で無効）
  if (bc < f) f = bc;
  return f;
}
// ===== fix87: 顔アップ/上半身の横はみ出し対策 =====
// 実機報告（2026-12-08）: 顔アップ＋特大（1.5倍）で、標準頭身モデルの髪の右側と
// 肩まわりが窓の右端で切れた。切り分け実測の結論: 切っていたのは窓（frustum）の
// 右端そのもの。顔アップ/上半身ではステージ幅が dollW 固定で、全身のような
// 「union の右端に合わせて窓を広げる」処理が無かったため、倍率を上げるほど
// 帯域（cut より上の部分）の右端が窓からはみ出した（実測: 標準頭身モデルで
// +109px、チビモデルでも +44px。上半身も +12〜+47px はみ出す）。
// 左側（L字クリップの切り欠き）では全モデル・全モードで切れていないことも
// 実測で確認済み（最悪でも余裕 +18.7px）。
// 対策はユーザー決定（2026-12-08 17:21）により「倍率を落とすのではなく、
// 描画範囲を広げて指定倍率のまま収める」:
//   (1) applyFraming が帯域の実測右端に合わせてステージ幅を広げる（上限は
//       dollW の2倍、および作業領域の幅）。倍率は指定どおり維持する。
//   (2) それでも収まらない場合のみ、最後の手段として bandScaleCap が実効倍率を
//       抑える（全身の作業領域クランプと同じ流儀。トーストで実効値を知らせる）。
// 帯域の実測は読み込み時に measurePoseFit が行う（実行時再計測はしない）。
// bandFit = { face: {...}, upper: {...} }、各要素は
//   { base: {xmin, xmax}, dxMin, dxMax, profBase: [], profDxMin: [],
//     profBaseMax: [], profDxMax: [] }   // fix137: Max 側は左配置用に追加
//   base/dxMin/dxMax = 帯域 bbox の基準ポーズ値と立ちポーズ union の相対量。
//   prof* = 「頭頂から off m 以内」にある頂点だけの xmin（左側の判定用。
//   動画の横に来る部分は窓左端まで使えず、錨から dollW/2 までしか下がれない）。
//   prof*Max = 同じ深さバケットの xmax（fix137: 左配置では動画が +x 側に
//   来るため、動画横の判定が xmax プロファイルに替わる）。
// bandFit は measurePoseFit が M 確定後にだけ入れるので、ここより前に呼ばれる
// effectiveDollScale（初期 layout 等）では常に null → クランプ無しになる。
let bandFit = null;
// 左判定用プロファイルは「頭頂からの深さ」を 0.02m 刻みのバケットで持つ。
// 深さ→xmin は髪の広がる深さ付近で急に変わるため、粗い段（0.10m 刻み）では
// 実際には収まるモデルまで倍率を落としてしまう（実測で確認済み）。
const BAND_PROF_STEP = 0.02, BAND_PROF_N = 60;   // 0〜1.20m をカバーする
const faceCutY = () => M.hipY + (M.hy - M.hipY) * 0.72;    // 顔アップの下端（applyFraming と単一の定義を共有する）
const upperCutY = () => M.hipY - (M.hy - M.hipY) * 0.30;   // 上半身の下端（同上）
function bandScaleCap(mode, f) {
  if (!bandFit || !M || (mode !== 'face' && mode !== 'upper')) return Infinity;
  const bf = bandFit[mode]; if (!bf) return Infinity;
  const cut = mode === 'face' ? faceCutY() : upperCutY();
  const top = M.top + (0.05 + CFG.headroom) * K;
  const vh = top - cut; if (!(vh > 0)) return Infinity;
  const dollH = dollHFor(mode), unit = dollH / vh;   // 倍率1の時の S (px/m)
  const S = unit * f;
  const CL = FX + skinML + FW - FB;
  // 拡張の上限: dollW の2倍まで + 作業領域の幅に収まること（applyFraming と同じ式）
  const maxStageW = Math.min(CFG.dollW * 2, workW > 0 ? Math.max(CFG.dollW, workW - CL) : Infinity);
  let cap = Infinity;
  // 動画下端より上に来る帯の深さ o（両側共通の量）
  const winH = Math.max(Math.round(dollH * f), frameMinH());
  const framingTopW = cut + winH / S;
  const o = top - (framingTopW - (FT + FB + videoH) / S);   // 動画下端より上に来る帯の深さ(m)
  const pj = Math.min(BAND_PROF_N - 1, Math.max(0, Math.ceil(o / BAND_PROF_STEP) - 1));
  if (dollSide() === 'left') {
    // fix137: 左配置では役割が入れ替わる。自由側（窓の左端側・ステージ
    // 拡張で吸収する側）は -x、動画側（横に来る部分＋下の部分）は +x。
    // 使う実測は左配置の符号で測ったスナップショット（activateFits137）。
    // 左（自由側）: 拡張上限まで広げても収まらない分だけ倍率を抑える
    const needFree = (M.hipsX - (bf.base.xmin + bf.dxMin)) * 1.10;   // 1.10 は全身と同じ余裕係数
    if (needFree > 0) cap = Math.min(cap, Math.max(0, maxStageW - CFG.dollW / 2) / (needFree * unit));
    // 右（動画の横に来る部分）: 深さ o までは錨から dollW/2 しか出られない
    const profXmax = o > BAND_PROF_STEP * BAND_PROF_N ? bf.base.xmax + bf.dxMax : bf.profBaseMax[pj] + bf.profDxMax[pj];
    const needBeside = (profXmax - M.hipsX) * 1.10;
    if (needBeside > 0) cap = Math.min(cap, (CFG.dollW / 2) / (needBeside * unit));
    // 右（動画より下の部分）: 窓右端まで使える（錨から窓右端までの距離は
    // 右配置の「錨から窓左端」と同じ CL + dollW/2）
    const needBelow = (bf.base.xmax + bf.dxMax - M.hipsX) * 1.10;
    if (needBelow > 0) cap = Math.min(cap, (CL + CFG.dollW / 2) / (needBelow * unit));
    return cap;
  }
  // 右: 拡張上限まで広げても収まらない分だけ倍率を抑える
  const needR = (bf.base.xmax + bf.dxMax - M.hipsX) * 1.10;   // 1.10 は全身と同じ余裕係数（手続き頭回転などの未実測ぶん）
  if (needR > 0) cap = Math.min(cap, Math.max(0, maxStageW - CFG.dollW / 2) / (needR * unit));
  // 左（動画の横に来る部分）: 頭頂からの深さ o までは錨から dollW/2 しか下がれない
  const profXmin = o > BAND_PROF_STEP * BAND_PROF_N ? bf.base.xmin + bf.dxMin : bf.profBase[pj] + bf.profDxMin[pj];
  const needL = (M.hipsX - profXmin) * 1.10;
  if (needL > 0) cap = Math.min(cap, (CFG.dollW / 2) / (needL * unit));
  // 左（動画より下の部分）: 窓左端（0px）まで使える
  const needL2 = (M.hipsX - (bf.base.xmin + bf.dxMin)) * 1.10;
  if (needL2 > 0) cap = Math.min(cap, (CL + CFG.dollW / 2) / (needL2 * unit));
  return cap;
}
// ゴシック絵フレーム（frame-art.png）の実測値: 画像寸法と開口部の位置・大きさ

// [fix137-side-begin]
// ===== fix137: ドールと動画の立ち位置の左右入れ替え（ブロック入れ替え方式） =====
// fix130 は DOM＋カメラ投影の「鏡像」で入れ替えていたが、投影の鏡像は
// 三角形の裏表（ワインディング/カリング）を反転させ、左配置で VRM が
// 内側から見たような壊れた見た目になった（実機報告 2026-12-09）。
// fix137 では鏡像を全廃し、「ドールのブロック」と「窓（枠＋プレイヤー）
// のブロック」の配置だけを入れ替える:
//   - カメラは常に通常の frustum（left < right）。ドールはカメラの
//     x 平行移動だけで左の列へ写す（反転は一切しない）。
//   - 枠の絵（ビクトリアン/自作枠とも）・カーテン・ボタンは反転せず、
//     枠ブロックごと右へ移る。開口部オフセットやボタン位置は枠内の
//     相対値のまま両側で同一。
//   - ワールド空間で「動画側」を向く符号（ルート/頭/目のヨー、座り・
//     立ちの角度バリエーション、視線の頭角、lean の捻り、wind の風向き）
//     は sideSign() で反転させる。実測（measurePoseFit）も同じ符号で
//     両側ぶんを取り、側ごとにスナップショットして使い分ける
//     （fitSets137 / activateFits137）。
//   - 帯域・フレーミングの「はみ出し側」も側で入れ替える: 右配置では
//     +x が自由側（ステージ拡張）で -x が動画側（帯域キャップ）、
//     左配置ではその逆（bandScaleCap / applyFraming の分岐）。
// cfg.dollSide = 'right'（既定＝従来の並び: 動画が左・ドールが右）|
// 'left'（入れ替え: ドールが左・動画が右）。壊れた値は 'right' に倒す。
function dollSideFor137(c) { return c && c.dollSide === 'left' ? 'left' : 'right'; }
// sideSignFor137: ワールド空間の「動画側」符号。右配置 = +1（従来の
// 符号そのまま）、左配置 = -1。ヨー等の正規値はすべて「右配置で動画側
// = マイナス」で定義されているため、左配置では符号反転で動画側を向く。
function sideSignFor137(side) { return side === 'left' ? -1 : 1; }
// frameLeftFor137: 枠ブロックの左端（窓内 px）。右配置は従来どおり
// fx + skinML。左配置はドール列の右に枠が来る: 枠の左端 =
// dollWCur - fb（従来、ドール列が枠へ fb ぶん重なっていた関係を保つ）。
// この時、枠の右端から窓右端までの余白は fx + skinML になり、従来の
// 左余白と一致する（WIN_W = fx + skinML + FW - fb + dollWCur のため）。
function frameLeftFor137(side, g) { return side === 'left' ? g.dollWCur - g.fb : g.fx + g.skinML; }
// playerLeftFor137: プレイヤー矩形の左端 = 枠左端 + fb。左配置では
// dollWCur ちょうどになる（ドール列のすぐ右が動画）。
function playerLeftFor137(side, g) { return frameLeftFor137(side, g) + g.fb; }
// dollColLeftFor137: ドール列（ステージ）の左端。右配置は従来の CL
// （= fx + skinML + FW - fb）、左配置は窓左端 0。
function dollColLeftFor137(side, g) { return side === 'left' ? 0 : g.fx + g.skinML + g.fw - g.fb; }
// anchorXFor137: 錨（基準姿勢の腰）が写る窓内 x。右配置は従来の
// CL + dollW/2。左配置はドール列の右端から dollW/2（= dollWCur -
// dollW/2）で、従来と左右対称の位置になる。
function anchorXFor137(side, g) {
  return side === 'left' ? g.dollWCur - g.dollW / 2 : g.fx + g.skinML + g.fw - g.fb + g.dollW / 2;
}
// wallZoneRect137: 早戻しゾーン（壁側の帯）を x 区間 [x0, x1) で返す。
// 帯は「プレイヤーの外側＝窓の端側」の壁で、幅はプレイヤーから窓端
// までの距離（fx + skinML + fb。ビクトリアンで約171px）に等しい。
// 左配置では帯は右端側の同じ幅になる（fix130 の区間式と同一の結果）。
function wallZoneRect137(side, g) {
  const band = g.fx + g.skinML + g.fb;
  return side === 'left'
    ? { x0: g.winW - band, x1: g.winW, top: g.ft, bottom: g.ft + g.fh }
    : { x0: 0, x1: band, top: g.ft, bottom: g.ft + g.fh };
}
// wallZoneFor137: 点 (x, y) が壁側の早戻しゾーン内か（y の範囲の
// 意味は従来どおり枠の縦範囲）。
function wallZoneFor137(x, y, r) {
  if (!r) return false;
  return Number.isFinite(x) && Number.isFinite(y) && x >= r.x0 && x < r.x1 && y >= r.top && y < r.bottom;
}
// playerRectFor137: 窓内プレイヤー矩形（CSS px）。右配置は従来値
// （x0 = fx + skinML + fb）、左配置は x0 = dollWCur。
function playerRectFor137(side, g) {
  const x0 = playerLeftFor137(side, g), y0 = g.ft + g.fb;
  return { x0, y0, x1: x0 + g.videoW, y1: y0 + g.videoH };
}
// [fix137-side-end]
// fix137: 実行時の単一の参照点。レイアウト・カメラ・ゾーン・チップ等は
// すべてここ経由で「どちら側か」を知る（個別の条件分岐を散らさない）。
function dollSide() { return dollSideFor137(cfg); }
function sideSign() { return sideSignFor137(dollSide()); }
// 「動画側」を向くヨー類の実行時値（度）。右配置では CFG の正規値と
// 完全に一致し、左配置では符号だけが反転する。
function peekYawDeg() { return CFG.peekYawDeg * sideSign(); }
function faceYawDeg() { return CFG.faceYawDeg * sideSign(); }
function peekHeadYawDeg() { return CFG.peekHeadYawDeg * sideSign(); }
function faceHeadYawDeg() { return CFG.faceHeadYawDeg * sideSign(); }
// 現在の幾何（グローバル）からブロック左端を読む実行時ヘルパ。
function frameLeftX() { return frameLeftFor137(dollSide(), { fx: FX, skinML, fb: FB, dollWCur }); }
function playerLeftX() { return playerLeftFor137(dollSide(), { fx: FX, skinML, fb: FB, dollWCur }); }
function dollColLeftX() { return dollColLeftFor137(dollSide(), { fx: FX, skinML, fw: FW, fb: FB }); }

const $ = s => document.querySelector(s);
const canvas = $('#doll'), menu = $('#menu'), urlbox = $('#urlbox'), urlInput = $('#url'), toast = $('#toast'), loadingEl = $('#loading');
let cfg = { videos: [], index: 0, volume: 50 };
let player = null, ready = false, pending = null;
function layout() {
  const ML = skinML;
  FW = videoW + FB * 2; FH = videoH + FB * 2;
  WIN_W = FX + ML + FW - FB + dollWCur;
  WIN_H = Math.max(Math.round(dollH * effectiveDollScale(cfg.framing || CFG.framing)), frameMinH());   // fix48: ステージ高さは倍率適用後で数える（applyFraming と同じ式）。fix54: 左カラムの最低高は frameMinH()
  // fix137: 左右入れ替えはブロック入れ替え（鏡像なし）。枠ブロックの
  // 左端は frameLeftX()（右配置 = FX + ML、左配置 = dollWCur - FB）で、
  // 枠内の相対配置（開口部・ボタン・プレイヤー）は両側で完全に同一。
  // 縦位置・寸法も不変。横位置の代入は layoutBlockX に一元化する。
  Object.assign($('#frame').style, { top: FT + 'px', width: FW + 'px', height: FH + 'px', padding: FB + 'px' });
  Object.assign($('#crest').style, { top: (FT - 41) + 'px', width: '230px', height: '44px' });
  const curtainEl = $('#curtain');
  Object.assign(curtainEl.style, { top: '0px', width: (FW + 116) + 'px', height: (FT + FH + 30) + 'px' });
  curtainEl.style.transform = '';   // fix137: カーテン絵は反転しない（fix130 の scaleX(-1) は廃止。絵は枠ブロックと一緒に移るだけ）
  Object.assign($('#player').style, { width: videoW + 'px', height: videoH + 'px' });
  Object.assign($('#shield').style, { left: FB + 'px', top: FB + 'px', width: videoW + 'px', height: videoH + 'px' });
  Object.assign(urlbox.style, { top: (FT + FH / 2 - 30) + 'px', width: (FW - 36) + 'px' });
  toast.style.top = (simpleMode ? (FT + FB + videoH + SIMPLE.barGap + SIMPLE.barH + 6) : (FT + FH + 4)) + 'px';   // fix54: シンプルではバーの下に出す
  if (dollSide() === 'left') { toast.style.left = 'auto'; toast.style.right = '20px'; } else { toast.style.left = ''; toast.style.right = ''; }   // fix137: トーストは枠の下に出るので、枠が右へ移る左配置では右端へ寄せる（通常時は CSS 既定の left:20px のまま＝インラインは空に戻す）
  const ctl = $('#ctlbar');   // fix54: シンプルモードのコントロールバー（動画の真下・プレイヤー矩形の外）
  if (ctl) Object.assign(ctl.style, { top: (FT + FB + videoH + SIMPLE.barGap) + 'px', width: videoW + 'px', height: SIMPLE.barH + 'px' });
  // fix75: ポモドーロの視覚タイマー。動画の右下端に右寄せで合わせ、枠の下
  // （シンプルではコントロールバーの下）に置く。プレイヤー矩形には重ねない。
  // fix137: 左配置では動画の左下端に左寄せで合わせる（ブロックの位置関係を保つ）。
  const ptm = $('#pomotimer');
  if (ptm) { Object.assign(ptm.style, { top: (simpleMode ? (FT + FB + videoH + SIMPLE.barGap + SIMPLE.barH + 4) : (FT + FH + 4)) + 'px', width: '210px' }); ptm.style.textAlign = dollSide() === 'left' ? 'left' : ''; }
  // fix79: 読み込み中表示（項目6）。ドール表示領域（ドール列）の中に置く
  // ので、プレイヤー矩形には絶対に重ならない。
  if (loadingEl) Object.assign(loadingEl.style, { top: '46%' });
  // fix71: クリップボード確認チップは「ドールのそば（画面のドール側下隅）」。
  // CSS の既定は right:10px（ドールが右の従来形）。左配置では左隅へ移す。
  const chipEl = $('#clipchip');
  if (chipEl) { if (dollSide() === 'left') { chipEl.style.left = '10px'; chipEl.style.right = 'auto'; } else { chipEl.style.left = ''; chipEl.style.right = ''; } }
  const img = $('#frameImg');   // 絵フレーム: 開口部がプレイヤーと一致するよう拡縮・配置
  const A = ARTS[curSkin];
  if (img && A && !simpleMode) {
    const s = videoW / A.ow;
    // fix137: 絵は反転しない。開口部オフセットは枠内の相対値（A.ox）の
    // まま両側で同一（fix129 のユーザー枠も同じ ARTS 幾何を使うため、
    // そのままブロック移動だけが掛かる）。
    Object.assign(img.style, { width: (A.w * s) + 'px', height: (A.h * s) + 'px', left: (FB - A.ox * s) + 'px', top: (FB - A.oy * s) + 'px' });
    img.style.transform = '';
    WIN_H = Math.max(WIN_H, FT + FB - A.oy * s + A.h * s + 4);
  }
  const B = BTNS[curSkin];   // 装飾ボタン（宝石/タッセル）を絵の実測位置へ（シンプルモードでは出さない）
  for (const id of ['btnGem', 'btnPrev', 'btnNext']) {
    const el = document.getElementById(id); if (!el) continue;
    const b = (!simpleMode && A && B) ? B[id] : null;
    el.style.display = b ? '' : 'none';
    if (b) { const sc = videoW / A.ow; Object.assign(el.style, { left: (FB - A.ox * sc + (b[0] - b[2]) * sc) + 'px', top: (FB - A.oy * sc + (b[1] - b[2]) * sc) + 'px', width: (2 * b[2] * sc) + 'px', height: (2 * b[2] * sc) + 'px' }); }   // fix137: ボタン中心も枠内の相対値のまま（鏡像追随は廃止）
  }
  layoutBlockX();
  applyCanvas(false);
}
// fix137: ブロックの横位置（枠左端に依存する left 群＋ドール列の
// loading）の代入を一元化する。左配置では枠左端が dollWCur に依存し、
// applyFraming が dollWCur を変えた後にも追随が要るため、layout と
// applyCanvas の両方から呼ぶ。右配置ではすべて従来の式そのもの
// （frameLeftX = FX + skinML）になるので、書き直しても値は同一。
function layoutBlockX() {
  const fl = frameLeftX();
  $('#frame').style.left = fl + 'px';
  $('#crest').style.left = (fl + FW / 2 - 115) + 'px';
  $('#curtain').style.left = (fl - 58) + 'px';
  urlbox.style.left = (fl + 8) + 'px';
  const ctl = $('#ctlbar');
  if (ctl) ctl.style.left = playerLeftX() + 'px';
  const ptm = $('#pomotimer');
  if (ptm) ptm.style.left = (dollSide() === 'left' ? playerLeftX() : playerLeftX() + videoW - 210) + 'px';
  if (loadingEl) { loadingEl.style.left = dollColLeftX() + 'px'; loadingEl.style.width = dollWCur + 'px'; }
}
// fix47: ドール用キャンバスを窓全体（WIN_W x WIN_H）に広げ、描画可能域を clip-path の L 字に制限する。
// L 字 =「動画の右側の帯（全高）＋動画の下側の帯（全幅）」。動画矩形（窓内座標で
// 左 FX+skinML+border / 上 FT+border / 480x270 ぶん）にはドールが絶対に描かれない。
// clip-path はヒットテストにも効くので、動画上のポインタ操作は従来どおり shield/プレイヤーへ抜ける。
// withRenderer=false の間は renderer 生成前（初期 layout）なのでバッファのリサイズを省く。
function applyCanvas(withRenderer) {
  canvas.style.left = '0px'; canvas.style.top = '0px';
  canvas.style.width = WIN_W + 'px'; canvas.style.height = WIN_H + 'px';
  const vx0 = playerLeftX(), vy0 = FT + FB;
  const vx1 = vx0 + videoW, vy1 = vy0 + videoH;
  // fix137: L 字はブロック配置に追随する（左配置ではドール帯は左の
  // 全高＋下帯の全幅。頂点列はその形に合わせて組み直す。vx0/vx1 は
  // 表示座標でのプレイヤー左端/右端で、右配置では従来式と一致する）。
  if (dollSide() === 'left') {
    canvas.style.clipPath = `polygon(${vx1}px ${vy1}px, ${vx0}px ${vy1}px, ${vx0}px 0px, 0px 0px, 0px ${WIN_H}px, ${WIN_W}px ${WIN_H}px, ${WIN_W}px ${vy1}px)`;
  } else {
    canvas.style.clipPath = `polygon(${vx0}px ${vy1}px, ${vx1}px ${vy1}px, ${vx1}px 0px, ${WIN_W}px 0px, ${WIN_W}px ${WIN_H}px, 0px ${WIN_H}px, 0px ${vy1}px)`;
  }
  if (withRenderer && renderer) renderer.setSize(WIN_W, WIN_H, false);
  // fix103: main へ送った最後のサイズと同値なら送らない。全身表示では
  // playPose がポーズ切替のたびに applyFraming→applyCanvas を呼ぶため、
  // 従来は「サイズ不変」でも毎回 size IPC が飛び、main 側の作業領域
  // クランプ（setBounds）がそのたびに走っていた。窓が作業領域から少し
  // はみ出して置かれていると、ポーズが変わるたびに窓が内側へ引き戻されて
  // 「ポーズが変わったら窓の位置が変わる」ように見えた（実機報告
  // 2026-12-08）。同値送信を止めれば、ポーズ切替は窓の形状・位置に
  // 一切関与しなくなる（実サイズが変わる時だけ従来どおり送る）。
  // fix108: main へは物理px（内部座標 × uiScale）で送る。dedupe の比較も
  // 送信値で行うので、倍率が変われば（WIN_W/WIN_H が同じでも）送り直される。
  // uiScale = 1 の時は従来と完全に同じ値・同じ送信列になる。
  const sw = Math.round(WIN_W * uiScale), sh = Math.round(WIN_H * uiScale);
  // fix134: 幾何が確定する前（モジュール評価直後の layout や、起動時
  // 同期の途中）は main へサイズを送らない。旧モード3の形は、この
  // 暫定幾何で変形して窓が一角だけになる事故を起こした。形は廃止
  // したが、報告自体も確定値だけにする（geometryReady は
  // applyFrameSkin の先頭で立つ）。
  if (geometryReady && (!lastSentWinSize || lastSentWinSize.w !== sw || lastSentWinSize.h !== sh)) {
    lastSentWinSize = { w: sw, h: sh };
    api.setSize(sw, sh);
  }
  layoutBlockX();   // fix137: WIN_W / dollWCur が動いたらブロックの横位置も追随させる（layout 経由の呼び出しでは冗長だが無害）
  // fix134: 旧モード3（動画だけの形）用のプレイヤー矩形の main 通知は、
  // 形の廃止に伴い削除した。窓の矩形は常にこちらの layout が決める。
}
let lastSentWinSize = null;   // fix103: main へ最後に送った窓サイズ {w,h}（同値の再送防止）
let geometryReady = false;    // fix134: スキン確定（applyFrameSkin）までは main へ幾何を報告しない
// ===== fix129: 窓枠画像の自作追加（テンプレート方式） =====
// ビクトリアン枠の絵だけを、userData/frames/ に置いたユーザー PNG に
// 差し替える。幾何（ARTS.victorian / BTNS.victorian / FT / skinML）は
// 一切変えないため、宝石・タッセルの当たり判定、ドールの立ち位置、
// プレイヤー矩形は従来と完全に同じになる。選択は cfg.frameImage
// （ファイル名。null = 既定のビクトリアン）に保存する。
// [fix129-frame-begin]
// テンプレートのキャンバス（ARTS.victorian と同一寸法）。ユーザー画像
// は「このキャンバスに描かれた絵」として扱う: 表示サイズはレイアウト
// が ARTS.victorian から決めるため、画素数が違っても縦横比が同じなら
// そのまま正しく合う（例: 2倍の 1638x874 で描いてもよい）。縦横比が
// 違う画像は、穴の位置がずれて動画に被る等の実害が出るため受け付け
// ない（選択時に弾き、既定にも戻さない＝現在の選択を維持する）。
const FRAME_CANVAS129 = { w: 819, h: 437 };
function frameAspectOk129(w, h) {
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
  const want = FRAME_CANVAS129.w / FRAME_CANVAS129.h;
  return Math.abs(w / h - want) <= want * 0.01;
}
// cfg.frameImage の正規化: frames/ 直下の .png ファイル名だけを受け、
// それ以外（型違い・区切り文字・拡張子違い）は null（既定）に倒す。
function frameImageSettingFor129(c) {
  const v = c ? c.frameImage : null;
  return (typeof v === 'string' && /\.png$/i.test(v) && !/[\\/]/.test(v) && v !== '.' && v !== '..') ? v : null;
}
// メニュー表示名: 拡張子を除いた部分。null は既定のビクトリアン。
function frameLabelOf129(name) { return name == null ? 'ビクトリアン' : name.replace(/\.png$/i, ''); }
// [fix129-frame-end]
let userFrameURL = null;    // 適用中のユーザー枠の blob URL（無ければ null）
let userFrameName = null;   // 適用中のユーザー枠のファイル名
// ユーザー枠を読み込んで適用する。成功したら true。失敗時は現在の
// 表示を一切変えず false を返す（呼び出し側が手動選択か起動時かで
// 後始末を分ける）。
async function loadUserFrame129(name) {
  if (!window.api || !api.getFrame) return false;
  let r = null;
  try { r = await api.getFrame(name); } catch { r = null; }
  if (!r || !r.data) { plog('fix129: frame image not readable: ' + name); return false; }
  if (!frameAspectOk129(r.w, r.h)) { plog('fix129: frame image aspect mismatch: ' + name + ' (' + r.w + 'x' + r.h + ', want ratio ' + FRAME_CANVAS129.w + ':' + FRAME_CANVAS129.h + ')'); return false; }
  let url = null;
  try { url = URL.createObjectURL(new Blob([r.data], { type: 'image/png' })); } catch { return false; }
  if (userFrameURL) { try { URL.revokeObjectURL(userFrameURL); } catch { /* 戻し失敗は無害 */ } }
  userFrameURL = url; userFrameName = name;
  applyFrameSkin();   // 絵だけ差し替わる（幾何は不変）
  return true;
}
// ユーザー枠の適用をやめて既定のビクトリアンに戻す。
function clearUserFrame129() {
  if (userFrameURL) { try { URL.revokeObjectURL(userFrameURL); } catch { /* 戻し失敗は無害 */ } }
  userFrameURL = null; userFrameName = null;
}
// 枠の絵の選択（メニューからの単一の変更経路）。name = null は既定。
// 読み込みに失敗した場合は選択を変えず、トーストで理由を知らせる。
async function setFrameImage129(name) {
  if (name == null) {
    clearUserFrame129();
    if (cfg.frameImage != null) { cfg.frameImage = null; save(); }
    applyFrameSkin();
    refreshFrameMenu129();
    say('枠の絵: ' + frameLabelOf129(null));
    return;
  }
  if (userFrameName === name && cfg.frameImage === name) { refreshFrameMenu129(); return; }   // 適用済みなら何もしない
  const okLoad = await loadUserFrame129(name);
  if (!okLoad) { say('窓枠画像が使えません（テンプレートと同じ縦横比のPNGにしてください）', 6000); refreshFrameMenu129(); return; }
  cfg.frameImage = name; save();
  refreshFrameMenu129();
  say('枠の絵: ' + frameLabelOf129(name));
}
// 起動時: 保存済みの選択を復元する。ファイルが消えた/壊れた/縦横比が
// 合わない場合は、既定のビクトリアンへ安全に戻し、選択も消してログと
// トーストで知らせる（ポーズフォルダのフォールバックと同じ流儀）。
async function restoreUserFrame129() {
  const name = frameImageSettingFor129(cfg);
  if (cfg.frameImage !== name) { cfg.frameImage = name; save(); }   // 壊れた保存値の正規化
  if (!name) { refreshFrameMenu129(); return; }
  const okLoad = await loadUserFrame129(name);
  if (!okLoad) {
    plog('fix129: saved frame image unusable, fell back to victorian: ' + name);
    clearUserFrame129();
    cfg.frameImage = null; save();
    applyFrameSkin();
    say('選択中の窓枠画像が使えないため、既定の窓枠に戻しました', 6000);
  }
  refreshFrameMenu129();
}
function applyFrameSkin() {
  geometryReady = true;   // fix134: スキンが確定するここで初めて、main への幾何報告（サイズ）を解禁する
  // fix54: シンプルモード（枠なし）。装飾（枠絵・クレスト・カーテン・装飾ボタン）を一切出さず、
  // 動画は小さい余白だけを持つ質素な矩形にし、操作は動画の下のコントロールバーで行う。
  // 幾何は専用の小さい値（FT=10 / skinML=0 / FB=余白8）に切り替える。動画は 480x270 のまま。
  simpleMode = viewMode() === 'simple';
  document.body.classList.toggle('simple', simpleMode);   // fix80: シンプル時の文字縁取り（index.html の body.simple ルール）用
  if (simpleMode) {
    curSkin = 'victorian';   // ARTS/BTNS の参照先を安定させるためだけ（装飾自体は出さない）
    videoW = 480; videoH = 270; FT = 10; skinML = 0; FB = SIMPLE.margin;
    $('#frameSvg').style.display = 'none';
    $('#crest').style.display = 'none';
    $('#frameImg').hidden = true;
    $('#curtain').hidden = true;
    $('#frame').style.boxShadow = 'none';
    $('#player').style.boxShadow = '0 2px 12px rgba(0,0,0,.45)';
    $('#ctlbar').hidden = false;
    refreshCtlPlay();   // fix81: バーを出す時に再生/一時停止ボタンの表示を現在の状態へ揃える
    layout();
    if (player && player.setSize) player.setSize(videoW, videoH);
    try { applyFraming(); } catch { /* モデル未読込時は applyFraming 側で早期returnする */ }
    return;
  }
  FB = CFG.border;
  $('#frame').style.boxShadow = '';
  $('#player').style.boxShadow = '';
  $('#ctlbar').hidden = true;
  const skin = ['victorian'].includes(cfg.frameSkin) ? cfg.frameSkin : 'victorian';   // 既定はビクトリアン
  curSkin = skin;
  for (const el of [$('#frame'), $('#crest')]) { el.classList.remove('skin-black', 'skin-white'); el.classList.add('skin-' + (skin === 'white' ? 'white' : 'black')); }
  $('#frameSvg').style.display = ARTS[skin] ? 'none' : '';
  $('#crest').style.display = (ARTS[skin] || skin === 'curtain') ? 'none' : '';
  $('#frameImg').hidden = !ARTS[skin];
  if (ARTS[skin]) $('#frameImg').src = ARTS[skin].src;
  // fix129: ユーザー枠が適用中なら、ビクトリアンの絵の代わりにその
  // 画像を出す。差し替えるのは src だけで、配置・寸法・ボタン位置は
  // ARTS.victorian / BTNS.victorian のまま（絵だけが替わる）。
  if (skin === 'victorian' && userFrameURL) $('#frameImg').src = userFrameURL;
  $('#curtain').hidden = skin !== 'curtain';
  if (skin === 'victorian') { videoW = 480; videoH = 270; FT = 60; skinML = 131; }
  else { videoW = CFG.videoW; videoH = CFG.videoH; FT = FY; skinML = skin === 'curtain' ? 58 : 0; }
  layout();
  if (player && player.setSize) player.setSize(videoW, videoH);
  try { applyFraming(); } catch { /* モデル未読込時は applyFraming 側で早期returnする */ }
}
layout();
$('#frameImg').addEventListener('error', () => say('窓枠の画像が読み込めません', 8000));

const say = (t, ms = 2500) => { toast.textContent = t; toast.style.opacity = 1; clearTimeout(say.t); say.t = setTimeout(() => toast.style.opacity = 0, ms); };
addEventListener('error', e => { say('エラー: ' + e.message, 10000); plog('window error: ' + e.message + ' | ' + (((e.error && e.error.stack) || '').split('\n').slice(0, 4).join(' <- '))); });   // fix99: 次回の切り分け用にスタックも pointer.log へ残す
addEventListener('unhandledrejection', e => { say('エラー: ' + ((e.reason && e.reason.message) || e.reason), 10000); plog('unhandled rejection: ' + (((e.reason && (e.reason.stack || e.reason.message)) || e.reason) || '')); });   // fix99: 同上
const save = () => api.setCfg(cfg);
const videoId = s => { const m = s.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{11})/) || s.match(/^([\w-]{11})$/); return m && m[1]; };

// [fix108-pure-begin]
// ===== fix108: 全体の大きさ（UIスケール）の純粋ロジック（単体テスト対象） =====
// 配布先の 4K 環境（拡大率100%）では、動画（480x270 固定）だけが相対的に
// 小さくなりドールとのバランスが崩れるため、アプリ全体に一様な倍率を
// 掛ける。倍率は cfg.uiScale = 'auto' | 1 | 1.5 | 2（既定 'auto'）。
// uiScaleSettingFor: 保存値を 'auto' | 1 | 1.5 | 2 に正規化する。
// 数値文字列（'1.5' 等）も受理する。壊れた値は 'auto' に倒す。
function uiScaleSettingFor(c) {
  return 1;   // Web版: 全体の大きさは ×1 固定（保存値は無視）
  const v = c ? c.uiScale : undefined;
  if (v === 'auto' || v == null) return 'auto';
  const n = Number(v);
  return (n === 1 || n === 1.5 || n === 2) ? n : 'auto';
}
// uiScaleAutoFor: 'auto' の実効倍率を作業領域の高さ（物理px）から決める。
// 基準は 1080: FHD の作業高さ（約1040）では必ず 1 になる。
//   高さ 〜1200 → 1 / 〜1800 → 1.5 / それ以上 → 2
// 高さが取れていない（0・NaN・負値）時は 1（従来表示）に倒す。
function uiScaleAutoFor(workHeightDip) {
  const h = Number(workHeightDip);
  if (!Number.isFinite(h) || h <= 0) return 1;
  if (h <= 1200) return 1;
  if (h <= 1800) return 1.5;
  return 2;
}
// uiScaleEffectiveFor: 設定値と作業高さから実効倍率を決める。
function uiScaleEffectiveFor(setting, workHeightDip) {
  return setting === 'auto' ? uiScaleAutoFor(workHeightDip) : setting;
}
// [fix108-pure-end]

// [fix113-pure-begin]
// ===== fix113: 前面モードの純粋ロジック（単体テスト対象） =====
// frontModeFor: 保存値から実効モードを決める。main 側（winlogic.js）と
// 同じ規則の複写（規則を変える時は両方を直すこと）。
// - cfg.frontMode が有効値ならそのまま
// - 旧 cfg.autoHide が明示されていれば移行（true→'behind' / false→'front'）
// - どちらも無ければ 'front'（fix113 の仕様: 既定は常に最前面）
const FRONT_MODES = ['front', 'behind', 'video'];
function frontModeFor(c) {
  if (c && FRONT_MODES.includes(c.frontMode)) return c.frontMode;
  if (c && c.autoHide === false) return 'front';
  if (c && c.autoHide === true) return 'behind';
  return 'front';
}
// coverPauseApplies: 覆い停止を「アプリが止めた」として記録してよい
// プレイヤー状態か。再生中(1)とバッファリング中(3)だけを対象にする。
// ユーザーが自分で止めていた動画（2=一時停止）は対象にしない＝復帰時に
// 勝手に再生しない。
function coverPauseApplies(state) { return state === 1 || state === 3; }
// coverResumeSkips: 覆い停止からの自動再開を見送るべき状態か。
// 終了(0)した動画は再開しない。
function coverResumeSkips(state) { return state === 0; }
// playerRectPhysFor: 窓内プレイヤー矩形を物理px で返す（旧モード3用に
// main へ知らせる幾何。fix134 で報告経路自体は廃止済みで現在は呼び出し
// 元が無いが、幾何の正本として残す）。内部座標（CSS px）× uiScale、
// 左上オフセットは playerRectFor137（ブロック配置）から取る。
// o.side = 'left' の時は左配置の値（ox = dollWCur × uiScale、要 o.dollWCur）。
function playerRectPhysFor(o) {
  const r = playerRectFor137(o.side === 'left' ? 'left' : 'right', {
    fx: o.fx, skinML: o.skinML, fb: o.fb, ft: o.ft,
    videoW: o.videoW, videoH: o.videoH, dollWCur: o.dollWCur || 0
  });
  return {
    ox: Math.round(r.x0 * o.uiScale),
    oy: Math.round(r.y0 * o.uiScale),
    w: Math.round(o.videoW * o.uiScale),
    h: Math.round(o.videoH * o.uiScale)
  };
}
// [fix113-pure-end]

// [fix121-freq-begin]
// ===== fix121: 仕草の頻度（手足と頭だけ）の純粋ロジック（単体テスト対象） =====
// 頻度は「発生頻度そのものの倍率」として定義する:
//   よく動く (often) = ×2 ／ 普通 (normal) = ×1（現行と等価）／
//   たまに (rare) = ×0.5 ／ なし (off) = ×0（自動では一切始まらない）
// 抽選（startGesture）ではカテゴリの重みとして使い、間隔スケジューラ
// （脚の開き・頷き・ポーズの定期切替）では間隔を 1/倍率 にする
// （freqIntervalFor）。ポーズの頻度（cfg.poseFreq）も同じ4段階・倍率で、
// 対象は定期切替の間隔（240秒）だけ（手動切替は無影響）。
// 対象カテゴリは手足 (limb) と頭 (head) だけ:
//   limb = armswing / legswing / tap / tap_back（＋脚の開き）
//   head = tilt（＋頷き）
// それ以外（look / wind / doze / lean）は 'other' で常に重み1＝頻度設定の
// 影響を受けない。視線スケジューラ・ランダム表情・撫で/ホバーの反応は
// この仕組みの外（従来どおり）。
const FREQ_LEVELS = ['often', 'normal', 'rare', 'off'];
function freqLevelFor(saved) { return FREQ_LEVELS.includes(saved) ? saved : 'normal'; }
function freqFactorOf(level) {
  switch (freqLevelFor(level)) {
    case 'often': return 2;
    case 'rare': return 0.5;
    case 'off': return 0;
    default: return 1;
  }
}
const FREQ_LIMB_GESTURES = ['armswing', 'legswing', 'tap', 'tap_back'];
function gestureCategoryOf(name) {
  if (FREQ_LIMB_GESTURES.includes(name)) return 'limb';
  if (name === 'tilt') return 'head';
  return 'other';
}
// 抽選: 候補名の配列からカテゴリ別倍率を重みにして1つ選ぶ純粋関数。
// rand は 0..1 の乱数（テスト注入用）。全候補の重みが 0 なら null
// （何も始めない）。両カテゴリとも普通（倍率1）なら一様抽選と等価。
function pickGestureFreq(names, limbLevel, headLevel, rand) {
  const lf = freqFactorOf(limbLevel), hf = freqFactorOf(headLevel);
  let total = 0;
  const ws = names.map(n => {
    const c = gestureCategoryOf(n);
    const w = c === 'limb' ? lf : c === 'head' ? hf : 1;
    total += w; return w;
  });
  if (total <= 0) return null;
  let r = rand() * total;
  for (let i = 0; i < names.length; i++) { r -= ws[i]; if (r < 0) return names[i]; }
  return names[names.length - 1];
}
// 間隔スケジューラ用: [min, max] から引いた間隔 raw を頻度倍率で割る。
// 倍率 0（なし）の時は Infinity＝自動では二度と発火しない。
function freqIntervalFor(raw, level) {
  const f = freqFactorOf(level);
  return f <= 0 ? Infinity : raw / f;
}
// [fix121-freq-end]

// [fix71-pure-begin]
// ===== fix71: 動画まわりの純粋ロジック（DOM/プレイヤーには触らない。単体テスト対象） =====
// parseYouTubeUrl: 文字列の中から YouTube の URL を1つ抜き出し、
// { url, videoId, list, share } を返す。YouTube の URL が無ければ null。
// 対象は watch / playlist / shorts / embed / live / youtu.be。
// list / v などのパラメータ抽出は本関数に一本化する（fix97）。main.js の
// CLIP_YT_RE は候補の切り出しだけを行い、対象範囲を本関数に揃える
// （プロセスが別なので正規表現だけ二重定義）。
// fix97: スキーム無しの貼り付け（youtube.com/playlist?list=… など）も
// 受け付ける。パラメータは文字列マッチではなく URL としてパースして
// 取り出すので、並び順や余分なパラメータ（si / index 等）に左右されない。
// share は「動画の共有リンクらしい」印（youtu.be 形式、または共有追跡用
// の si パラメータ付き）。共有リンクにはプレイリスト情報が原理的に
// 含まれないため、プレイリスト登録時の案内文の出し分けに使う。
// fix139: isValidListId: プレイリスト ID として正当な値か。文字列で
// [\w-]+ に一致し、長さ2以上あり、かつ JS の値が文字列化されただけの
// ゴミ値（'undefined' / 'null'）でないこと。実在の ID（PL… / UU… /
// RD… / OL… / WL / LL 等）はすべてこれを満たす。一部の共有フローや
// リンク生成では list=undefined のような壊れた URL が実際に流通して
// おり、従来は [\w-]+ に一致するとして正規の ID と区別がつかず、
// cfg.playlist や登録枠にそのまま保存されて伝播し続けていた
// （実機報告 2026-12-09: 「undefined というプレイリストがずっと
// 登録される」）。検証は本関数に一本化し、流入（parseYouTubeUrl）・
// 読み出し（playlistSlots）・書き込み（登録系）・起動時の掃除の
// すべてで使う。
function isValidListId(v) {
  if (typeof v !== 'string' || v.length < 2) return false;
  if (!/^[\w-]+$/.test(v)) return false;
  const s = v.toLowerCase();
  return s !== 'undefined' && s !== 'null';
}
// fix140: プレイリスト ID の種類分類。ID の形が正しくても、種類によっては
// 埋め込みプレイヤーで連続再生できないものがある（実機相当の実プレイヤー
// 検証 work-fix140/rdtest で確認）:
//   - 'mix' … RD…（ミックス／ラジオ。自動生成）。ただし RDCLAK… は
//     YouTube Music の固定リストなので除く（再生できる可能性あり・未検証）。
//     playlist?list=RD… のページ自体が「This playlist type is unviewable」
//     を返し、loadPlaylist({list:'RD…'}) は実プレイヤーで無言で何も
//     起きず、前に読み込んだプレイリストがそのまま再生され続ける
//     （実機報告 2026-12-09「前の URL を永遠に保持して投入してる」の正体）。
//   - 'account' … LL（高評価）/ WL（後で見る）。持ち主のアカウントで
//     ないと読めない種類で、アプリ（未ログイン埋め込み）からは開けない。
//   - 'playlist' … 上記以外の通常プレイリスト（PL / UU / OLAK 等）。
//   - 'invalid' … isValidListId を満たさない壊れた値。
function isMixListId(v) { return typeof v === 'string' && /^RD(?!CLAK)/.test(v); }   // RDCLAK は固定リストの可能性があるため mix 扱いしない（未検証）
function isAccountListId(v) { return v === 'LL' || v === 'WL'; }
function classifyListId(v) {
  if (!isValidListId(v)) return 'invalid';
  if (isMixListId(v)) return 'mix';
  if (isAccountListId(v)) return 'account';
  return 'playlist';
}
// fix140: ミックスの種動画 ID。URL の v= があればそれ、無ければ
// list が「RD＋11文字の動画ID」の形なら list.slice(2) を使う。
// RDMM… 等、種が特定できない形では null。
function mixSeedVideoId(info) {
  if (!info) return null;
  if (info.videoId) return info.videoId;
  if (info.list && /^RD[\w-]{11}$/.test(info.list)) {
    const s = info.list.slice(2);
    if (/^[\w-]{11}$/.test(s)) return s;
  }
  return null;
}
function parseYouTubeUrl(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/(?<![\w.\/=-])(?:https?:\/\/)?(?:(?:www\.|m\.|music\.)?youtube\.com\/(?:watch|playlist|shorts\/|embed\/|live)|youtu\.be\/)[^\s<>"']*/i);
  if (!m) return null;
  let raw = m[0].replace(/[^\x21-\x7E]+$/, '');   // 末尾に付いた全角句読点などを落とす
  while (raw.endsWith(')') && !raw.includes('(')) raw = raw.slice(0, -1);
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { return null; }
  const host = u.hostname.toLowerCase();
  const isShort = host === 'youtu.be';
  if (!isShort && !/^(?:www\.|m\.|music\.)?youtube\.com$/.test(host)) return null;   // notyoutube.com などの紛れ込みを弾く
  const listRaw = u.searchParams.get('list');
  const list = listRaw && isValidListId(listRaw) ? listRaw : null;   // fix139: 'undefined' 等の壊れた ID は「リスト無し」として捨てる
  let videoId = null;
  if (isShort) {
    const pm = u.pathname.match(/^\/([\w-]{11})/);
    if (pm) videoId = pm[1];
  } else if (u.pathname === '/watch' || u.pathname === '/playlist') {
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) videoId = v;
  } else {
    const pm = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/);
    if (pm) videoId = pm[1];
  }
  const share = isShort || u.searchParams.has('si');
  const kind = classifyListId(list);   // fix140: 種類分類（mix / account / playlist / invalid）を一緒に返す
  return { url: raw, videoId, list, share, mix: kind === 'mix', accountOnly: kind === 'account', listKind: kind };
}
// resumeIndexFor: 保存済みレジューム（{list, index}）がこのプレイリストの
// ものなら開始インデックス（1以上）を、そうでなければ 0（先頭から）を返す。
function resumeIndexFor(resume, listId) {
  return (resume && resume.list === listId && Number.isFinite(resume.index) && resume.index > 0)
    ? Math.floor(resume.index) : 0;
}
// skipCodeEligible: 自動スキップの対象にする YouTube エラーコードか。
// 100 = 動画が無い/削除、101/150 = 埋め込み禁止（150 は 101 の別経路）。
// 2（引数不正）や 5（プレイヤー内部エラー）は一過性の可能性があるので対象外。
function skipCodeEligible(code) { return code === 100 || code === 101 || code === 150; }
// clipInfoUsableFor (fix110): クリップボード検知で拾った URL の解析結果が
// 「読み込みに使える」か。main の CLIP_YT_RE は watch / playlist /
// shorts / embed / live / youtu.be の入口までしか見ないため、v や list が
// 無い・ID が短い等の URL も候補として届く。parseYouTubeUrl はその場合も
// { videoId: null, list: null } を返すので、ここで使えるかを判定する。
// 使えないものは「読み込めるふり」をせず、エラー表示に回す（onClipUrl）。
function clipInfoUsableFor(info) { return !!(info && (info.videoId || info.list)); }
// [fix71-pure-end]

// [fix72-pure-begin]
// ===== fix72: プレイヤー操作バーの純粋ロジック（単体テスト対象） =====
// playerControlsValue: cfg.playerControls から playerVars.controls の値を決める。
// 既定（未設定 = null/undefined）は表示 = 1。明示的に false の時だけ 0（非表示）。
// これは YouTube 側の仕様ではなく、従来アプリ側が controls: 0 で消していた
// だけなので、1 に戻せば標準のシークバー等がプレイヤー内に出る。
function playerControlsValue(c) { return (c && c.playerControls === false) ? 0 : 1; }
// [fix72-pure-end]

// [fix73-pure-begin]
// ===== fix73: プレイヤー操作の API 方式化の純粋ロジック（単体テスト対象） =====
// 実機で確認された問題: shield＋注入クリック方式では、1回目の注入が
// iframe 側の活性化に食われて再生/停止もシークも実質ダブルクリックに
// なり、シークバーのドラッグは窓移動になってしまっていた。
// fix73 ではプレイヤー上の押下をゾーンに分け、頻度の高い操作を
// IFrame API（playVideo / pauseVideo）で肩代わりする。
// ゾーンの定義（プレイヤー矩形内の縦位置 localY、矩形の高さ h に対して）:
//   'body'    … ボタン行より上。クリックで API 再生/停止トグル。
//   'buttons' … 下端から SEEK_BAND_BOTTOM_OFF px 未満のボタン行
//               （音量/設定/全画面など YouTube 内 UI）。従来の注入クリックのまま。
// 操作バー非表示（controls: 0）の時は帯自体が無いので全体が 'body'。
// fix74: 当初あった 'seek' 帯（下端 26〜46px の帯でのクリック/ドラッグ
// シーク）は実機で機能しなかった（つまみやジャンプを狙っても再生/
// 一時停止トグルが優先され、シークできなかった）ため廃止した。
// シークは矢印キー方式（fix74 純粋ブロック）に移行し、帯だった領域は
// 'body'（トグル）として扱う。
const SEEK_BAND_BOTTOM_OFF = 26;   // ボタン行の高さ（プレイヤー下端からの距離 px。これより下はボタン行）
const PRESS_CLICK_PX = 5;          // 押下→解放の移動がこれ以下なら「クリック」（窓ドラッグ判定と同じ閾値）
function pressZoneFor(localY, h, controlsOn) {
  if (!controlsOn) return 'body';
  if (localY >= h - SEEK_BAND_BOTTOM_OFF) return 'buttons';
  return 'body';
}
// isClickMove: 押下→解放の移動量がクリックの範囲内か
function isClickMove(dx, dy) { return Math.hypot(dx, dy) <= PRESS_CLICK_PX; }
// toggleActionFor: IFrame API の状態コード → トグルの向き。
// 1=再生中 / 3=バッファリング中 は「再生側」として一時停止、
// それ以外（0=終了 / 2=一時停止 / 5=頭出し / -1=未開始）は再生。
function toggleActionFor(state) { return (state === 1 || state === 3) ? 'pause' : 'play'; }
// ctlPlayLabelFor: fix81: シンプルモードのコントロールバーの再生/一時停止
// ボタンの表示。トグルの向きと対になる（押すと一時停止になる状態＝再生側
// なら ⏸、押すと再生になる状態なら ▶）。
function ctlPlayLabelFor(state) { return toggleActionFor(state) === 'pause' ? '⏸' : '▶'; }
// [fix73-pure-end]

// [fix74-pure-begin]
// ===== fix74: 矢印キーシークの純粋ロジック（単体テスト対象） =====
// fix73 のシーク帯（マウスでのクリック/ドラッグシーク）が実機で機能
// しなかったため、ユーザー提案により「ポインターが動画に乗っている
// 時だけ矢印キーでシークする」方式に切り替えた。効かせる条件は:
//   - アプリのウィンドウにフォーカスがある（他アプリ作業中の矢印
//     キーを奪わない。グローバルショートカット登録は使わない）
//   - ポインターがプレイヤー矩形の上にある
//   - テキスト入力欄にフォーカスが無い（矢印は文字編集に使う）
//   - 動画の総時間が取れている（未読込・ライブ等では何もしない）
// ↑/↓ の音量操作は fix75 で追加した（[fix75-pure] 側を参照）。
const KEY_SEEK_STEP = 5;   // 1回のキー操作でのシーク量（秒）
// keySeekDeltaFor: キー → 相対シーク量（秒）。対象外のキーは 0。
function keySeekDeltaFor(key) {
  if (key === 'ArrowLeft') return -KEY_SEEK_STEP;
  if (key === 'ArrowRight') return KEY_SEEK_STEP;
  return 0;
}
// keySeekAllowed: 矢印キーシークが効く条件の判定。
// st = { key, focused, hovering, editing, duration }。
// 全て満たした時だけ true（＝この時だけ既定動作も抑止する）。
function keySeekAllowed(st) {
  if (!st || keySeekDeltaFor(st.key) === 0) return false;
  if (!st.focused || !st.hovering || st.editing) return false;
  if (!Number.isFinite(st.duration) || st.duration <= 0) return false;
  return true;
}
// keySeekTargetFor: 現在時刻＋シーク量を 0..総時間 にクランプした
// 絶対時刻（秒）を返す。総時間が取れない場合は null（何もしない）。
function keySeekTargetFor(cur, delta, duration) {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const c = Number.isFinite(cur) ? cur : 0;
  return Math.min(Math.max(c + delta, 0), duration);
}
// editingTargetFor: 要素（風オブジェクト）がテキスト入力欄かどうか。
// 実 DOM 要素でも { tagName, isContentEditable } だけを持つ偽物でも判定できる。
function editingTargetFor(el) {
  if (!el) return false;
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable === true;
}
// fmtSeekTime: 秒 → "m:ss"（1時間以上は "h:mm:ss"）。トースト表示用。
// 不正な値は 0 として扱う。
function fmtSeekTime(sec) {
  const s = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m);
  return (h > 0 ? h + ':' : '') + mm + ':' + String(ss).padStart(2, '0');
}
// [fix74-pure-end]

// [fix106-pure-begin]
// ===== fix106: 単発動画の続きから再生＋早戻しクリックゾーンの純粋ロジック =====
// --- 続きから再生（プール動画の再生位置レジューム） ---
// プレイリストには fix71 のレジューム（インデックス復元）があるが、プール
// （単発）動画には「何秒目まで見たか」の復元が無かった。fix106 では
// cfg.videoResume = { 動画ID: 秒 } に位置を保存し、同じ動画を次に読み
// 込んだ時に続きから始める。保存・復元の条件判定をここに集約する。
// videoResumeEnabledValue: cfg.videoResumeEnabled からトグルの有効/無効を
// 決める。既定（未設定）は ON（playerControlsValue と同じ流儀で、明示的に
// false の時だけ OFF）。
function videoResumeEnabledValue(c) { return !(c && c.videoResumeEnabled === false); }
const RESUME_MIN_SEC = 10;          // これ未満しか進んでいない動画は続き扱いしない（誤爆防止）
const RESUME_END_MARGIN_SEC = 15;   // 終わり際の判定1: 残り時間がこれ以上あれば続き可
const RESUME_END_RATIO = 0.95;      // 終わり際の判定2: 進行率がこれ未満なら続き可（短い動画向け）
const RESUME_MAX_ENTRIES = 100;     // 保存件数の上限（古いものから捨てる）
// resumeTargetFor: 保存位置 saved（秒）と総時間 duration から、復元すべき
// 位置を返す。復元しない場合は null。条件は「十分進んでいる（RESUME_
// MIN_SEC 以上）」かつ「終わり際でない（残り RESUME_END_MARGIN_SEC 以上
// or 進行率 RESUME_END_RATIO 未満）」。総時間が取れない（ライブ等）場合は
// 終わり際の判定ができないので復元しない。
function resumeTargetFor(saved, duration) {
  if (!Number.isFinite(saved) || saved < RESUME_MIN_SEC) return null;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (saved >= duration) return null;
  if (!((duration - saved) >= RESUME_END_MARGIN_SEC || saved < duration * RESUME_END_RATIO)) return null;
  return saved;
}
// resumeStorableFor: 現在位置 pos を保存する価値があるか。復元条件を満たす
// 位置だけを保存する（先頭付近・終わり際は保存しない＝古い保存があれば
// 消す側に働く）。総時間が取れない時は位置だけでは終わり際が分からない
// ので、十分進んでいれば保存する（復元時に改めて判定する）。
function resumeStorableFor(pos, duration) {
  if (!Number.isFinite(pos) || pos < RESUME_MIN_SEC) return false;
  if (!Number.isFinite(duration) || duration <= 0) return true;
  return resumeTargetFor(pos, duration) != null;
}
// resumeRecorded: map（{動画ID: 秒}）に pos を記録した新しい map を返す。
// 変化が無い場合は null（呼び出し側は保存を省ける）。記録した動画は
// 「最も新しい」扱いになり、上限を超えた分は古いものから捨てる。
// 保存価値の無い位置（先頭付近・終わり際）の場合は、その動画の保存を
// 消した map を返す（無ければ null）。
function resumeRecorded(map, videoId, pos, duration) {
  const m = (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
  if (!videoId) return null;
  if (!resumeStorableFor(pos, duration)) {
    if (!(videoId in m)) return null;
    const out = { ...m }; delete out[videoId]; return out;
  }
  const prev = m[videoId];
  if (Number.isFinite(prev) && Math.abs(prev - pos) < 1) return null;   // 1秒未満の変化は保存しない
  const out = { ...m };
  delete out[videoId];   // 挿入順を最新へ（文字列キーは挿入順が保たれる）
  out[videoId] = pos;
  const keys = Object.keys(out);
  for (let i = 0; i < keys.length - RESUME_MAX_ENTRIES; i++) delete out[keys[i]];
  return out;
}
// resumeForgotten: map からその動画の保存を消した新しい map を返す。
// 保存が無ければ null。
function resumeForgotten(map, videoId) {
  const m = (map && typeof map === 'object' && !Array.isArray(map)) ? map : {};
  if (!videoId || !(videoId in m)) return null;
  const out = { ...m }; delete out[videoId]; return out;
}
// --- 早戻しクリックゾーン（壁側） ---
// 【ユーザー訂正 2026-12-08】ゾーンはプレイヤー上ではない。プレイヤーの
// 左側にある壁エリア（左マージン: カーテン/壁紙が見える帯）の左部分が
// 対象で、プレイヤー領域のクリックは従来どおり再生/一時停止のみ。
// 幾何（ウィンドウ内座標）: x がプレイヤー左端（FX + skinML + FB）より
// 左、かつ y が枠の縦範囲（FT 〜 FT+FH）の中。ビクトリアン枠では左帯は
// 約165px 幅になる。シンプルモードでは左帯が約18px しかなく実質的に
// ゾーンは存在しない（枠モード専用の操作として扱う）。
// ゾーン内のクリック（実行時側の wallPress 節）:
//   シングルクリック = −5秒（矢印キー ← と同量・同じトースト）
//   ダブルクリック   = 頭出し（0秒）
// ダブルクリック判定のためにクリックを遅延させない割り切りのため、
// 1回目で即 −5秒し、REWIND_DBLCLICK_MS 以内の2回目で 0秒へ飛ぶ。
// ドラッグ（枠帯からの窓移動を含む）は移動量でクリックと区別し、
// ドールに重なる地点（座りポーズで脚が左下帯へ伸びる場合など）は
// pick() で除外して従来のドール操作を優先する。
const REWIND_DBLCLICK_MS = 350;
// wallZoneFor: 点 (x, y) が壁側の早戻しゾーン内か。r は
// { left, top, bottom }（left = プレイヤー左端、top/bottom = 枠の縦範囲）。
function wallZoneFor(x, y, r) {
  if (!r) return false;
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < r.left && y >= r.top && y < r.bottom;
}
// rewindClickActionFor: 前回のゾーン内クリック時刻 lastAt と今回 now から、
// 今回のクリックの意味を決める。間隔が REWIND_DBLCLICK_MS 以内なら
// ダブルクリック（'head'＝頭出し）、そうでなければ通常の早戻し（'back'）。
function rewindClickActionFor(now, lastAt) {
  return (Number.isFinite(now) && Number.isFinite(lastAt) && now - lastAt >= 0 && now - lastAt <= REWIND_DBLCLICK_MS) ? 'head' : 'back';
}
// [fix106-pure-end]

// [fix75-pure-begin]
// ===== fix75: メニュー整理と操作系の見直しの純粋ロジック（単体テスト対象） =====
// (a) 音量キー: fix74 の矢印キーシークと同じ条件（ポインターがプレイヤー上
// ＋ウィンドウにフォーカス＋テキスト入力欄でない）で ↑/↓ を音量に使う。
// メニューにあった音量項目は廃止し、音量変更はこのキー操作だけにした。
const KEY_VOLUME_STEP = 5;   // 1回のキー操作での音量変化（0〜100 のうち）
function keyVolumeDeltaFor(key) {
  if (key === 'ArrowUp') return KEY_VOLUME_STEP;
  if (key === 'ArrowDown') return -KEY_VOLUME_STEP;
  return 0;
}
// keyVolumeAllowed: 音量キーが効く条件の判定（st = { key, focused, hovering, editing }）。
function keyVolumeAllowed(st) {
  if (!st || keyVolumeDeltaFor(st.key) === 0) return false;
  return !!st.focused && !!st.hovering && !st.editing;
}
// keyVolumeApply: 現在値＋変化量を 0〜100 にクランプする。不正な現在値は 50 とみなす。
function keyVolumeApply(cur, delta) {
  const c = Number.isFinite(cur) ? cur : 50;
  return Math.min(100, Math.max(0, c + delta));
}
// (b) 相対タイマー（fix53 の HH:MM アラームの置き換え）: 「3分後」のような
// 相対指定にする。分の解釈・状態生成・発火判定だけを純粋関数にする。
// parseTimerMinutes: '3' / '0.5' のような分単位の数値だけを受け付ける。
// 0 以下・24時間超・数値でないものは null（不正）。
function parseTimerMinutes(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const n = parseFloat(s);
  return (n > 0 && n <= 1440) ? n : null;
}
function timerCreate(now, min) { return { until: now + Math.round(min * 60000), minutes: min }; }
function timerFired(st, now) { return !!st && now >= st.until; }
// (c) ポーズグループの選択と移行（fix116）: 選択は cfg.poseGroup に
// 「グループのフォルダ名」そのままで保存する。fix82〜115 の cfg.poseStyle
// （カテゴリ key / 'list:<名前>'）と、さらに旧い cfg.poseMode からは、
// 初回に下の対応で移行する（フォルダ名は fix104 の初期フォルダ名）。
// [fix116-group-begin]
// 旧スタイル key → 初期フォルダ名（fix104 のカテゴリフォルダ名）
const LEGACY_STYLE_GROUPS = {
  'stand-cool': '立ち：かっこいい',
  'stand-gentle': '立ち：おしとやか',
  'sit-cool': '座り：かっこいい',
  'sit-gentle': '座り：おしとやか',
};
const DEFAULT_POSE_GROUP = '立ち：かっこいい';
// 選択の移行（純粋関数）。saved = cfg.poseGroup（新形式。フォルダ名）、
// legacyStyle = cfg.poseStyle（旧形式）、legacyMode = cfg.poseMode
// （fix65〜81）。優先順は 新形式 → リスト選択（フォルダ名がそのまま
// グループ名）→ カテゴリ key → poseMode。どれでも決まらなければ既定。
function poseGroupNormalize(saved, legacyStyle, legacyMode) {
  if (typeof saved === 'string' && saved.length) return saved;
  const ln = (typeof legacyStyle === 'string' && legacyStyle.indexOf('list:') === 0 && legacyStyle.length > 5) ? legacyStyle.slice(5) : null;
  if (ln) return ln;
  if (LEGACY_STYLE_GROUPS[legacyStyle]) return LEGACY_STYLE_GROUPS[legacyStyle];
  if (legacyMode === 'tall' || legacyMode === 'sit') return '座り：かっこいい';
  return DEFAULT_POSE_GROUP;
}
// main の poses/ 走査の戻り値を正規化する。現行は
// { files: [...], groups: [{ name, files: [...] }] }。fix94〜115 の
// { lists: [...] } 形式や壊れた値でも落ちないように受ける。
function normalizeGroupScan(s) {
  const vrmaOnly = arr => (Array.isArray(arr) ? arr : []).filter(f => typeof f === 'string' && /\.vrma$/i.test(f));
  if (Array.isArray(s)) return { files: vrmaOnly(s), groups: [] };
  if (s && Array.isArray(s.files)) {
    const raw = Array.isArray(s.groups) ? s.groups : (Array.isArray(s.lists) ? s.lists : []);
    const seen = new Set(); const groups = [];
    for (const l of raw) {
      if (!l || typeof l.name !== 'string' || !l.name || seen.has(l.name)) continue;
      seen.add(l.name);
      groups.push({ name: l.name, files: vrmaOnly(l.files) });
    }
    return { files: vrmaOnly(s.files), groups };
  }
  return { files: [], groups: [] };
}
// プール（ポーズ ID の配列）をグループ所属で絞る。groupOf は id ->
// グループ名（直下プール・マニフェスト由来は未登録＝ undefined）。
function filterPoolByGroup(ids, groupOf, name) {
  return (ids || []).filter(id => groupOf[id] === name);
}
// グループが選択可能か（フォルダ走査が正本: 中身がそのまま有効/無効に
// なる。fix94/104 と同じ流儀）。scan は normalizeGroupScan 済み、
// 未取得（null）の間は「あるものとして扱う」（起動直後の誤った
// グレーアウトを避ける）。
function groupAvailableFrom(scan, name) {
  if (!scan) return true;
  const g = (scan.groups || []).find(x => x.name === name);
  return !!g && g.files.length > 0;
}
// 選択中グループが使えない時の戻り先: 中身のある最初のグループ
// （無ければ null）。
function firstAvailableGroup(scan) {
  if (!scan) return null;
  const groups = scan.groups || [];
  const g = groups.find(x => x.files.length > 0);
  if (g) return g.name;
  // ポーズのあるグループが無い場合でも、直下プールにポーズがあれば
  // 回転はプールで回るので、先頭グループを復帰先にする（✓ の置き場）。
  if ((scan.files || []).length && groups.length) return groups[0].name;
  return null;
}
// [fix116-group-end]
// fix104 のカテゴリ定義（BUILTIN_STYLE_CATS 等）と fix94 のリスト純粋
// 関数群は、fix116 で上の [fix116-group-begin] のグループ方式に吸収した
// ため削除した。姿勢はフォルダではなくポーズごとの実測分類（fix80）が
// 決め、スタイルの概念は UI から消えた。
// (d) 頭チラ見の角度ランダム（項目5）: 発生ごとに通常目標の 40%〜100% を
// 抽選する係数。浅いチラ見としっかりしたチラ見が混ざるようにする。
function glanceAngleFactor(rng) {
  const r = Number.isFinite(rng) ? Math.min(1, Math.max(0, rng)) : 0;
  return 0.4 + r * 0.6;
}
// (e) 撫で中の視線 head 重みの保持（項目6）: 撫で開始時点の head 重みを
// 凍結し、撫でが終わったら PAT_RELEASE_S 秒かけて通常の重みへクロス
// フェードで戻す。重みは連続にしか変化しない（即時の角度ジャンプが
// 起きない）ことを、純粋関数として時間変化で検証できる形にしてある。
// st = { freeze: null|number, release: null|{ from, t0 } }（呼び出し側が保持）。
const PAT_RELEASE_S = 0.6;   // 撫で終了後に通常の視線制御へ戻るまでの時間（秒）
function gazeHoldBlend(fromW, liveW, age, dur) {
  if (age >= dur) return liveW;
  const x = Math.min(1, Math.max(0, age / dur));
  const u = x * x * (3 - 2 * x);
  return fromW + (liveW - fromW) * u;
}
function gazePatGate(st, patBlock, liveHead, now) {
  if (patBlock) {
    if (st.freeze === null) {
      // 凍結開始: 復帰クロスフェード中だったら、その時点の実効値から凍結し直す
      st.freeze = st.release ? gazeHoldBlend(st.release.from, liveHead, now - st.release.t0, PAT_RELEASE_S) : liveHead;
      st.release = null;
    }
    return st.freeze;
  }
  if (st.freeze !== null) { st.release = { from: st.freeze, t0: now }; st.freeze = null; }
  if (st.release) {
    const age = now - st.release.t0;
    if (age >= PAT_RELEASE_S) { st.release = null; return liveHead; }
    return gazeHoldBlend(st.release.from, liveHead, age, PAT_RELEASE_S);
  }
  return liveHead;
}
// [fix75-pure-end]

// ===== YouTube =====
// ===== fix119: プレイヤー復旧ウォッチドッグ =====
// 対象は「生成・読み込みの失敗」の復旧に限る: iframe_api の読み込み失敗、
// プレイヤー生成の失敗、生成後に onReady が一度も来ないケースを検知し、
// 上限回数まで再生成を試みる。再生が固まった時の再読み込み（停滞検知）は
// バッファリングと区別できないため入れない（過去に検討して見送った）。
// ready（onReady 到達）になった時点で監視は完全に止まるので、復旧が
// 通常再生に干渉することはない。復旧後の再生状態は、作り直した
// プレイヤーの onReady 側の既存経路（pending / プレイリストレジューム /
// armResume）が担う（この節は「生成し直す」ところまでしかしない）。
const P119_TIMING = { max: 3, apiMs: 15000, readyMs: 15000 };   // 連続復旧の上限と各段階の待ち時間
const p119 = { attempts: 0, timer: null, stage: null };   // stage: 'api'（API待ち）| 'ready'（onReady待ち）| null
function p119ClearTimer() { if (p119.timer) { clearTimeout(p119.timer); p119.timer = null; } }
function p119Arm(stage) {
  p119ClearTimer(); p119.stage = stage;
  p119.timer = setTimeout(() => { p119.timer = null; p119Recover(stage); }, stage === 'api' ? P119_TIMING.apiMs : P119_TIMING.readyMs);
}
function p119NoteReady() {   // onReady から呼ぶ: 復旧完了として監視を解き、試行回数を戻す
  if (p119.attempts > 0) plog('fix119: player recovered after ' + p119.attempts + ' attempt(s)');
  p119ClearTimer(); p119.stage = null; p119.attempts = 0;
}
function p119Teardown() {   // reloadPlayer と復旧で共用する後片付け（壊れたプレイヤーを捨てて受け皿の div を作り直す）
  try { if (player && player.destroy) player.destroy(); } catch (err) { console.error('player destroy:', err); }
  player = null; ready = false;
  const old = document.getElementById('player');
  if (old) { const div = document.createElement('div'); div.id = 'player'; old.replaceWith(div); }
  layout();   // 作り直した #player div に現在の動画サイズのスタイルを付け直す
}
function p119LoadApiScript() {   // iframe_api の読み直し（ensureYouTubeApi と reloadPlayer と復旧で共用）
  const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; s.dataset.madobeYtapi = '1';
  s.onerror = () => { plog('fix119: youtube api script load error'); p119Recover('api'); };
  document.head.appendChild(s);
  p119Arm('api');
}
function p119Recover(stage) {
  p119ClearTimer();
  if (ready) { p119.stage = null; p119.attempts = 0; return; }   // 既に直っていたら何もしない
  if (p119.attempts >= P119_TIMING.max) {
    p119.stage = null;
    plog('fix119: player recovery gave up after ' + p119.attempts + ' attempt(s) (stage=' + stage + ')');
    say('プレーヤーを復旧できませんでした（ネット接続を確認し、メニューの「動画プレイヤーを再読み込み」もお試しください）', 12000);
    return;
  }
  p119.attempts++;
  plog('fix119: player recovery attempt ' + p119.attempts + '/' + P119_TIMING.max + ' (stage=' + stage + ')');
  if (stage === 'api' && !(window.YT && YT.Player)) {
    // API スクリプト自体が来ていない: 古いタグを外して読み直す
    document.querySelectorAll('script[data-madobe-ytapi]').forEach(el => el.remove());
    ytApiRequested = false;
    ensureYouTubeApi();   // 中で p119LoadApiScript() が走り、'api' の監視が張り直される
  } else {
    // API はあるが onReady が来ない/生成に失敗した: プレイヤーを作り直す
    p119Teardown();
    if (window.YT && YT.Player) { createPlayerSafe(); p119Arm('ready'); }
    else { ytApiRequested = false; ensureYouTubeApi(); }
  }
}
// fix59: プレイヤー生成を createPlayer() に一本化した（初回生成と「再読み込み」で共用）。
// fix58 のセッションでは、クリック・注入・メニューは全て正常だったのにプレイヤーから
// 状態通知が1件も来ない（＝プレイヤー自体が立ち上がっていない）ことが pointer.log で
// 分かった。恒常対策は難しいので、ユーザーが手動で作り直せる逃げ道を用意し、
// onReady / onError の発生を pointer.log に残して次回の切り分けを可能にする。
function createPlayer() {
  player = new YT.Player('player', {
    width: videoW, height: videoH, videoId: cfg.videos[cfg.index] || undefined,
    // fix72: controls は cfg.playerControls で切替（既定 1 = 表示）。playerVars は
    // 生成時にしか効かないため、切替時は setPlayerControls が reloadPlayer() で作り直す。
    playerVars: { origin: location.origin, controls: playerControlsValue(cfg), disablekb: 1, rel: 0, playsinline: 1, cc_load_policy: 0 },
    events: {
      onReady: () => {
        plog('player onReady');
        p119NoteReady();   // fix119: 準備完了したので復旧ウォッチドッグを止める
        ready = true; player.setVolume(cfg.volume); say('プレーヤー準備OK');
        reportPlayState133();   // fix133: 準備完了でトレイメニューの再生系が有効になるよう main へ報告する
        refreshCtlPlay();   // fix81: 準備完了時点の状態で再生/一時停止ボタンの表示を揃える
        applySetLoop();   // fix71: ループモード（プレイリストループ）をプレイヤーへ反映
        if (pending) { const p = pending; pending = null; armResume(p); player.loadVideoById(p); }   // fix106: 未準備時に控えた単発動画も続き再生の対象にする
        else if (cfg.playlist) startPlaylist('ready');
        else armResume(cfg.videos[cfg.index]);   // fix106: 生成時の videoId で読み込まれた単発動画が対象
        if (!window.__ydAutoStarted) { window.__ydAutoStarted = true; ydAutoStart(); }   // yd-web: 起動直後の1回だけ自動再生
      },
      // fix71: 埋め込み不可など再生できない動画は、止まりっぱなしにせず
      // トーストで知らせて自動で次へ進む（対象コードと暴走ガードは skipOnError 側）。
      onError: e => { plog('player onError code=' + e.data); skipOnError(e.data); },
      // fix56: 診断のみ（アイコン追随のような表示連動はしない）。再生開始
      // (state=1) の時刻を pointer.log に残し、「再生が始まった後からクリック系
      // イベントが届かなくなる」ことと突き合わせられるようにする。
      // fix71: 再生開始でエラーの連続カウントを戻し、レジューム位置を記録する。
      // 終了 (state=0) はループモードの制御に使う。
      onStateChange: e => {
        plog('player state -> ' + e.data + ' (1=playing 2=paused 3=buffering 5=cued)');
        if (playlistLoadWatch) playlistLoadWatch.sawState = true;   // fix136: 読み込み後にプレイヤーが反応した印（無音失敗の判定に使う）
        refreshCtlPlay(e.data);   // fix81: シンプルモードの再生/一時停止ボタンの表示を状態に同期する
        reportPlayState133();   // fix133: トレイメニューの「再生/一時停止」ラベルを状態に同期する
        if (e.data === 1) { errStreak = 0; clipLoadWatch = null; notePlaylistSwitch140(); noteResume(); tryPendingResume(); }   // fix106: 単発動画の続き位置があればここで seek する。fix110: 再生が始まったらクリップボード読み込みの失敗控えは解く。fix140: プレイリストの見張りは「実際に中身が切り替わった」時だけ解く（前のリストの再生継続では解かない）
        else if (e.data === 0) onVideoEnded();
      }
    }
  });
}
function createPlayerSafe() {   // fix99: 生成時の例外を黙って黒画面にせず、ログとトーストに残す
  try { createPlayer(); }
  catch (e) { plog('createPlayer error: ' + ((e && (e.stack || e.message)) || e)); say('プレーヤーの生成に失敗しました: ' + ((e && e.message) || e), 10000); }
}
window.onYouTubeIframeAPIReady = () => {
  say('YouTube API読み込み完了。プレーヤー生成中…', 5000);
  // fix119: 従来の「10秒たっても準備完了になりません」トーストは復旧
  // ウォッチドッグに置き換えた（警告だけで終わらず、実際に作り直す）。
  // 復旧の読み直しで遅れて二重に呼ばれた場合は、残っているプレイヤーを
  // 片付けてから生成し直す（通常の初回は player が null で無動作）。
  if (player) p119Teardown();
  createPlayerSafe();
  p119Arm('ready');
};
// fix59: プレイヤーの再読み込み。壊れたプレイヤーを捨てて作り直し、登録済みの
// プレイリスト/動画は onReady 側（プレイリスト優先・単独動画は生成時 videoId）が
// 再生を再開する。API スクリプト自体が読めていない場合はスクリプトから読み直す。
function reloadPlayer() {
  say('動画プレイヤーを再読み込みします…', 4000);
  plog('player reload requested');
  clearCoverResumePending('player reload');   // fix114: 作り直したプレイヤーは onReady 側が再生を担うのでペンディングは解く
  p119.attempts = 0;   // fix119: 手動の再読み込みは復旧の試行回数をリセットする（上限に達した後でもここからやり直せる）
  p119Teardown();
  if (window.YT && YT.Player) { createPlayerSafe(); p119Arm('ready'); }
  else p119LoadApiScript();   // fix119: API から読み直す場合も復旧ウォッチドッグの監視下に置く（従来の onerror トーストは復旧経路に置換）
}
function startPlaylist(via) {
  if (!cfg.playlist || !player || !player.loadPlaylist) return;
  if (!isValidListId(cfg.playlist)) { cfg.playlist = null; save(); return; }   // fix139: 壊れた ID は読み込まずに掃除する（起動時の掃除をすり抜けた場合の最後の関門）
  if (classifyListId(cfg.playlist) !== 'playlist') {   // fix140: mix / account は loadPlaylist しても実プレイヤーで無言失敗し前のリストが流れ続けるため、投入自体をしない（流入側で弾き漏れた場合の最後の関門）
    plog('fix140: startPlaylist refused unplayable kind list=' + cfg.playlist);
    cfg.playlist = null; save(); return;
  }
  clearCoverResumePending('video change');   // fix114: プレイリスト読み込みも動画切替としてペンディングを解く（起動時の自動呼び出しでは pending が無いので無動作）
  const args = { listType: 'playlist', list: cfg.playlist };
  // fix71: レジューム。保存済みの続き位置がこのプレイリストのものなら、
  // そのインデックスから読み込む（起動時の自動読み込みでも効く）。
  const ri = resumeIndexFor(cfg.playlistResume, cfg.playlist);
  if (ri > 0) args.index = ri;
  plog('fix136 playlist load via=' + (via || 'auto') + ' list=' + cfg.playlist + ' resume=' + ri);   // fix136: 経路と対象リストを残す（切り分け用）
  const snap140 = plSnapshot140();   // fix140: 投入前のプレイヤー状態（切替検証の比較元。loadPlaylist 発行後に取ると間に合わない場合があるため発行前に取る）
  player.loadPlaylist(args);
  applySetLoop();
  armPlaylistLoadWatch(via, snap140);   // fix136: 読み込みの成否を見張る（下記）
}

// ===== fix136: プレイリスト読み込みの見張り =====
// プレイリストの読み込みは、単発動画と違って失敗しても何の通知もなく
// 止まる経路があった（fix110 の見張り clipLoadWatch は単発動画のみ）。
// loadPlaylist を発行したのに再生が始まらず、プレイヤー側にもリストが
// 現れない場合は「読み込めなかった」旨をはっきり出し、pointer.log に
// 経路とリスト ID を残す。見張りは再生開始（state=1）で解け、単発動画
// など別の読み込みに切り替わった時も解く（古い見張りが無関係な失敗を
// 拾わないため）。
const PLAYLIST_LOAD_WATCH_MS = 15000;
let playlistLoadWatch = null;   // { list, via, at, timer, sawState, snap, prevList } | null
let lastLoadedList140 = null;   // fix140: プレイヤーへ実際に載ったことが確認できた最後のリスト ID
// fix140: 切替検証用のスナップショット（現在の動画 ID とプレイリスト中身）。
// loadPlaylist が無言で失敗すると、前の動画・前のリストがそのまま残る
// （実プレイヤー検証で確認）。投入前と比較して「中身が変わったか」で
// 実際に切り替わったかを判定する。プレイヤー API はリスト ID 自体を
// 返さないため、中身の比較が唯一の手掛かりになる。
function plSnapshot140() {
  let vid = null, pl = null;
  try { const vd = player && player.getVideoData ? player.getVideoData() : null; vid = (vd && vd.video_id) || null; } catch { /* 取れない時は null */ }
  try { const a = player && player.getPlaylist ? player.getPlaylist() : undefined; pl = Array.isArray(a) ? a.join(',') : null; } catch { /* 同上 */ }
  return { vid, pl };
}
function plSwitched140(w) {   // 投入前スナップショットから中身が変わったか
  const now = plSnapshot140();
  return now.vid !== w.snap.vid || now.pl !== w.snap.pl;
}
function armPlaylistLoadWatch(via, snap) {
  clearPlaylistLoadWatch();
  if (!cfg.playlist) return;
  const w = { list: cfg.playlist, via: via || 'auto', at: Date.now(), timer: null, sawState: false, snap: snap || plSnapshot140(), prevList: lastLoadedList140 };
  w.timer = setTimeout(() => playlistLoadWatchTimeout(w), PLAYLIST_LOAD_WATCH_MS);
  playlistLoadWatch = w;
}
function clearPlaylistLoadWatch() {
  if (playlistLoadWatch && playlistLoadWatch.timer) clearTimeout(playlistLoadWatch.timer);
  playlistLoadWatch = null;
}
// fix140: 再生開始（state=1）のたびに呼ばれる切替確認。切り替わって
// いれば見張りを解いて「載ったリスト」として記録する。切り替わって
// いなければ見張りを残し、タイムアウト側で未切替として扱う（前の
// リストの再生継続でも state=1 は来るため、fix136 の sawState だけで
// 成功扱いにすると RD 型の無言失敗を素通りしてしまう）。
function notePlaylistSwitch140() {
  const w = playlistLoadWatch;
  if (!w) return;
  if (w.list === w.prevList || plSwitched140(w)) {
    lastLoadedList140 = w.list;
    clearPlaylistLoadWatch();
  }
}
function playlistLoadWatchTimeout(w) {
  if (playlistLoadWatch !== w) return;   // 既に解けた／張り直された
  playlistLoadWatch = null;
  if (w.list === w.prevList || plSwitched140(w)) { lastLoadedList140 = w.list; return; }   // fix140: 遅れて切り替わっていたら成功
  const now = plSnapshot140();
  if (w.sawState) {
    // fix140: プレイヤーは反応しているのに中身が投入前から変わって
    // いない = loadPlaylist が無言で失敗し、前のリストが流れ続けている。
    plog('fix140 playlist load NOT SWITCHED via=' + w.via + ' list=' + w.list + ' playerVideo=' + now.vid + ' playerPlaylist=' + now.pl);
    if (cfg.playlist === w.list) { cfg.playlist = null; save(); }   // fix140: 失敗したリストを保存に残さない（再起動のたびに同じ失敗を繰り返さない）
    say('プレイリストを読み込めませんでした（プレイヤーが切り替わりませんでした。非公開のプレイリストや、埋め込みで開けない種類の可能性があります）。読み込めなかったプレイリストは登録から外しました', 9000);
    return;
  }
  plog('fix136 playlist load FAILED (no reaction) via=' + w.via + ' list=' + w.list);
  if (cfg.playlist === w.list) { cfg.playlist = null; save(); }   // fix140: 反応なしの失敗も保存に残さない
  say('プレイリストを読み込めませんでした（非公開・削除されたプレイリストか、埋め込みできない動画だけの可能性があります）。メニューの「動画プレイヤーを再読み込み」もお試しください', 9000);
}
// skipOnError から呼ぶ（fix110 の clipLoadFailedId と同じ作り）: 見張り中の
// プレイリスト読み込みに対する、再生開始前のエラーなら、そのリスト ID を
// 返して見張りを解く。再生開始で見張りは解けるため、再生中の後続動画の
// エラーは対象にならない。
function playlistLoadFailedList(code) {
  if (!playlistLoadWatch) return null;
  const list = playlistLoadWatch.list;
  clearPlaylistLoadWatch();
  plog('fix136 playlist load FAILED (player error code=' + code + ') list=' + list);
  return list;
}

// ===== fix71: ループ / レジューム / 自動スキップ =====
// ループモード（cfg.loopMode）: 'off' なし / 'one' 1曲 / 'list' リスト全体。
function loopMode() { return ['off', 'one', 'list'].includes(cfg.loopMode) ? cfg.loopMode : 'off'; }
function applySetLoop() {   // プレイリストループはプレイヤーの setLoop が担う（手動リスト側は go() の循環で実現）
  if (player && player.setLoop) { try { player.setLoop(loopMode() === 'list'); } catch { /* 古いプレイヤーでは無いことがある */ } }
}
function onVideoEnded() {   // 1本が最後まで再生された時（onStateChange の state=0）
  forgetResumePos(currentVideoId());   // fix106: 最後まで再生したら続き位置は消す（プレイリスト時は forget 側で何もしない）
  const lm = loopMode();
  if (!player) return;
  if (lm === 'one') {   // 1曲ループ: 先頭へ戻して再生し直す（プレイリスト内でも今の動画だけを繰り返す）
    try { player.seekTo(0); player.playVideo(); } catch { /* プレイヤー未準備なら何もしない */ }
  } else if (lm === 'list' && !cfg.playlist && cfg.videos.length > 1) {
    go(cfg.index + 1);   // 手動リストのリストループ（go() は末尾で先頭へ循環する）
  }
  // プレイリストのリストループは setLoop(true) が担うのでここでは何もしない
}
// レジューム記録: 再生が始まるたびに「どのプレイリストの何番目か」を保存する。
// 保存は状態変化の時だけ（毎秒は書かない）。次回このプレイリストを読み込む時に
// startPlaylist() が続きから始める。
function noteResume() {
  if (!cfg.playlist || !player || !player.getPlaylistIndex) return;
  try {
    const idx = player.getPlaylistIndex();
    if (!Number.isFinite(idx) || idx < 0) return;
    const vd = player.getVideoData ? player.getVideoData() : null;
    const vid = (vd && vd.video_id) || null;
    const cur = cfg.playlistResume;
    if (cur && cur.list === cfg.playlist && cur.index === idx && cur.videoId === vid) return;   // 変化なしなら保存しない
    cfg.playlistResume = { list: cfg.playlist, index: idx, videoId: vid };
    save();
  } catch { /* 取得できない時は記録しないだけ */ }
}
// ===== fix106: 単発動画の続きから再生（実行時側） =====
// 保存先は cfg.videoResume = { 動画ID: 秒 }（上限 RESUME_MAX_ENTRIES 件）。
// 保存のタイミングは (a) 再生中の定期保存（5秒間隔、再生中のみ）
// (b) 動画の切替直前（go / addUrl / playFavVideo の頭で captureResumePos）
// (c) 最後まで再生したら消去（onVideoEnded → forgetResumePos）。
// 復元は「読み込んだ単発動画」を armResume で控えておき、再生開始
// （state=1）のタイミングで tryPendingResume が1回だけ seek する。
// プレイリスト再生中は fix71 のインデックス・レジュームが正本なので、
// 保存・復元とも一切関与しない（二重適用の防止）。
// メニューの ✓ トグル「続きから再生」（cfg.videoResumeEnabled、既定 ON）
// が OFF の間は保存も復元もしない。保存位置の消去だけは ON/OFF によらず
// 行う（消去は保存でも復元でもなく、古い位置が残り続けるのを防ぐため）。
function currentVideoId() {
  try {
    const vd = (player && player.getVideoData) ? player.getVideoData() : null;
    if (vd && vd.video_id) return vd.video_id;
  } catch { /* 取れない時はプールの現在位置で代用する */ }
  return cfg.videos[cfg.index] || null;
}
function recordResumePos(id, pos, dur) {
  const next = resumeRecorded(cfg.videoResume, id, pos, dur);
  if (next) { cfg.videoResume = next; save(); return true; }
  return false;
}
function captureResumePos() {   // 切替直前: 今の動画の位置を取りこぼさない
  if (!videoResumeEnabledValue(cfg) || cfg.playlist) return;
  if (!player || !player.getCurrentTime) return;
  try {
    const pos = player.getCurrentTime() || 0;
    const dur = player.getDuration ? (player.getDuration() || 0) : 0;
    const id = currentVideoId();
    if (recordResumePos(id, pos, dur)) plog('fix109 resume captured id=' + id + ' pos=' + Math.round(pos));   // fix109: 保存側の診断（定期保存では出さない）
  } catch { /* 取れない時は定期保存分で足りる */ }
}
function forgetResumePos(id) {
  if (cfg.playlist) return;   // プレイリスト内の動画の終了ではプール側の保存に触らない
  const next = resumeForgotten(cfg.videoResume, id);
  if (next) { cfg.videoResume = next; save(); }
}
setInterval(() => {   // 定期保存: 再生中（state=1）のプール動画だけ
  if (!videoResumeEnabledValue(cfg) || cfg.playlist) return;
  if (!player || !player.getPlayerState || !player.getCurrentTime) return;
  try {
    if (player.getPlayerState() !== 1) return;
    const pos = player.getCurrentTime() || 0;
    const dur = player.getDuration ? (player.getDuration() || 0) : 0;
    recordResumePos(currentVideoId(), pos, dur);
  } catch { /* プレイヤーが過渡状態なら次回に回す */ }
}, 5000);
let pendingResume = null;   // { id, at, playingSince } 復元待ちの単発動画（読み込みごとに1回だけ解決する）
// fix109: 実機で「再起動すると最初から再生される」が再現した。原因は復元側の
// 2点。(1) 最初の state=1 の時点で getDuration() がまだ 0（メタデータ未着）
// だと、再挑戦は「次の state=1」を待つが、定常再生では二度と来ないため
// 永遠に seek されなかった。(2) arm の失効が一律15秒で、起動直後（API
// 読み込み＋生成＋バッファリング）では再生開始前に切れることがあった。
// 対策: arm は「解決するまで」保持し、500ms ポーリングでも再挑戦する。
// 失効は「再生が始まらないまま120秒」または「再生開始から20秒たっても
// 総時間が取れない」場合だけにし、理由を pointer.log に残す。
const RESUME_ARM_TIMEOUT_MS = 120000;    // 再生が始まらないままなら諦める
const RESUME_PLAYING_GRACE_MS = 20000;   // 再生開始後、総時間が取れるまでの猶予
function resumeSavedMap() {
  return (cfg.videoResume && typeof cfg.videoResume === 'object' && !Array.isArray(cfg.videoResume)) ? cfg.videoResume : {};
}
function armResume(id) {
  pendingResume = (id && videoResumeEnabledValue(cfg) && !cfg.playlist) ? { id, at: Date.now(), playingSince: null } : null;
  if (pendingResume) {
    const saved = resumeSavedMap()[id];
    plog('fix109 resume arm id=' + id + ' saved=' + (saved != null ? saved : 'none'));
  }
}
function tryPendingResume() {
  if (!pendingResume) return;
  if (!videoResumeEnabledValue(cfg) || cfg.playlist) { pendingResume = null; return; }
  if (!player || !player.getDuration || !player.seekTo || !player.getPlayerState) return;
  let state = -1;
  try { state = player.getPlayerState(); } catch { return; }
  const now = Date.now();
  if (state !== 1) {   // 再生が始まるまでは seek しない（始まった瞬間に解決する）
    if (now - pendingResume.at > RESUME_ARM_TIMEOUT_MS) {
      plog('fix109 resume expire (not playing) id=' + pendingResume.id);
      pendingResume = null;
    }
    return;
  }
  if (pendingResume.playingSince == null) pendingResume.playingSince = now;
  let dur = 0;
  try { dur = player.getDuration() || 0; } catch { dur = 0; }
  if (!Number.isFinite(dur) || dur <= 0) {   // 総時間がまだ取れない: ポーリング/次の state=1 で再挑戦する
    if (now - pendingResume.playingSince > RESUME_PLAYING_GRACE_MS) {
      plog('fix109 resume expire (no duration) id=' + pendingResume.id);
      pendingResume = null;
    }
    return;
  }
  const id = pendingResume.id;
  pendingResume = null;
  const map = resumeSavedMap();
  const target = resumeTargetFor(map[id], dur);
  if (target == null) {
    plog('fix109 resume skip id=' + id + ' saved=' + (map[id] != null ? map[id] : 'none') + ' dur=' + dur);
    return;
  }
  plog('fix109 resume seek -> ' + target.toFixed(1) + 's (' + id + ')');
  try { player.seekTo(target, true); } catch (err) { console.error('resume seek:', err); return; }
  say('続きから再生します（' + fmtSeekTime(target) + ' / ' + fmtSeekTime(dur) + '）', 2500);
}
setInterval(() => { tryPendingResume(); }, 500);   // fix109: 定常再生で state=1 が二度と来なくても、総時間が取れた時点で復元できるよう定期的にも再挑戦する
// ===== fix110: クリップボード経由の読み込みが即失敗したら専用の文で知らせる =====
// コピーした URL が形式上は合っていても、動画自体が埋め込み不可・削除
// などでプレイヤーに弾かれることがある（共有リンクの音楽動画など）。
// 従来は汎用の自動スキップ文しか出ず、「コピーしたあの URL がダメ
// だった」ことがユーザーに伝わらなかった。そこで、クリップボード経由
// （チップのクリック／即読み込み）で読み込んだ動画については控えを持ち、
// 再生が始まる前にプレイヤーエラー（100/101/150）が来たら、その読み
// 込みが使えなかった旨をはっきりした文で出す。自動スキップの挙動自体
// は従来どおり維持する。控えは再生開始（onStateChange の state=1）で
// 解け、60秒を過ぎても解く（別の動画のエラーを誤って紐付けないため）。
let clipLoadWatch = null;   // { id, at } | null
function clipMarkLoad(info) {
  clipLoadWatch = (info && info.videoId) ? { id: info.videoId, at: Date.now() } : null;
}
// skipOnError から呼ぶ: このエラーが控え中のクリップボード読み込みの
// 失敗なら、その動画 ID を返して控えを解く。対象コード（100/101/150）
// 以外のエラーでは文言は変えないが、控え自体は解く（失敗した事実は
// 同じなため）。プレイヤーが別動画を指している場合は紐付けない。
function clipLoadFailedId(code) {
  if (!clipLoadWatch) return null;
  if (Date.now() - clipLoadWatch.at > 60000) { clipLoadWatch = null; return null; }
  let cur = null;
  try { const vd = (player && player.getVideoData) ? player.getVideoData() : null; cur = vd && vd.video_id; } catch { /* 取れない場合は控えの ID を信じる */ }
  if (cur && cur !== clipLoadWatch.id) return null;
  const id = clipLoadWatch.id;
  clipLoadWatch = null;
  return skipCodeEligible(code) ? id : null;
}

// 自動スキップ: 再生できない動画（埋め込み禁止など）で止まりっぱなしにしない。
// 連続エラーが短時間に多すぎる場合は「リスト自体がほぼ再生不可」とみなして
// 暴走を止める（再生が1回でも始まれば onStateChange 側でカウントは戻る）。
let errStreak = 0, errStreakAt = 0;
function skipOnError(code) {
  const clipFailed = clipLoadFailedId(code);   // fix110: クリップボード経由の即失敗か
  const plFailed = playlistLoadFailedList(code);   // fix136: プレイリスト読み込み直後の失敗か（見張り中のみ）
  // fix136: リスト自体がプレイヤーに載っていないなら「次へ進む」は成立しない
  // （リスト自体が読み込めなかった失敗として扱う）。載っていれば先頭の
  // 動画だけの問題なので、従来どおり自動スキップに乗せる。
  let plLoaded = false;
  if (plFailed) { try { const pl = (player && player.getPlaylist) ? player.getPlaylist() : null; plLoaded = !!(pl && pl.length > 0); } catch { /* 取れなければ未載扱い */ } }
  const canSkip = (cfg.playlist && player && player.nextVideo) || cfg.videos.length > 1;
  if (!skipCodeEligible(code) || !canSkip || (plFailed && !plLoaded)) {
    if (clipFailed) return say('コピーした動画は再生できませんでした（埋め込みが許可されていないか、削除された動画のようです）', 9000);
    if (plFailed) return say('プレイリストを再生できませんでした（非公開・削除されたプレイリストか、埋め込みできない動画の可能性があります）', 9000);
    say('この動画は埋め込み再生できません (code ' + code + ')', 8000);
    return;
  }
  const now = Date.now();
  if (now - errStreakAt > 30000) errStreak = 0;   // 30秒空けば連続とは数えない
  errStreakAt = now; errStreak++;
  if (errStreak > 10) {
    say('再生できない動画が続いています。自動スキップを止めました (code ' + code + ')', 8000);
    return;
  }
  if (clipFailed) say('コピーした動画は再生できませんでした（埋め込みが許可されていないか、削除された動画のようです）。次へ進みます', 9000);
  else if (plFailed) say('プレイリストのこの動画は再生できないため次へ進みます (code ' + code + ')', 5000);   // fix136
  else say('この動画は再生できないため次へ進みます (code ' + code + ')', 5000);
  setTimeout(() => {
    if (!player) return;
    if (pomoState && pomoState.phase === 'break') return;   // 休憩中の一時停止（fix53）を邪魔しない
    if (cfg.playlist && player.nextVideo) player.nextVideo();
    else go(cfg.index + 1);
  }, 600);
}
function nextV() { clearCoverResumePending('video change'); if (cfg.playlist && player && player.nextVideo) return player.nextVideo(); go(cfg.index + 1); }   // fix114: ペンディング解消（プレイリスト内移動も動画切替として扱う）
function prevV() { clearCoverResumePending('video change'); if (cfg.playlist && player && player.previousVideo) return player.previousVideo(); go(cfg.index - 1); }   // fix114: 同上
function go(i) {
  if (!cfg.videos.length) return say('動画が未登録です（右クリック→メニュー）');
  captureResumePos();   // fix106: 切り替える前に今の動画の位置を保存する
  clearCoverResumePending('video change');   // fix114: 動画が替われば覆い再開のペンディングは解く
  cfg.index = (i + cfg.videos.length) % cfg.videos.length; save();
  clearPlaylistLoadWatch();   // fix136: プールの単発動画へ移ったらプレイリストの見張りは解く
  if (!player || !player.loadVideoById) { ydReviveIfDead(); return say('プレーヤーが未準備です。作り直しています…', 4000); }
  armResume(cfg.videos[cfg.index]);
  player.loadVideoById(cfg.videos[cfg.index]);
}
function toggle() {
  if (!player || !player.getPlayerState) { ydReviveIfDead(); return say('プレーヤーが未準備です。作り直しています…', 4000); }
  if (!cfg.videos.length && !cfg.playlist) return say('動画が未登録です');
  if (player.getPlayerState() === 1) { clearCoverResumePending('manual pause'); player.pauseVideo(); }   // fix114: ユーザーの明示停止でペンディングを解く
  else player.playVideo();
}
// fix140: 単発動画としての読み込み（従来 addUrl の単発経路）。
// msgs があれば最終トーストを差し替える（say は毎回丸ごと差し替え＋
// タイマー再設定なので、後から追加で say すると上書き合戦になる。
// mix / account の一言はここで最終文言として出す）。
function playSingleVideo140(id, msgs) {
  cfg.playlist = null;
  clearPlaylistLoadWatch();   // fix136: 単発動画へ切り替わったらプレイリストの見張りは解く
  cfg.videos.push(id); cfg.index = cfg.videos.length - 1; save();
  if (!ready) { pending = id; ydReviveIfDead(); return say((msgs && msgs.notReady) || '登録しました。プレーヤーの準備ができ次第、再生します', 8000); }
  clearCoverResumePending('video change');   // fix114
  armResume(id);
  player.loadVideoById(id); say((msgs && msgs.ready) || '再生を開始します', (msgs && msgs.ms) || undefined);
}
// fix140: 連続再生できない種類（種動画も特定できない mix / v= の無い
// LL・WL）。保存には残さず、理由を出して、前のリストが黙って流れ
// 続けないよう再生を止める（「使えない」で終わらせず、何が起きたか
// まで見せる）。
function rejectUnplayableList140(kind, list) {
  plog('fix140: unplayable list rejected kind=' + kind + ' list=' + list + ' (not saved)');
  if (ready && player && player.pauseVideo) { try { player.pauseVideo(); } catch { /* プレイヤー未準備なら何もしない */ } }
  if (kind === 'mix') return say('これはミックス（自動生成のラジオ）のURLです。ミックスはアプリでは連続再生できず、元の曲も特定できなかったため、再生できませんでした', 9000);
  return say('「後で見る／高評価」のプレイリストは、持ち主のアカウントでないと読み込めない種類のため、アプリでは開けませんでした', 9000);
}
function addUrl(s, via) {
  s = s.trim();
  captureResumePos();   // fix106: 切り替える前に今の動画の位置を保存する（プレイリスト登録で切り替える場合も含む）
  const info = parseYouTubeUrl(s);   // fix97: list 判定を parseYouTubeUrl に一本化（旧実装は独自の正規表現で二重管理だった）
  if (info && info.list) {
    const kind = classifyListId(info.list);   // fix140: 種類で行き先を変える（何でもプレイリスト扱いにしない）
    if (kind === 'mix') {   // ミックス: 連続再生はできないので種動画1曲だけを単発として再生する（リストは保存しない）
      const seed = mixSeedVideoId(info);
      if (!seed) return rejectUnplayableList140('mix', info.list);
      pending = null;
      return playSingleVideo140(seed, {
        ready: 'ミックスは連続再生できないため、この曲だけ読み込みました',
        notReady: 'ミックスは連続再生できないため、この曲だけ登録しました。プレーヤーの準備ができ次第、再生します',
        ms: 9000
      });
    }
    if (kind === 'account') {   // LL / WL: 本人のアカウントでないと読めない。v= があればその1曲だけ再生する
      if (!info.videoId) return rejectUnplayableList140('account', info.list);
      pending = null;
      const label = info.list === 'LL' ? '高評価' : '後で見る';
      return playSingleVideo140(info.videoId, {
        ready: '「' + label + '」は持ち主のアカウントでないと読み込めないため、この曲だけ読み込みました',
        notReady: '「' + label + '」は持ち主のアカウントでないと読み込めないため、この曲だけ登録しました。プレーヤーの準備ができ次第、再生します',
        ms: 9000
      });
    }
    if (kind === 'playlist') {   // プレイリストURLは一度登録すれば次回から自動で読み込む
      cfg.playlist = info.list; save();
      pending = null;   // fix136: 新しい読み込み対象が決まったら、未準備時に控えた単発動画の保留は解く（残ると次の onReady で古い単発動画が優先されてプレイリストが再生されない）
      clearCoverResumePending('video change');   // fix114: 読み込む対象が替わるのでペンディングを解く
      if (ready) startPlaylist(via || 'url');
      return say('プレイリストを登録しました。次回から自動で読み込みます', 6000);
    }
    // kind === 'invalid'（list=undefined 等の壊れた ID）は fix139 どおりリスト無しとして下の単発判定へ落とす
  }
  const id = (info && info.videoId) || videoId(s);
  if (!id) return say('URLを読み取れませんでした');
  playSingleVideo140(id);
}

// ===== fix71: クリップボード検知の確認チップ =====
// main が検知した YouTube URL を受け取り、ドールのそば（画面右下）に
// 小さな確認チップを出す。クリックで読み込み、約12秒で自動で消える。
// 「確認なしで即読み込み」（cfg.clipInstant）が ON の時はチップを出さず
// そのまま読み込む。URL の内容はログに残さない（main 側と同じ方針）。
// fix105: プレイリスト URL のチップには「⭐登録」ボタンも出す。チップ
// 本体のクリック = 再生（従来どおり）、⭐登録 = ⭐プレイリストの空き枠
// への登録フロー（名前入力を開く。初期値には fix105 のタイトル取得が
// 届けば入る）。これまでプレイリスト URL は検知こそされていたが、
// チップからは「読み込む」しか選べず、お気に入り登録はメニューの枠
// 登録フローで URL を貼り直す必要があったのが漏れだった。なお URL
// 入力欄（urlbox）にはクリップボード自動入力の仕組み自体が無い
// （renderer はクリップボードを読まない）ため、自動入力の受け皿は
// このチップ導線に寄せる（fix105 の判断）。
let clipChipTimer = null, clipPendingUrl = null, clipPendingInfo = null;
function hideClipChip() {
  const c = $('#clipchip'); if (c) c.hidden = true;
  clipPendingUrl = null; clipPendingInfo = null;
  clearTimeout(clipChipTimer); clipChipTimer = null;
}
function showClipChip(url, info) {
  const chip = $('#clipchip'); if (!chip) return;
  clipPendingUrl = url; clipPendingInfo = info;
  const img = $('#clipthumb');
  if (info.videoId) { img.src = 'https://i.ytimg.com/vi/' + info.videoId + '/mqdefault.jpg'; img.style.display = ''; }
  else img.style.display = 'none';   // プレイリストだけの URL はサムネイルを持たない
  // fix140: 種類が分かる表示にする（ミックスは1曲だけ、LL/WL は動画だけ、と先に伝える）
  if (info.listKind === 'mix') $('#clipmsg').textContent = 'ミックスは連続再生できないので、この曲だけ読み込む？';
  else if (info.listKind === 'account') $('#clipmsg').textContent = 'このリストは開けない種類ですが、この動画を読み込む？';
  else $('#clipmsg').textContent = info.list && !info.videoId ? 'このプレイリストを読み込む？' : 'この動画を読み込む？';
  const fav = $('#clipfav');
  if (fav) fav.hidden = !(info.list && info.listKind === 'playlist');   // fix105: お気に入り登録ボタンはプレイリスト URL の時だけ。fix140: 登録しても開けない mix / account は出さない
  chip.hidden = false;
  clearTimeout(clipChipTimer);
  clipChipTimer = setTimeout(hideClipChip, 12000);   // 一定時間で消える
}
// fix105: チップの「⭐登録」: 検知したプレイリストを ⭐プレイリストの
// 空き枠へ登録する。登録済み・満杯はその旨をトーストで知らせて終わる
// （チップは閉じる）。登録できる場合は名前入力（urlbox）を開き、
// タイトル取得の初期値差し込み（prefillPlaylistName）に繋ぐ。
let pendingChipList = null;
function registerClipPlaylist() {
  const info = clipPendingInfo;
  if (!info || !info.list) return;
  const list = info.list;
  hideClipChip();
  const slots = playlistSlots();
  if (slots.some(s => s && s.list === list)) return say('このプレイリストは既にお気に入りに登録されています', 5000);
  if (slots.every(s => s)) return say('プレイリスト枠は' + SLOT_MAX + '枠までです。不要な枠を削除してください', 6000);
  pendingChipList = list;
  urlboxMode = 'chipslotname';
  urlInput.placeholder = 'お気に入りプレイリストの名前を入力してEnter（空でも可）';
  urlbox.hidden = false; urlInput.value = ''; urlInput.focus();
  prefillPlaylistName(list, 'chipslotname');
}
function onClipUrl(url) {
  const info = parseYouTubeUrl(url);
  if (!info) return;   // main 側で判定済みだが、renderer でも再確認してから扱う
  // fix110: YouTube の URL らしいのに動画/プレイリストの ID が取り出せ
  // ないもの（v の無い watch、短い ID、空の youtu.be 等）は、読み込める
  // ふりをしてチップを出さず、その場で使えない旨を知らせる。従来は
  // チップが出て、押して初めて「読み取れませんでした」になっていた。
  // 重複抑止は main 側（同じ URL が入ったままでは再送されない）に従う。
  if (!clipInfoUsableFor(info)) {
    hideClipChip();
    return say('このURLは使えませんでした（動画・プレイリストのURLではないようです）', 6000);
  }
  // fix140: チップで読み込んでも何も再生できない種類（種動画が特定
  // できないミックス / v= の無い LL・WL）は、チップを出さずこの場で
  // 理由を出す（押して初めて失敗、にならないように）。
  if (info.listKind === 'mix' && !mixSeedVideoId(info)) { hideClipChip(); return rejectUnplayableList140('mix', info.list); }
  if (info.listKind === 'account' && !info.videoId) { hideClipChip(); return rejectUnplayableList140('account', info.list); }
  if (cfg.clipInstant) {   // 明示オプトイン: 確認なしで即読み込み
    clipMarkLoad(info);   // fix110: 即読み込みもプレイヤーエラーの接続対象にする
    addUrl(info.url, 'chip');   // fix136: 経路ラベル（ログ用）
    say('クリップボードのURLを読み込みました', 4000);
    return;
  }
  showClipChip(info.url, info);
}
if (api.onClipFound) api.onClipFound(onClipUrl);
{
  const chip = $('#clipchip');
  if (chip) chip.addEventListener('click', () => { if (clipPendingUrl) { const u = clipPendingUrl; const inf = clipPendingInfo; hideClipChip(); clipMarkLoad(inf); addUrl(u, 'chip'); } });   // fix110: clipMarkLoad は hideClipChip で消える前に控えを取る。fix136: 経路ラベル
  const fav = $('#clipfav');
  if (fav) fav.addEventListener('click', e => { e.stopPropagation(); registerClipPlaylist(); });   // fix105: ⭐登録は読み込まずに登録フローへ
  const x = $('#clipx');
  if (x) x.addEventListener('click', e => { e.stopPropagation(); hideClipChip(); });   // × は読み込まずに閉じるだけ
}

// ===== three.js / VRM =====
const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });   // fix117: 省電力指定（デュアルGPU機では省電力側のGPUが選ばれる。このアプリの描画負荷なら十分）
renderer.setPixelRatio(window.devicePixelRatio);
renderer.setSize(CFG.dollW, dollH, false);
const scene = new THREE.Scene();
scene.add(new THREE.AmbientLight(0xffffff, 1.0));
const dl = new THREE.DirectionalLight(0xffffff, 1.6); dl.position.set(-1, 1.5, 2); scene.add(dl);
const dbg = new THREE.Group(); dbg.visible = false; scene.add(dbg); // Dキーで判定球を表示
let cam, K = 1, vrm = null, root = null, head, spine, lastZones = [];
let eyeL = null, eyeR = null;   // fix59: 視線仕草（gaze）用。目ボーンは animate が絶対値で持つ
let curYaw = 0, curHeadYaw = 0, lastNear = 0;   // 姿勢遷移の現在値と、最後にマウスが近づいた時刻



// ===== ポーズ（VRMA）: 性別タグでプールを分け、状態（覗き/対面）で使い分ける =====
let mixer = null, poseActions = {}, posePools = { peek: [], face: [], full: [] }, currentPose = null, lastPoseSwitch = 0;
let isTallModel = false;   // 全高1.58m以上か（fix82: 自動座りの振り分けは廃止し、現在は model info ログ用の診断値のみ）
let poseFit = {};          // ポーズごとの実測寸法（読み込み時に一回だけ数学で測る）: {dyTop, dyBot, w, dcx, dxMin, dxMax, air, drop, headDy}
                           // drop は空中ポーズの腰下げ量で、実測 dyBot そのもの（爪先が接地ラインに一致する量。骨格推定は廃止）
                           // headDy は頭ボーンの高さの基準ポーズ比（fix82: 全身表示の頭基準配置に使う）
                           // dxMin/dxMax は基準ポーズ union の x 範囲に対するポーズごとの張り出し量（fix47 の非対称フレーミング用）
let baseBox = null;        // 基準ポーズ（normal1）の union 実測 {xmin, xmax, top, bottom}（fix47、fix63で基準を変更）
let fullUnionFit = null;   // fix66: 全身フレーミング用の全ポーズ union {dyTop, botRel, dxMax}。measurePoseFit が読み込み時に1回だけ確定させる（applyFraming の全身分岐が使う）
let prevPoseName = null, curFadeDur = 1;   // 腰下げブレンド用の自前時計
// fix116: ポーズの選択は「グループ」（poses/ のサブフォルダ名）で行う。
// fix82〜115 はスタイル（カテゴリ key / リスト）を cfg.poseStyle に保存
// していたが、カテゴリとリストの二本立てを廃してフォルダ1本に統一した
// （ユーザー決定 2026-12-09）。選択は cfg.poseGroup にフォルダ名そのまま
// で保存し、旧形式からの移行は poseGroupNormalize と起動時処理が担う。
// ローテーションは「選択中グループのポーズ＋直下プール（全グループ横断）」
// に限る。姿勢（立ち/座り）はフォルダ名ではなく、ポーズごとの実測分類
// （fix80）が決める。
function poseGroup() { return poseGroupNormalize(cfg.poseGroup, cfg.poseStyle, cfg.poseMode); }
function poolName(facing) {
  // 全身表示では full プール（立ち＋座りの合算）を選び、スタイルに応じた
  // 絞り込みは pickPoseSmart が担う。それ以外は従来どおり覗き/対面プール。
  const fullWanted = (cfg.framing || CFG.framing) === 'full' && posePools.full.length;
  return fullWanted ? 'full' : (facing ? 'face' : 'peek');
}
// fix75: ポーズ固定（項目12）。セッション内のみで cfg には保存しない
// （「今のポーズのまま眺めたい」という一時的な保持で、再起動後にまで
// 残ると「なぜポーズが変わらないのか」が分からなくなるため）。
// ON の間は定期切替（240秒）・表示範囲切替に伴うポーズ変更を止める。
// モデルを切り替えたら解除される（setVrm が poseLock = false に戻す。
// 新しいモデルの初期ポーズが要るため）。
// fix79: グループ切替については「固定が優先」をやめた。固定を入れた
// まま切り替えるとポーズが変わらず、「モードが機能しない」という実機
// 報告になったため、明示的なグループ切替は固定を解除して即時反映する
// （setPoseGroup 側）。
let poseLock = false;
// 正規化ボーンの実ノード名（"Normalized_..."、モデル依存）からトラック名の集合を作る。名前の推測はしない
function boneTrackSet(names) {
  const s = new Set();
  for (const b of names) {
    const nd = vrm.humanoid.getNormalizedBoneNode(b);
    if (nd) { s.add(nd.name + '.quaternion'); s.add(nd.name + '.position'); }
  }
  return s;
}
function modelTag() {
  // 分類はファイル名からの自動推定のみ（UIでの切替は廃止）
  const name = cfg.vrmName || '';
  if (/男性|男の子|male/i.test(name)) return 'male';
  if (/女性|女の子|female/i.test(name)) return 'female';
  return 'common';
}
// fix63: 正面固定ポーズの id 集合。fix59〜62 では muscle JSON ポーズ専用の
// 判定（jsonPoseIds）だったが、fix63 でポーズは全てユーザーの VRMA に入れ替わり、
// その全てが「顔が正面を向く前提」のポーズのため、poses/index.json の
// "front": true が付いたものをここへ登録し、animate が体の基準角を正面に固定する。
const frontPoseIds = new Set();
const sitPoseIds = new Set();   // fix64: use:'full' のポーズ（座り）のファイル名集合。fix82: スタイル「座り：かっこいい」の選択に使う
// fix80: ポーズの表示名（「姿勢：スタイル」表記）を ID ごとに保持する。内部 ID
// （同梱=ファイル名 / 追加='user/<ファイル名>'）は変えず、ログやメニューなど
// 名前を出す箇所は poseLabel(id) 経由に統一する。同梱ポーズは poses/index.json
// の label、ユーザー追加ポーズは読み込み時の自動分類（classifyPosePosture）で
// 作る「立ち：ファイル名」「座り：ファイル名」が入る。
let poseLabels = {};
// fix68: 座りポーズの見え方の補正（ユーザー指示 2026-12-08）。
//   pitchDeg = 座り再生中だけカメラを俯瞰側へ傾ける角度（まだ少し煽りに見えるための補正）
//   yawDeg   = 座りの向きバリエーション「動画側へやや右回転」の角度（ドールから見て
//              右＝画面左の動画側なので、ルート回転としてはマイナス方向）
//   yawChance= 座りが選ばれるたびに右回転バリエーションになる確率（残りは正面）
const SITVIEW_CFG = { pitchDeg: 2, yawDeg: -15, yawChance: 0.5 };
let sitYawVar = 0;      // 現在の座りポーズに適用中の向きバリエーション（度。0=正面 / SITVIEW_CFG.yawDeg=右回転）。playPose が座りのたびに抽選する
// fix128: 立ちポーズにも向きバリエーションを持たせる（ユーザー承認 2026-12-09）。
// 座り版（fix68）と同じ作法・同じ角度/確率で、ポーズ資産を増やさずに見え方の
// 差分を稼ぐ。抽選は playPose が立ちのたびに行い（座りとは排他）、実際の回転は
// animate が rootDeg に standYawVar を加えて行う。ピッチ補正は座り専用なので無い。
const STANDVIEW_CFG = { yawDeg: -15, yawChance: 0.5 };
let standYawVar = 0;    // 現在の立ちポーズに適用中の向きバリエーション（度。0=正面 / STANDVIEW_CFG.yawDeg=右回転）。playPose が立ちのたびに抽選する
let sitPitchVal = 0;    // カメラピッチの現在値（rad）。animate が目標（座り中=pitchDeg / それ以外=0）へ ease させる
let rootYVal = 0;       // fix82: root.position.y の現在値（ポーズごとの配置オフセットへ ease させる。目標は poseRootYOffset）
let framingS = 0, framingTopW = 0, unionWinH = 0, winHVal = 0;   // fix82（項目2b）: 全身フレーミングの確定値（S / frustum 上端のワールド Y / union の窓高さ）と、窓高さの現在値（ease 用）。applyFraming が確定させる
let camBasePos = null;  // applyFraming が決めたカメラ位置 {x, y}（ピッチ回転の注視点。z は常に 3）
async function loadPoses() {
  const loader = new GLTFLoader(); loader.register(p => new VRMAnimationLoaderPlugin(p));
  // fix116: ポーズは userData/poses/ の1本から読む（サブフォルダ＝
  // グループ、直下＝既定プール）。フォルダ方式が使えない環境（API が
  // 無い開発・検証時）だけ、従来の同梱マニフェストへ倒す。フォルダ走査
  // が成功した場合は、グループが空でもマニフェストへは戻らない
  // （エクスプローラで消したポーズを復活させないため。fix104 以来）。
  let viaFolder = false;
  if (window.api && api.listPoses && api.getPose) {
    try { viaFolder = await loadPoseRootPoses(loader); } catch { viaFolder = false; }
  }
  if (!viaFolder) {
    let manifest;
    try { manifest = await (await fetch('poses/index.json')).json(); } catch { manifest = null; }
    if (manifest) {
      const tag = modelTag();
      const files = [...(manifest.common || []), ...(tag !== 'common' ? (manifest[tag] || []) : [])];
      for (const f of files) {
        try {
          const g = await loader.loadAsync('poses/' + f.file);
          registerPoseAnim(f.file, g, f);
        } catch { /* 読めないポーズは飛ばす */ }
      }
    }
  }
}
// fix116: poses/ ルートの走査結果からポーズを登録する。走査できたら
// true（1件も登録できなくても true。空のグループは「ポーズなし」が
// 正しい状態で、マニフェストへ戻ると消したポーズが復活してしまう。
// fix104 以来の規則）。
// 登録順: 選択中グループ → それ以外のグループ（名前順）→ 直下プール。
// 最初に登録された立ちポーズが measurePoseFit の基準ポーズになるため、
// 選択中グループ（通常は初期フォルダ「立ち：かっこいい」）を先に読む
// ことで、基準が旧同梱セットと同じ「壁を背に寄り掛かる」になる。
// グループ内では種ファイルの並び（main の POSE_SEEDS と同じ）を優先する。
const filePoseId = rel => 'file/' + rel;
const POSE_SEED_ORDER = ['壁を背に寄り掛かる.vrma', '壁を背に寄り掛かる2.vrma', 'ちょっと偉そう.vrma', '男性座り.vrma', '男性座り2.vrma'];
function sortGroupFiles(files) {
  return files.slice().sort((a, b) => {
    const pa = POSE_SEED_ORDER.indexOf(a), pb = POSE_SEED_ORDER.indexOf(b);
    if (pa !== pb) return (pa < 0 ? 999 : pa) - (pb < 0 ? 999 : pb);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}
async function loadPoseRootPoses(loader) {
  let scan = null;
  try { scan = normalizeGroupScan(await api.listPoses()); } catch { return false; }
  poseScan = scan;
  const sel = poseGroup();
  const ordered = scan.groups.slice().sort((a, b) => (a.name === sel ? 0 : 1) - (b.name === sel ? 0 : 1));
  for (const g of ordered) {
    for (const file of sortGroupFiles(g.files)) {
      try { await loadOneFilePose(loader, g.name + '/' + file, file, g.name); } catch { /* 壊れたポーズは飛ばす（他のグループには影響させない） */ }
    }
  }
  for (const name of scan.files) {
    try { await loadOneFilePose(loader, name, name, null); } catch { /* 壊れたポーズは飛ばす */ }
  }
  return true;
}
// VRMA のアニメーションからポーズ用クリップを作る共通処理（fix104 で
// loadOneFilePose から切り出し）: 頭・首トラックの除去と、humanoid の
// 中核ボーンへのトラックが無ければポーズとして成立しないファイルと
// して弾く検証を含む。作れなければ null。
function buildPoseClip(anim) {
  const clip = createVRMAnimationClip(anim, vrm);
  const headSet = boneTrackSet(['head', 'neck']);
  clip.tracks = clip.tracks.filter(tr => !headSet.has(tr.name));
  const coreSet = boneTrackSet(['hips', 'chest', 'spine', 'leftUpperLeg', 'rightUpperLeg', 'leftUpperArm', 'rightUpperArm']);
  if (clip.tracks.filter(tr => coreSet.has(tr.name)).length < 2) return null;
  if (!clip.tracks.length) return null;
  return clip;
}
// ポーズ1件の登録: クリップ化→頭トラック除去→アクション化→プール振り分け。
// 同梱ポーズとユーザー追加ポーズ（fix79）で共用する。登録できたら true。
function registerPoseAnim(id, g, f) {
  const anim = g && g.userData.vrmAnimations && g.userData.vrmAnimations[0];
  if (!anim) return false;
  const clip = createVRMAnimationClip(anim, vrm);
  // 頭と首はポーズ側に渡さない: 視線・振り向きは手続き制御が単独で持つ（二重制御で首が回るのを防ぐ）
  const headSet = boneTrackSet(['head', 'neck']);
  clip.tracks = clip.tracks.filter(tr => !headSet.has(tr.name));
  if (!clip.tracks.length) return false;
  return registerPoseClip(id, clip, f);
}
function registerPoseClip(id, clip, f) {
  const act = mixer.clipAction(clip);
  act.setLoop(THREE.LoopOnce); act.clampWhenFinished = true;
  poseActions[id] = act;
  if (f.label) poseLabels[id] = f.label;   // fix80: 表示名（「姿勢：スタイル」表記）
  if (f.front) frontPoseIds.add(id);   // fix63: 顔が正面を向く前提のポーズ（animate が体の基準角を正面に固定する）
  const use = f.use || 'both';
  // fix63: 'all' = 覗き/対面/全身の全プール（fix59 の JSON ポーズの 'all' と同じ意味。
  // 通常ポーズは全身表示でも使うため）。'full' = 全身プールのみ（座りポーズ。fix82: スタイル「座り：かっこいい」選択時に選ばれる）
  if (use === 'full') { posePools.full.push(id); sitPoseIds.add(id); }   // fix64: 全身プール専用＝座りポーズとして記録する
  else if (use === 'all') { posePools.peek.push(id); posePools.face.push(id); posePools.full.push(id); }
  else { if (use !== 'face') posePools.peek.push(id); if (use !== 'peek') posePools.face.push(id); }
  return true;
}
// ===== fix80: ユーザー追加ポーズの「立ち/座り」自動分類 =====
// 追加ポーズは読み込みのたびに実測して分類する（分類結果は保存しない）。
// 実測は measurePoseFit と同じ作法（ポーズを適用→humanoid.update→生ボーンの
// ワールド座標を読む）で、腰の高さ・大腿の向き・膝の曲がり・足の浮きを取る。
// 判定の物差しは fix63 の実測値: 座り1（male_sit1）は腰レスト比 約0.56・膝
// 38°/39°、座り2（male_sit2）は腰は立位並みだが大腿が前＋膝 77°/85°＋足浮き、
// 立ち（normal1〜3）は腰レスト比 約0.98・大腿は真下・膝 4°/3°・接地。
// [fix80-classify-begin]
// 分類の純粋関数。m = { waistRatio, thighDownL, thighDownR, kneeBendL, kneeBendR }
//   waistRatio = ポーズ時の腰の高さ ÷ レスト時の腰の高さ
//   thighDown  = 大腿方向の「真下」成分（1=真下に伸びている, 0=水平に前へ）
//   kneeBend   = 膝の曲がり（度。0=まっすぐ）
// 座りの条件: 両脚とも大腿が真下でなく（<0.6）、かつ
//   (a) 膝が十分に折れている（平均25°以上）、または
//   (b) 両脚とも大腿がほぼ水平（<0.35。脚を前に伸ばして座る形は膝が伸びても座り）、または
//   (c) 腰が明確に低く（レスト比<0.75）膝も折れ気味（平均20°以上。低い椅子など）
// それ以外は立ち（浮いていても脚がまっすぐ下なら立ち）。
function classifyPosePosture(m) {
  const bothThighsFwd = m.thighDownL < 0.6 && m.thighDownR < 0.6;
  const kneeAvg = (m.kneeBendL + m.kneeBendR) / 2;
  if (bothThighsFwd && kneeAvg >= 25) return 'sit';
  if (m.thighDownL < 0.35 && m.thighDownR < 0.35) return 'sit';
  if (bothThighsFwd && m.waistRatio < 0.75 && kneeAvg >= 20) return 'sit';
  return 'stand';
}
// [fix80-classify-end]
// レスト姿勢（ポーズ未適用）の腰の高さと足裏の低さをモデルごとに1回だけ測って保持する
let restPostureRef = null;
function measureRestPosture() {
  if (restPostureRef || !vrm) return restPostureRef;
  for (const a of Object.values(poseActions)) a.stop();
  if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
  vrm.humanoid.update();
  root.updateMatrixWorld(true);
  const rp = k => { const n = vrm.humanoid.getRawBoneNode(k); return n ? n.getWorldPosition(new THREE.Vector3()) : null; };
  const hips = rp('hips'), fl = rp('leftFoot'), fr = rp('rightFoot');
  if (!hips) return null;
  restPostureRef = { hipsY: hips.y, footMinY: Math.min(fl ? fl.y : 1e9, fr ? fr.y : 1e9) };
  return restPostureRef;
}
// クリップを実際に適用して関節を実測する（classifyPosePosture への入力＋ログ用）。
// 終わったらポーズ未適用の状態に戻す。実測できなければ null。
function measurePosePosture(clip) {
  if (!mixer || !vrm) return null;
  const rest = measureRestPosture();
  if (!rest) return null;
  for (const a of Object.values(poseActions)) a.stop();
  if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
  const act = mixer.clipAction(clip);
  act.reset(); act.setEffectiveWeight(1); act.play();
  mixer.update(3);
  vrm.humanoid.update();   // 正規化→生ボーンへ伝播（measurePoseFit と同じ要点）
  root.updateMatrixWorld(true);
  const rp = k => { const n = vrm.humanoid.getRawBoneNode(k); return n ? n.getWorldPosition(new THREE.Vector3()) : null; };
  const hips = rp('hips');
  const leg = side => {
    const hj = rp(side + 'UpperLeg'), kn = rp(side + 'LowerLeg'), an = rp(side + 'Foot');
    if (!hj || !kn || !an) return null;
    const th = kn.clone().sub(hj), sh = an.clone().sub(kn);
    if (th.lengthSq() < 1e-8 || sh.lengthSq() < 1e-8) return null;
    return { down: -th.clone().normalize().y, bend: THREE.MathUtils.radToDeg(th.angleTo(sh)), footY: an.y };
  };
  const L = leg('left'), R = leg('right');
  act.stop();
  if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
  vrm.humanoid.update();
  if (!hips || !L || !R) return null;
  return {
    waistRatio: rest.hipsY > 0.01 ? hips.y / rest.hipsY : 1,
    thighDownL: L.down, thighDownR: R.down,
    kneeBendL: L.bend, kneeBendR: R.bend,
    footLift: Math.min(L.footY, R.footY) - rest.footMinY,
  };
}

// ===== fix79→fix116: ファイルポーズ（poses/ ルートの .vrma） =====
// .vrma は userData/poses/ に置かれる（本体フォルダは fix 上書きで
// 差し替わるため置かない）。サブフォルダ＝グループ、直下＝既定プール。
// ここでは走査で見つかったファイル本体を IPC で受け取り、登録する。
// fix95: メニューの「VRMAを読み込む」（ダイアログ取り込み）は削除した。
// 追加はフォルダへのファイル配置のみで、起動時とモデル読み込み時の走査で
// 登録される。不正な .vrma はトーストで却下せず、走査時に読み飛ばす。
// fix80: 登録時に実測で「立ち/座り」を自動分類し、立ちは通常ポーズ
// （use:'all'・正面扱い）、座りは座りプール（use:'full'）へ振り分ける。
// fix116: この実測分類を全ポーズ（旧カテゴリ種を含む）に広げた。姿勢は
// フォルダ名では決まらない。ID は 'file/<相対表記>' とする。クリップは
// モデルごとに作り直す（createVRMAnimationClip が現在のモデルへ束縛
// するため、loadPoses のたびに登録し直すのが正しい）。
const filePoseIds = new Set();   // 登録済みのファイルポーズの ID 集合
let poseGroupOf = {};            // fix116: ポーズ ID -> 所属グループ名（グループ内ポーズのみ。モデル切替で作り直す）
let poseScan = null;             // fix116: main の poses/ 走査結果の控え（null = 未取得。メニュー組み直し用）
const poseDisplayName = name => String(name).replace(/\.vrma$/i, '');
// fix80: ポーズの表示名を返す（model info ログ・削除メニュー・トースト用）。
// 登録済みなら「姿勢：ファイル名」、未登録（モデル未読み込み時など）は素の名前。
const poseLabel = id => poseLabels[id] || (id && id.startsWith('file/') ? poseDisplayName(id.slice('file/'.length).split('/').pop()) : id);
// fix116: rel は poses/ からの相対表記（直下はファイル名、グループ内は
// '<フォルダ名>/<ファイル名>'）。fileName は表示用のファイル名部分、
// groupName は所属グループ名（直下は null）。
async function loadOneFilePose(loader, rel, fileName, groupName) {
  const id = filePoseId(rel);
  if (poseActions[id]) {   // 登録済みなら何もしない
    filePoseIds.add(id);
    if (groupName) poseGroupOf[id] = groupName;
    return true;
  }
  let g = null;
  try {
    const buf = window.api && api.getPose ? await api.getPose(rel) : null;
    if (!buf) throw new Error('file not readable');
    const ab = buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf;
    g = await loader.parseAsync(ab, '');
  } catch {
    return false;   // fix95: フォルダ配置のみの運用では、不正なファイルは走査時に読み飛ばす（トースト却下はしない）
  }
  const anim = g.userData.vrmAnimations && g.userData.vrmAnimations[0];
  if (!anim) {
    return false;
  }
  // 検証: humanoid の中核ボーン（腰・胸・脚・腕）へのトラックが無ければ、
  // ポーズとして成立しないファイルとして弾く（VRM 本体や無関係な glTF 等）。
  // fix104: クリップ化と検証は buildPoseClip に一元化した。
  const clip = buildPoseClip(anim);
  if (!clip) {
    return false;
  }
  // fix80→fix116: 実測で「立ち/座り」を自動分類する。座りは座りプール
  // （use:'full'）へ入れ、表示名も分類に合わせる。実測値と結果は
  // pointer.log に残す（後から「なぜ座り/立ちになったか」を追える）。
  // グループ内ポーズも直下ポーズも分類は同じで、違うのは所属グループの
  // 記録だけ（絞り込みは選択時に行う）。
  const pm = measurePosePosture(clip);
  const posture = pm ? classifyPosePosture(pm) : 'stand';
  plog('pose classify: ' + rel +
    (pm ? ' waist=' + pm.waistRatio.toFixed(2) +
      ' thighDown=' + pm.thighDownL.toFixed(2) + '/' + pm.thighDownR.toFixed(2) +
      ' knee=' + pm.kneeBendL.toFixed(0) + '/' + pm.kneeBendR.toFixed(0) +
      ' footLift=' + pm.footLift.toFixed(2) : ' measure=failed') +
    ' -> ' + posture + (groupName ? ' group=' + groupName : ' group=(pool)'));
  if (!registerPoseClip(id, clip, {
    use: posture === 'sit' ? 'full' : 'all', front: true,
    label: (posture === 'sit' ? '座り：' : '立ち：') + poseDisplayName(fileName),
  })) {
    return false;
  }
  filePoseIds.add(id);
  if (groupName) poseGroupOf[id] = groupName;
  return true;
}
// fix95: メニュー「VRMAを読み込む」の本体だった addUserPoses は削除した。
// 追加は poses/ へのファイル配置のみで、登録は起動時・モデル読み込み
// 時の loadPoseRootPoses（走査）に一本化されている。配置したファイルは
// 次回起動時（またはモデルの読み直し時）に自動で加わる。
// 追加ポーズの削除: プールと実測から外し、userData 側のファイルも消す。
// 全身フレーミングの union は「全ポーズを含む」ための余裕なので、削除した
// ポーズの分が残っていても安全側（僅かに広いまま）で問題ない。再計測はしない。
async function deleteFilePose(id) {
  const name = id.slice('file/'.length);
  const lbl = poseLabel(id);   // fix80: 削除前に表示名（「姿勢：ファイル名」）を控える
  if (currentPose === id) { const p = pickInitialPose(); if (p && p !== id) playPose(p, 0.3); }
  const act = poseActions[id];
  if (act) {
    act.stop();
    if (mixer) { try { mixer.uncacheAction(act.getClip(), act.getRoot()); } catch { /* キャッシュ掃除は任意 */ } }
  }
  delete poseActions[id];
  delete poseFit[id];
  for (const k of ['peek', 'face', 'full']) posePools[k] = posePools[k].filter(n => n !== id);
  frontPoseIds.delete(id);
  sitPoseIds.delete(id);   // fix80: 座り分類されたポーズは座りプールからも外す
  delete poseLabels[id];
  delete poseGroupOf[id];   // fix116: グループ所属の記録も外す（削除メニューは直下のみだが念のため）
  filePoseIds.delete(id);
  if (window.api && api.deletePose) { try { await api.deletePose(name); } catch { /* ファイル削除の失敗はプール除外だけでも成立させる */ } }
  refreshUserPoseMenu();
  say('追加ポーズを削除しました: ' + lbl, 4000);
}
function playPose(name, fade = 1.0) {
  const act = name && poseActions[name];
  if (!act || name === currentPose) return;
  const prev = currentPose && poseActions[currentPose];
  act.reset(); act.setEffectiveWeight(1); act.fadeIn(fade); act.play();
  if (prev && prev !== act) prev.fadeOut(fade);
  prevPoseName = currentPose; curFadeDur = Math.max(fade, 0.01);
  currentPose = name; lastPoseSwitch = t;
  // fix68: 座りポーズの向きバリエーション（ポーズ自体は増やさず角度違いとして扱う）。
  // 座りが選ばれるたびに「正面」か「動画側へやや右回転」かを抽選し、実際の回転は
  // animate が rootDeg に sitYawVar を加えて行う。通常ポーズでは常に 0（正面規則は不変）。
  sitYawVar = sitPoseIds.has(name) ? (Math.random() < SITVIEW_CFG.yawChance ? SITVIEW_CFG.yawDeg * sideSign() : 0) : 0;   // fix137: 「動画側へ」の符号は配置で反転する
  // fix128: 立ちポーズも同じ抽選を（座りとは排他）。全ての切替経路（初期・定期・
  // 手動・表示範囲切替）は playPose を通るため、抽選はここ1箇所で一貫する。
  standYawVar = sitPoseIds.has(name) ? 0 : (Math.random() < STANDVIEW_CFG.yawChance ? STANDVIEW_CFG.yawDeg * sideSign() : 0);   // fix137: 同上
  randomHand();   // ポーズが変わるたび手の形もランダムに
  if ((cfg.framing || CFG.framing) === 'full') applyFraming(true);   // 全身はポーズ実測に合わせて即組み直す（実行時計測はしない）。fix82: 窓高さだけは loop 側の ease に任せるため fromPoseSwitch で呼ぶ
}
function randomHand() {
  const ids = Object.keys(handActions).filter(id => id !== currentHand);
  if (ids.length) applyHand(ids[Math.floor(Math.random() * ids.length)]);
}
function pickPose(pool) { return pickFromIdsR(posePools[pool], currentPose, Math.random); }   // fix94: 中核は pickFromIdsR（従来と同一規則）
// fix64: 座りデフォルト用の選択（pickSitDefault）は現行でも使う。
// pickAlternating（座りと通常の交互選択）は fix64〜81 の「自動」挙動用で、
// fix82 のスタイル選択への置き換えで呼び出し経路は無くなった。純粋関数の
// 切り出し範囲（単体テスト対象）の記録として定義だけ残す。
// [fix64-pick-begin]
// full プールから次を選ぶ（旧・高身長×全身用）: 現在が座りなら通常から、
// 現在が通常（または未選択）なら座りから選ぶ＝座り→通常→座り→通常…と
// 交互になる。現在ポーズは候補から外す。片側が空ならもう片側から選ぶ。
// 両側とも空なら null。（fix82 以降は未使用）
function pickAlternating(fullPool, sits, current, rng) {
  const sitsL = fullPool.filter(n => sits.has(n) && n !== current);
  const normsL = fullPool.filter(n => !sits.has(n) && n !== current);
  const curIsSit = current != null && sits.has(current);
  const primary = curIsSit ? normsL : sitsL;
  const secondary = curIsSit ? sitsL : normsL;
  const c = primary.length ? primary : secondary;
  return c.length ? c[Math.floor(rng() * c.length)] : null;
}
// 座りデフォルト用: 現在と違う座りを選ぶ。座りが1つしかなければ（現在と同じでも）
// それを返す。座りが読み込めていなければ null。
function pickSitDefault(fullPool, sits, current, rng) {
  const all = fullPool.filter(n => sits.has(n));
  if (!all.length) return null;
  const c = all.filter(n => n !== current);
  return c.length ? c[Math.floor(rng() * c.length)] : all[0];
}
// [fix64-pick-end]
// [fix65-pick-begin]
// fix65: 「通常のみ」モード用: プールから除外集合（座り）を除いて選ぶ純粋関数。
// 現在ポーズは候補から外す。尽きたら「現在以外」条件を緩めて探し、それも無ければ null。
function pickExcluding(pool, exclude, current, rng) {
  const c = pool.filter(n => !exclude.has(n) && n !== current);
  if (c.length) return c[Math.floor(rng() * c.length)];
  const c2 = pool.filter(n => !exclude.has(n));
  return c2.length ? c2[0] : null;
}
// [fix65-pick-end]
// fix116: 座り寄せ（読み込み時・全身への切替時に、必要なら座りポーズへ
// 寄せる）が働く状態か。fix82〜115 では「座りカテゴリを選んだ時」だけ
// だったが、フォルダ名から姿勢が分からなくなったため、条件は実測分類
// ベースに変えた: 全身表示で、選択中グループに座りポーズがあり、かつ
// そのグループに立ちポーズが1つも無い（＝座りだけのグループ）場合に
// 限る。立ちと座りが混ざるグループでは勝手に座らせない（ローテーション
// に任せる）。直下プールはグループの性質に数えない。
function groupSitActive() {
  if ((cfg.framing || CFG.framing) !== 'full') return false;
  const g = poseGroup();
  let hasSit = false, hasStand = false;
  for (const id of posePools.full) {
    if (poseGroupOf[id] !== g) continue;
    if (sitPoseIds.has(id)) hasSit = true; else hasStand = true;
  }
  if (hasSit && !hasStand) return true;
  // グループ情報が全く無い環境（フォルダ方式が使えない場合）では従来
  // 判定に倒す（fix104 のフォールバックと同じ考え方）。
  return Object.keys(poseGroupOf).length === 0 && sitPoseIds.size > 0 && posePools.full.length > 0;
}
// 座り寄せが有効な状態で、現在ポーズが座りでなければ選択中グループの
// 座りへ遷移する（読み込み時・全身への切替時に呼ぶ）。既に座り / 座りが
// 無い / 対象外の状態では何もせず false を返す。fix82〜115 の
// ensureSitDefault の置き換え。
function ensureGroupSit(fade = 0.6) {
  if (!groupSitActive()) return false;
  if (currentPose && sitPoseIds.has(currentPose)) return false;
  const g = poseGroup();
  const cands = posePools.full.filter(id => sitPoseIds.has(id) &&
    (poseGroupOf[id] === g || (Object.keys(poseGroupOf).length === 0 && !poseGroupOf[id])));
  const s = pickSitDefault(cands, sitPoseIds, currentPose, Math.random);
  if (!s) return false;
  playPose(s, fade);
  return true;
}
// [fix116-pick-begin]
// fix116: ポーズ選択の中核（純粋関数。単体テスト対象）。状態を st で受ける:
//   st = { group, groupOf, pools, current }
//   group   = 選択中のグループ名（フォルダ名）
//   groupOf = ポーズ ID -> グループ名（直下プール・マニフェスト由来は未登録）
// 候補は「選択中グループのポーズ＋直下プール（所属なし）」だけ。他の
// グループのポーズは混ぜない。候補が現在のプールに無い場合（座りだけの
// グループ×顔アップ表示など）はプール全体へフォールバックする（選んでも
// 永遠に切り替わらない状態を避ける。全身への切替で寄せるのは
// setPoseGroup 側が担う）。
function pickFromIdsR(ids, current, rng) {
  if (!ids || !ids.length) return null;
  const c = ids.filter(n => n !== current);
  return c.length ? c[Math.floor(rng() * c.length)] : ids[0];
}
function pickPoseCore(st, pool, rng) {
  const ids = st.pools[pool] || [];
  const groupOf = st.groupOf || {};
  const inScope = ids.filter(id => !groupOf[id] || groupOf[id] === st.group);
  return pickFromIdsR(inScope, st.current, rng) || pickFromIdsR(ids, st.current, rng);
}
// [fix116-pick-end]
// 定期切替・表示範囲切替用の選択（fix116: グループで絞る。中核は
// pickPoseCore）。fix82〜115 のスタイル別分岐（座りスタイルは座りだけ／
// 立ちスタイルは座り除外）は、グループ制への統一に伴い廃止した（座り
// だけのグループでは自然に座り同士になる）。
function pickPoseSmart(pool) {
  return pickPoseCore({
    group: poseGroup(), groupOf: poseGroupOf,
    pools: posePools, current: currentPose,
  }, pool, Math.random);
}
// fix116: 読み込み直後・ポーズ削除直後など「とにかく1つ選ぶ」場面の
// 選択。選択中グループのポーズを優先し、表示範囲に合うプールから探す
// （全身なら全身プール優先、それ以外は対面→覗き→全身の順）。グループ
// 内に無ければ pickPoseSmart 経由（直下プールを含む）。
function pickInitialPose() {
  const g = poseGroup();
  const order = (cfg.framing || CFG.framing) === 'full' ? ['full', 'face', 'peek'] : ['face', 'peek', 'full'];
  for (const p of order) {
    const id = pickFromIdsR(filterPoolByGroup(posePools[p], poseGroupOf, g), currentPose, Math.random);
    if (id) return id;
  }
  return pickPoseSmart('face') || pickPoseSmart('peek');
}

// ===== 手の形（ユーザー自作JSONライブラリ由来のVRMA。指トラックだけを別ミキサーで重ねる） =====
let handMixer = null, handActions = {}, handList = [], currentHand = null;
async function loadHands() {
  let manifest;
  try { manifest = await (await fetch('hands/index.json')).json(); } catch { return; }
  // fix59: マニフェストで "exclude": true の手はプールに入れない（ファイルは残す。
  // 力の籠った手＝パー/グーをランダム選択から外すための指定。ユーザー決定）
  handList = (manifest.hands || []).filter(h => !h.exclude);
  const loader = new GLTFLoader(); loader.register(p => new VRMAnimationLoaderPlugin(p));
  for (const h of handList) {
    try {
      const g = await loader.loadAsync('hands/' + h.file);
      const anim = g.userData.vrmAnimations && g.userData.vrmAnimations[0];
      if (!anim) continue;
      const clip = createVRMAnimationClip(anim, vrm);
      const fingerBones = [];
      for (const side of ['left', 'right']) for (const f of ['Thumb', 'Index', 'Middle', 'Ring', 'Little']) for (const j of ['Metacarpal', 'Proximal', 'Intermediate', 'Distal']) fingerBones.push(side + f + j);
      const keep = boneTrackSet(fingerBones);
      clip.tracks = clip.tracks.filter(tr => keep.has(tr.name));
      if (!clip.tracks.length) continue;
      const act = handMixer.clipAction(clip);
      act.setLoop(THREE.LoopOnce); act.clampWhenFinished = true;
      handActions[h.id] = act;
    } catch { /* 読めない手は飛ばす */ }
  }
  const ids = Object.keys(handActions);
  if (ids.length) applyHand(ids[Math.floor(Math.random() * ids.length)], 0);   // 手の形はランダム適用（切替UIは廃止）
}
function applyHand(id, fade = 0.4) {
  const act = id && handActions[id];
  if (!act || id === currentHand) return;
  const prev = currentHand && handActions[currentHand];
  act.reset(); act.setEffectiveWeight(1); act.fadeIn(fade); act.play();
  if (prev && prev !== act) prev.fadeOut(fade);
  currentHand = id;
}

// ===== fix92: 箱入りドール判定と専用モードは削除した =====
// fix60 で入れた「テクスチャ alpha 実測による箱入り自動判定」と、箱入り時の
// 専用挙動（正面 A ポーズ固定・ポーズ/手ポーズなし・視線と表情のみ・頭基準
// 配置の対象外）は、実機で判定が効かず、通常モーションでも問題なかったため
// 丸ごと削除した（ユーザー決定 2026-12-08）。箱入りモデルも通常モデルと
// まったく同じ扱いになる。cfg.boxClass 等の設定値も使わない。

// ===== fix79: 読み込み中表示（項目6） =====
// 読み込みの間、計測中のポーズ適用やフレーミングの組み直しといった「乱れた
// 中間状態」が見えてしまうため、モデル確定まではドールを隠して
// 「読み込み中…」を出す。表示はドール表示領域側（layout が位置を決め、
// プレイヤー矩形には重ならない）。動画再生には一切触らない。
// 解除は loop 側: 読み込み＋計測＋フレーミングが済んだ後、実際に数フレーム
// 描画してからフェードで出す。失敗時は setVrm の catch が即座に戻す。
// fix90: 手動読み込みも起動時と同じ待ち手順にする。起動時は setVrm の完了後に
// 初めて loop が始まるため、フレーム数は「確定後の描画」だけを数える。だが
// 手動読み込みでは loop が回り続けているため、開始時点で立てたゲートは
// parse/ポーズ読み込みの await 中に描画される中間状態のフレームで消費され、
// 確定前に開いてしまっていた（整っていない姿が一瞬見える原因）。そこで
// ゲートに armed を追加し、フレーム数は setVrmInner の完了（実測・
// フレーミング確定）後に初めて数え始めるようにした。数えるフレームは
// 起動時と同様「確定後の新モデルの描画」だけになる。
let loadGate = null;   // { frames: 解除までに描画する残りフレーム数, armed: 数え始めてよいか }。null = 読み込み中でない
function showLoading() {
  if (loadingEl) loadingEl.hidden = false;
  canvas.style.opacity = '0';
  loadGate = { frames: 3, armed: false };
}
function cancelLoading() {   // 失敗時: メッセージが出っぱなしにならないよう、その場で表示を戻す
  loadGate = null;
  if (loadingEl) loadingEl.hidden = true;
  canvas.style.opacity = '';
}
// ===== fix118: VRM 差し替え時の保護 =====
// 従来の setVrmInner は冒頭で旧モデルを破棄してから新モデルを構築していた
// ため、読み込み/解析に失敗するとドールが消えたままになっていた。fix118
// では「新しいモデルが正常に立つまで旧モデルを残す」方式に変える:
// - setVrmInner は旧 root を破棄せず、構築が全て終わった末尾（commit）で
//   初めて旧 root を外して破棄する。
// - setVrm は開始前にモデル関連の状態を退避し、失敗したら構築途中の新
//   モデルの残骸を片付けてから退避した状態へ巻き戻す。
// 仕草・視線・表情などのスケジューラ状態は setVrmInner が従来どおり作り
// 直す（null/初期値に戻る）ため巻き戻しの対象に含めない（旧モデルでも
// そのまま安全に再開できる）。対象は「新モデルの骨や実測値を指すもの」
// に限る。frontPoseIds 等の const な Set は中身のコピーを退避する。
function snapshotModelState() {
  if (!vrm || !root) return null;   // 初回読み込み（旧モデルなし）は退避不要
  return {
    vrm, root, head, spine, eyeL, eyeR,
    mixer, poseActions, posePools, currentPose, poseFit, baseBox, prevPoseName, curFadeDur, lastPoseSwitch,
    poseLabels, restPostureRef, poseGroupOf,
    frontPoseIds: new Set(frontPoseIds), sitPoseIds: new Set(sitPoseIds), filePoseIds: new Set(filePoseIds),
    handMixer, handActions, currentHand,
    M, K, isTallModel, fullUnionFit, bandFit, fitSets137,
    curYaw, curHeadYaw, sitYawVar, standYawVar, sitPitchVal, rootYVal,
    framingS, framingTopW, unionWinH, winHVal, camBasePos,
    exprShares, exprSharesVrm, poseLock,
  };
}
function rollbackModelState(prev) {
  // 構築途中の新モデルの残骸を片付ける（シーンに入っていたら外して破棄）
  try { if (root && root !== prev.root) { scene.remove(root); VRMUtils.deepDispose(root); } } catch { /* 片付けの失敗で巻き戻し自体を止めない */ }
  try { if (mixer && mixer !== prev.mixer) mixer.stopAllAction(); } catch { /* 同上 */ }
  vrm = prev.vrm; root = prev.root; head = prev.head; spine = prev.spine; eyeL = prev.eyeL; eyeR = prev.eyeR;
  mixer = prev.mixer; poseActions = prev.poseActions; posePools = prev.posePools; currentPose = prev.currentPose;
  poseFit = prev.poseFit; baseBox = prev.baseBox; prevPoseName = prev.prevPoseName; curFadeDur = prev.curFadeDur; lastPoseSwitch = prev.lastPoseSwitch;
  poseLabels = prev.poseLabels; restPostureRef = prev.restPostureRef; poseGroupOf = prev.poseGroupOf;
  frontPoseIds.clear(); for (const x of prev.frontPoseIds) frontPoseIds.add(x);
  sitPoseIds.clear(); for (const x of prev.sitPoseIds) sitPoseIds.add(x);
  filePoseIds.clear(); for (const x of prev.filePoseIds) filePoseIds.add(x);
  handMixer = prev.handMixer; handActions = prev.handActions; currentHand = prev.currentHand;
  M = prev.M; K = prev.K; isTallModel = prev.isTallModel; fullUnionFit = prev.fullUnionFit; bandFit = prev.bandFit;
  fitSets137 = prev.fitSets137 || { right: null, left: null };   // fix137: 両側の実測スナップショットも巻き戻す（有効側の載せ直しは末尾の applyFraming 前に activateFits137 で行う）
  curYaw = prev.curYaw; curHeadYaw = prev.curHeadYaw; sitYawVar = prev.sitYawVar; standYawVar = prev.standYawVar; sitPitchVal = prev.sitPitchVal; rootYVal = prev.rootYVal;
  framingS = prev.framingS; framingTopW = prev.framingTopW; unionWinH = prev.unionWinH; winHVal = prev.winHVal; camBasePos = prev.camBasePos;
  exprShares = prev.exprShares; exprSharesVrm = prev.exprSharesVrm;
  poseLock = prev.poseLock; refreshPoseLockMenu();
  // 旧モデルのポーズ/手ポーズの再生と配置を戻す（旧 mixer は setVrmInner
  // 冒頭で stopAllAction されているため、現在ポーズを頭から再生し直す）
  try {
    if (currentPose && poseActions[currentPose]) { const a = poseActions[currentPose]; a.reset(); a.setEffectiveWeight(1); a.play(); }
    if (currentHand && handActions[currentHand]) { const h = handActions[currentHand]; h.reset(); h.setEffectiveWeight(1); h.play(); }
    if (vrm) vrm.update(0);
    activateFits137();   // fix137: 現在の配置側の実測セットへ載せ直してから組み直す
    applyFraming();
    if ((cfg.framing || CFG.framing) === 'full') applyWinH(poseWinH(currentPose));
  } catch (e) { plog('fix118 rollback error: ' + String((e && e.message) || e).slice(0, 160)); }
}
// ===== fix119: モデル診断情報（表示専用） =====
// 読み込み中モデルの重さの目安を集計する。集計は setVrmInner の commit
// 直前（＝表示が確定したモデルについて）だけで行い、メニューを開く
// たびの走査はしない。失敗した差し替えでは commit に到達しないため、
// 情報は前のモデルのもののまま残る（fix118 の巻き戻しと整合）。
// あくまで情報表示のみで、VRM を書き換える処理は一切しない。
// fix125: 表示先は設定・その他からモデルメニューのフライアウトへ
// 移った（そちらは main のファイル単体パースが正本）。この読み込み時
// 集計は pointer.log への記録用として残す（フライアウトの値との
// 照合にも使える）。
let modelInfo119 = null;
function collectModelInfo119(buf, gltf, vrmObj) {
  const info = { size: 0, meshes: 0, materials: 0, textures: 0, texW: 0, texH: 0, joints: 0 };
  if (buf) info.size = buf.byteLength != null ? buf.byteLength : (buf.length || 0);
  const mats = new Set(), texs = new Set();
  if (gltf && gltf.scene) gltf.scene.traverse(o => {
    if (!o.isMesh) return;
    info.meshes++;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material])) if (m) mats.add(m);
  });
  for (const m of mats) {
    for (const k in m) { const v = m[k]; if (v && v.isTexture) texs.add(v); }
    // MToon 等の ShaderMaterial はテクスチャを uniforms の中に持つ（通常の
    // プロパティには出てこない）ため、そちらも見る
    if (m.uniforms) for (const k in m.uniforms) { const u = m.uniforms[k]; if (u && u.value && u.value.isTexture) texs.add(u.value); }
  }
  info.materials = mats.size; info.textures = texs.size;
  let bestArea = -1;
  for (const tx of texs) {
    const im = tx.image; if (!im) continue;
    const wdt = im.width || 0, hgt = im.height || 0;
    if (wdt * hgt > bestArea) { bestArea = wdt * hgt; info.texW = wdt; info.texH = hgt; }   // 最大解像度は面積最大のテクスチャの寸法で代表させる
  }
  try { const mgr = vrmObj && vrmObj.springBoneManager; if (mgr && mgr.joints) info.joints = mgr.joints.size != null ? mgr.joints.size : mgr.joints.length || 0; } catch { /* 数えられなければ 0 のまま */ }
  return info;
}
function fmtModelSize119(n) {
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}
// ===== fix120: VRM のフォルダ管理（renderer 側の状態と切り替え） =====
// 置き場は userData/models/（main の fix120 節）。メニューの「モデル」
// 一覧の ✓ と「フォルダ外」表示は、ここで持つ「表示中モデルの由来」で
// 付ける。由来は main の保存済み vrmPath から引く（syncModelSource）が、
// 書き換えるのは「切り替えが成功した時」だけ: 失敗した差し替えでは
// fix118 の巻き戻しで前のモデルが表示され続けるため、由来も前のまま
// でなければならない（保存も確定しない。model-commit 参照）。
let curModelName = null;     // 表示中モデルのファイル名（basename）。未読み込みは null
let curModelFolder = null;   // 表示中モデルが models/ 由来ならそのファイル名、それ以外は null
async function syncModelSource() {
  if (!window.api || !api.getVrmSource) return;
  try {
    const s = await api.getVrmSource();
    if (!s) return;
    curModelName = s.name || null;
    curModelFolder = s.folder || null;
    if (s.name) cfg.vrmName = s.name;   // 分類・表示用に手元の控えも揃える（保存時の正本は main 側の再計算）
  } catch { /* 由来が取れなくても表示だけの問題なので無言でよい */ }
}
// フォルダ内モデルのクリック: バイト列を取って setVrm（fix118 の保護
// つき経路）に通し、成功した時だけ由来の更新と保存の確定を行う。
// 表示中のモデルと同じファイルでも、エクスプローラーで中身を差し替え
// た場合に拾えるよう、常に読み込み直す（明示操作なので無駄ではない）。
async function loadFolderModel(name) {
  if (!window.api || !api.getModel) { say('この環境ではモデルを読み込めません'); return; }
  let buf = null;
  try { buf = await api.getModel(name); } catch { buf = null; }
  if (!buf) { say('モデルを読み込めませんでした: ' + name, 6000); return; }
  const ok = await setVrm(buf);
  if (!ok) return;   // 失敗トーストは setVrm 側が出す。由来も保存も前のまま
  curModelName = name; curModelFolder = name; cfg.vrmName = name;
  if (api.commitModel) {
    try {
      const p138 = await api.commitModel(name);
      // fix138: 手元の cfg.vrmPath も確定したパスへ同期する。これを怠ると
      // 後続の save()（cfg 全体の書き戻し）がファイルの vrmPath を旧モデル
      // へ巻き戻し、再起動で一つ前のモデルが呼ばれていた（実機報告
      // 2026-12-09）。main の cfg-set 側でもファイル側の値を勝たせる
      // 保護があるが、手元の写しも正に揃える。
      if (typeof p138 === 'string') cfg.vrmPath = p138;
    }
    catch (e) { plog('fix120 model commit failed: ' + String((e && e.message) || e).slice(0, 120)); }   // 保存に失敗しても表示は切り替わっている（次回起動では前のモデルに戻る）
  }
  plog('fix120 model -> ' + name);
  say('モデル: ' + name);
}
async function setVrm(buf) {
  // fix120: 戻り値は成否（true = 新しいモデルが表示された）。フォルダ
  // モデルの切り替えが「成功した時だけ vrmPath の保存を確定する」判断
  // に使う。従来の呼び出し側（起動時・ダイアログ）は戻り値を無視して
  // も問題ない。
  if (!buf) { say('VRMが未設定です（メニュー→モデル→モデルを追加…）'); return false; }
  showLoading();
  const gate = loadGate;   // fix90: この読み込みのゲートを捕まえておく（後発の読み込みに差し替わっていたら触らない）
  const prev118 = snapshotModelState();   // fix118: 差し替え前の状態を退避（初回は null）
  try {
    await setVrmInner(buf);
    if (loadGate === gate) gate.armed = true;   // fix90: 実測・フレーミング確定。ここから loop がフレームを数え始める
    // fix125: fix119 の診断情報は集計（setVrmInner 内）とログだけが残り、メニュー行への反映は無くなった（表示はモデルメニューのフライアウト側）
    return true;
  }
  catch (err) {
    if (prev118) rollbackModelState(prev118);   // fix118: 失敗したら旧モデルへ巻き戻す
    cancelLoading();
    console.error('setVrm:', err);
    plog('setVrm error: ' + String((err && err.message) || err).slice(0, 200));
    say(prev118 ? 'モデルの読み込みに失敗しました（前のモデルを表示しています）' : 'モデルの読み込みに失敗しました（詳細は pointer.log）', 8000);
    return false;
  }
}
// [fix112] 関節が1つだけのスプリングボーンの補完。
// three-vrm の VRM1.0 読み込みは「関節は次の関節を子にして作る」方式のため、
// joints が1件だけのスプリングには関節が1つも作られず、その髪束は永久に
// 揺れない。他のビューア（UniVRM 系）や three-vrm 自身の VRM0.x 経路では
// 末端・単一の骨にも関節が作られる（子が無ければ仮想テール）ため、同じ
// モデルでも「一部（または大半）の髪束だけ揺れない」症状になる。
// 実測（テストモデル24点）: satomi011 は髪12束中8束、yorai_midori は
// 髪9束中7束が該当し、補完後は他の束と同じ設定で揺れるようになった。
// ここではモデルの定義（設定・コライダーグループ・center）をそのまま使い、
// 不足分の関節だけを読み込み時に作って補う。子は骨の最初の子（無ければ
// null = ライブラリ内蔵の仮想テール）。失敗しても読み込みは止めない。
async function supplementSingleJointSprings(gltf, buf) {
  const mgr = vrm && vrm.springBoneManager;
  if (!mgr || !buf) return 0;
  let json = null;
  try {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    if (u8.length < 20 || u8[0] !== 0x67 || u8[1] !== 0x6C || u8[2] !== 0x54 || u8[3] !== 0x46) return 0;   // 'glTF'
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const jlen = dv.getUint32(12, true);
    json = JSON.parse(new TextDecoder().decode(u8.subarray(20, 20 + jlen)));
  } catch { return 0; }
  const sb = json && json.extensions && json.extensions.VRMC_springBone;
  if (!sb || !Array.isArray(sb.springs)) return 0;   // VRM0.x は対象外（0.x 経路は全骨に関節が作られる）
  const nodeOf = async i => { try { return await gltf.parser.getDependency('node', i); } catch { return null; } };
  const jointByBone = new Map();
  for (const j of mgr.joints) jointByBone.set(j.bone, j);
  // コライダーグループは index 指定だが実体は関節経由でしか辿れない。
  // 複数関節スプリングの先頭関節が持つ配列（定義の index 列と平行）から復元する
  const groupByIndex = new Map();
  for (const sp of sb.springs) {
    const js = sp.joints || [];
    if (js.length < 2) continue;
    const headNode = await nodeOf(js[0].node);
    const head = headNode && jointByBone.get(headNode);
    if (!head || !head.colliderGroups) continue;
    (sp.colliderGroups || []).forEach((gi, k) => { if (!groupByIndex.has(gi) && head.colliderGroups[k]) groupByIndex.set(gi, head.colliderGroups[k]); });
  }
  let added = 0;
  const addedNames = [];
  for (const sp of sb.springs) {
    const js = sp.joints || [];
    if (js.length !== 1) continue;
    const sj = js[0];
    const node = await nodeOf(sj.node);
    if (!node || jointByBone.has(node)) continue;
    const child = node.children && node.children.length ? node.children[0] : null;
    const settings = {
      hitRadius: sj.hitRadius, dragForce: sj.dragForce, gravityPower: sj.gravityPower, stiffness: sj.stiffness,
      gravityDir: Array.isArray(sj.gravityDir) ? new THREE.Vector3().fromArray(sj.gravityDir) : undefined,
    };
    // 復元できなかったグループは付けない（衝突なしで揺れる方が、固まるより正しい）
    const groups = (sp.colliderGroups || []).map(gi => groupByIndex.get(gi)).filter(Boolean);
    const joint = new VRMSpringBoneJoint(node, child, settings, groups);
    if (sp.center != null) { const c = await nodeOf(sp.center); if (c) joint.center = c; }
    mgr.addJoint(joint);
    jointByBone.set(node, joint);
    added++; addedNames.push(node.name);
  }
  if (added) {
    vrm.scene.updateMatrixWorld(true);
    mgr.setInitState();   // ローダ自身が読み込み時に行う初期化と同じ（この時点ではまだ素の姿勢）
    plog('fix112: supplemented ' + added + ' single-joint spring(s): ' + addedNames.join(', '));
  }
  return added;
}
async function setVrmInner(buf) {
  const prevRoot118 = root;   // fix118: 旧モデルの root はここでは破棄しない。末尾の commit で初めて外す（失敗時は setVrm 側の巻き戻しが旧モデルを生かす）
  const loader = new GLTFLoader(); loader.register(p => new VRMLoaderPlugin(p));
  const ab = buf.buffer ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) : buf;
  const gltf = await loader.parseAsync(ab, '');
  vrm = gltf.userData.vrm;
  VRMUtils.rotateVRM0(vrm);
  vrm.scene.traverse(o => { o.frustumCulled = false; });
  try { await supplementSingleJointSprings(gltf, buf); } catch (err) { plog('fix112 supplement error: ' + String((err && err.message) || err).slice(0, 160)); }
  root = new THREE.Group(); root.add(vrm.scene);
  root.rotation.y = THREE.MathUtils.degToRad(peekYawDeg());   // fix137: 初期の覗きヨーも配置側の符号で
  curYaw = root.rotation.y; curHeadYaw = THREE.MathUtils.degToRad(peekHeadYawDeg());
  scene.add(root);

  const n = k => vrm.humanoid.getNormalizedBoneNode(k);
  head = n('head'); spine = n('spine');
  eyeL = n('leftEye'); eyeR = n('rightEye');   // fix59: 目ボーンが無いモデルでは null のまま（視線仕草の目だけ無効）
  // モーション基盤: VRMAポーズをミキサーで再生し、手続きモーション（呼吸・振り向き等）は上に重ねる
  if (mixer) { mixer.stopAllAction(); mixer = null; }
  poseActions = {}; posePools = { peek: [], face: [], full: [] }; currentPose = null; poseFit = {}; baseBox = null; prevPoseName = null; frontPoseIds.clear(); sitPoseIds.clear(); filePoseIds.clear(); poseLabels = {}; restPostureRef = null; poseGroupOf = {}; fitSets137 = { right: null, left: null };   // fix79: 追加ポーズの登録もモデルごとに作り直す。fix80: 表示名と分類用のレスト実測も作り直す。fix116: グループ所属も作り直す。fix137: 両側の実測スナップショットも作り直す
  gesture = null; gestureQueue = [];   // モデルが替わったら旧モデルの骨を指す仕草は捨てる
  windSaved = null;   // fix99: 風仕草で退避した旧モデルのスプリング設定（.dir の読み元）も捨てる。残すと旧モデルの関節へ復元/適用を試み続ける
  gazeState = null; nextGazeAt = t + 5; exprEvent = null; exprSmileVal = 0; exprRelaxedApplied = 0;   // fix65: 視線・表情イベントも作り直す
  smileIntent = 0; relaxedIntent = 0; blinkIntent = 0; exprShares = null; exprSharesVrm = null;   // fix85: 表情の意図値とまぶた実測も作り直す。fix88: 実測オブジェクトを exprShares に改名
  patGateState = { freeze: null, release: null };   // fix75: 撫で中の視線保持の状態も作り直す
  poseLock = false; refreshPoseLockMenu();          // fix75: ポーズ固定はモデルを切り替えたら解除する（新しいモデルの初期ポーズが要るため）
  dozeAfter = null; nodState = null; legOpen = null; nextLegOpenAt = t + 150; sitYawVar = 0; standYawVar = 0; sitPitchVal = 0; rootYVal = 0;   // fix68: 派生・うなずき・脚開き・座り補正の状態も作り直す。fix82: 頭基準配置の現在値も作り直す（末尾で初期ポーズに合わせて即値に寄せる）。fix128: 立ちの向きバリエーションも作り直す
  mixer = new THREE.AnimationMixer(vrm.scene);
  await loadPoses();   // fix63: ポーズはユーザーの VRMA 5点のみ（muscle JSON は廃止）
  if (Object.keys(poseActions).length) {
    playPose(pickInitialPose(), 0);   // fix116: 選択中グループのポーズを初期ポーズにする
    if (currentPose && frontPoseIds.has(currentPose)) {   // fix61→63: 正面前提のポーズは最初から正面（対面の角度）で始める
      curYaw = THREE.MathUtils.degToRad(faceYawDeg());   // fix137: 対面ヨーも配置側の符号で
      curHeadYaw = THREE.MathUtils.degToRad(faceHeadYawDeg());
      root.rotation.y = curYaw;
    }
  } else {   // ポーズが無い場合は従来通り腕を下ろすだけ（体に寄せてAポーズにしない）
    n('leftUpperArm').rotation.z = -1.35;
    n('rightUpperArm').rotation.z = 1.35;
  }
  handMixer = new THREE.AnimationMixer(vrm.scene);
  handActions = {}; currentHand = null;
  await loadHands();
  // 通常フェイスは neutral を参照する（モデルの既定顔に引きずられないよう明示する）
  if (vrm.expressionManager && vrm.expressionManager.getExpression('neutral')) vrm.expressionManager.setValue('neutral', 1);
  vrm.update(0); root.updateMatrixWorld(true);

  // fix131: M の実測は必ずレスト（バインド）姿勢で行う。従来はこの直前に
  // 初期ポーズ（playPose）が始まっており、loadHands の await の間に描画
  // ループが回ると、そのポーズが骨に適用された状態で Box3.setFromObject
  // （スキニング追従の実測）と生ボーン位置を読んでいた。初期ポーズは
  // 抽選で決まるため、座りだけのグループ選択中などに低い座りポーズが
  // 初期ポーズになると、M.top が実寸より大幅に低く（実測で約0.40m）
  // 測られ、その M で組んだフレーミングでは立ちポーズの頭が窓の上端の
  // 外に出て見えなくなった（実機報告 2026-12-09: モデル切替後に頭が
  // 切れる。サイズ変更は同じ M を使うため直らない。再現ハーネスで
  // 頭頂が窓上端の 170px 上に出ることを定量確認）。ここで同期的に
  // レスト姿勢へ戻し、スプリングも初期状態へ戻してから、スキニング
  // バウンディングボックスを強制再計算して実測する（measurePoseFit が
  // ポーズごとに明示適用して測るのと同じ「定義された状態で測る」作法。
  // ポーズの無いモデルの腕下げ（上の else 節）は従来どおり維持する
  // ため、リセットはポーズが読み込めた場合に限る。初期ポーズの
  // アクション自体は止めない: 実測は同期的でループは割り込まず、
  // 直後の measurePoseFit と playPose が従来どおり引き継ぐ）。
  if (Object.keys(poseActions).length && vrm.humanoid.resetNormalizedPose) {
    vrm.humanoid.resetNormalizedPose();
    vrm.humanoid.update();
    root.updateMatrixWorld(true);
    try { if (vrm.springBoneManager && vrm.springBoneManager.setInitState) vrm.springBoneManager.setInitState(); } catch { /* スプリングの初期化は補助。失敗しても実測は続ける */ }
    root.updateMatrixWorld(true);
    vrm.scene.traverse(o => { if (o.isSkinnedMesh) { if (o.skeleton) o.skeleton.update(); o.computeBoundingBox(); } });
  }

  // モデル寸法は実測する: 頭ボーン位置からの推定だと髪・髪飾りの分だけ頭頂が切れるため、
  // バウンディングボックスの実寸をフレーミングの基準にする
  const p = k => vrm.humanoid.getRawBoneNode(k).getWorldPosition(new THREE.Vector3());
  const box = new THREE.Box3().setFromObject(vrm.scene);
  M = { top: box.max.y, bottom: box.min.y, hy: p('head').y, hipY: p('hips').y, hipsX: p('hips').x, w: box.max.x - box.min.x, cx: (box.max.x + box.min.x) / 2 };
  K = (M.hy - M.hipY) / 0.55;   // 標準的な体型(胴0.55m)に対するこのモデルの大きさ
  isTallModel = (M.top - M.bottom) >= 1.58;
  measurePoseFit();
  if (Object.keys(poseActions).length) playPose(pickInitialPose(), 0);   // fix116: 選択中グループのポーズを初期ポーズにする
  applyFraming();
  // fix116: 選択中グループが「座りだけのグループ」＋全身なら、座りへ
  // 寄せる（ensureGroupSit）。旧来（fix64/65）の「高身長×全身なら自動で
  // 座り/交互選択」と fix82〜115 の「座りカテゴリ選択時」は、フォルダ名
  // から姿勢が分からなくなったため、実測分類ベースの条件に置き換えた。
  if (groupSitActive() && !ensureGroupSit(0.6)) playPose(pickPoseSmart('full'), 0.6);
  rootYVal = poseRootYOffset(currentPose);   // fix82: 読み込み直後に頭位置が滑って見えないよう、配置オフセットは初期ポーズの値へ即寄せる
  if ((cfg.framing || CFG.framing) === 'full') applyWinH(poseWinH(currentPose));   // fix82（項目2b）: 窓高さも初期ポーズの目標へ即寄せる（読み込み直後に下端が滑って見えないように）
  // fix64: 切り分け用に、実測全高・高身長判定・表示範囲・各プールの中身を1行で残す
  // fix80: ポーズ名は内部 ID でなく表示名（「姿勢：スタイル」）で残す
  const lbls = a => a.map(x => poseLabel(x)).join(',');
  plog('model info: height=' + (M.top - M.bottom).toFixed(2) + ' tall=' + isTallModel + ' framing=' + (cfg.framing || CFG.framing) +
    ' pools peek=[' + lbls(posePools.peek) + '] face=[' + lbls(posePools.face) + '] full=[' + lbls(posePools.full) + ']' +
    ' sits=[' + lbls([...sitPoseIds]) + '] current=' + (currentPose ? poseLabel(currentPose) : '-'));
  // fix87: 帯域実測の要約と実効倍率をログに残す。読み込み時点で実効倍率が
  // クランプされる場合はトーストでも知らせる（横クランプ・高さクランプ共通）。
  const effScale87 = effectiveDollScale(cfg.framing || CFG.framing);
  plog('model fit87: effScale=' + effScale87.toFixed(3) + ' band=' + (bandFit
    ? 'face[' + bandFit.face.base.xmin.toFixed(3) + '..' + bandFit.face.base.xmax.toFixed(3) + ' dx' + bandFit.face.dxMin.toFixed(3) + '/' + bandFit.face.dxMax.toFixed(3) + '] upper[' + bandFit.upper.base.xmin.toFixed(3) + '..' + bandFit.upper.base.xmax.toFixed(3) + ' dx' + bandFit.upper.dxMin.toFixed(3) + '/' + bandFit.upper.dxMax.toFixed(3) + ']'
    : 'none'));
  if (effScale87 < dollScaleSetting() * modelScaleSetting() - 0.001) say('画面に収まるよう ' + effScale87.toFixed(2) + ' で表示中', 4000);
  // fix119: 診断情報を集計する（commit と同じ時点＝表示が確定したモデル
  // について。関節数は fix112 の補完後の実数）。集計の失敗で読み込み自体
  // を止めないよう、失敗時は情報を更新しない。
  try {
    modelInfo119 = collectModelInfo119(buf, gltf, vrm);
    plog('fix119 model info: size=' + modelInfo119.size + ' meshes=' + modelInfo119.meshes + ' materials=' + modelInfo119.materials +
      ' textures=' + modelInfo119.textures + ' texMax=' + modelInfo119.texW + 'x' + modelInfo119.texH + ' joints=' + modelInfo119.joints);
  } catch (e) { plog('fix119 model info error: ' + String((e && e.message) || e).slice(0, 120)); }
  // fix118: commit — 実測・フレーミングまで全て正常に終わったここで初めて
  // 旧モデルをシーンから外して破棄する。ここより前で失敗した場合は旧
  // モデルがシーンに残ったままなので、巻き戻しでそのまま表示を続けられる。
  if (prevRoot118 && prevRoot118 !== root) { scene.remove(prevRoot118); VRMUtils.deepDispose(prevRoot118); }
}

// ポーズごとの寸法を、読み込み時に一回だけ・描画なしの数学で実測する。
// 実行中には二度と測らない（フェード進行や遷移状態に依存させないのが要点）。
// ユーザーが後から入れたポーズも、読み込み時に同じ手順で測るので自動で追従する。
function skinnedBox() {
  const min = new THREE.Vector3(1e9, 1e9, 1e9), max = new THREE.Vector3(-1e9, -1e9, -1e9);
  vrm.scene.traverse(o => { if (o.isSkinnedMesh) { if (o.skeleton) o.skeleton.update(); o.computeBoundingBox(); const b = o.boundingBox.clone().applyMatrix4(o.matrixWorld); min.min(b.min); max.max(b.max); } });
  return { top: max.y, bottom: min.y, w: max.x - min.x, cx: (max.x + min.x) / 2 };
}
// fix46: 計測の取りこぼしを3点潰した。
// (1) VRMAは正規化ボーンに書かれ、生ボーンへは humanoid.update() で初めて伝播する。fix45はこれを
//     呼ばなかったため全ポーズが「ポーズ未適用の姿勢」で測られ、poseFit が全ポーズ同一値になっていた
//     （空中判定が立たず腰下げゼロ＝足先が浮く、幅は素の姿勢＝指先が見切れる、の直接原因）。
// (2) skeleton.update() は通常レンダラが描画時にしか呼ばない。計測直前に明示して骨行列を最新化する。
// (3) ヨーは実行時に実際に使う範囲（peek -38° / face -8° / 正面 0°）で測って union を取る。
//     奥行き方向の張り出しはヨーで横幅へ投影されるため、正面だけの計測では実行時に幅が足りない。
//     fix128: 立ちポーズは角度版（-23°）も実行時に使うため、そのヨーも実測に含める（yawsFor）。
// fix87: 帯域（ワールド Y が yMin 以上）のスキニング済み頂点だけの横範囲を測る。
// skinnedBox と同じ作法（getVertexPosition = スキニング後の頂点 → matrixWorld）。
// prof は「頭頂 profTop からの深さ」のバケット別 xmin（左側の判定用）。
// 深さ < (j+1)*STEP の xmin は呼び出し側で prefix-min を取って使う。
// fix137: バケット別 xmax（profMax）も同時に取る（左配置では動画側の
// 判定が +x 側になるため）。xmin 側の計測・値は従来と一切変えていない。
function skinnedBandBox(yMin, profTop) {
  let xmin = 1e9, xmax = -1e9;
  const prof = new Array(BAND_PROF_N).fill(1e9);
  const profMax = new Array(BAND_PROF_N).fill(-1e9);
  const v = new THREE.Vector3();
  vrm.scene.traverse(o => {
    if (!o.isSkinnedMesh) return;
    if (o.skeleton) o.skeleton.update();
    const pos = o.geometry.getAttribute('position');
    for (let i = 0; i < pos.count; i++) {
      o.getVertexPosition(i, v); v.applyMatrix4(o.matrixWorld);
      if (v.y < yMin) continue;
      if (v.x < xmin) xmin = v.x;
      if (v.x > xmax) xmax = v.x;
      const d = profTop - v.y;
      if (d < BAND_PROF_STEP * BAND_PROF_N) { const bi = d <= 0 ? 0 : Math.floor(d / BAND_PROF_STEP); if (v.x < prof[bi]) prof[bi] = v.x; if (v.x > profMax[bi]) profMax[bi] = v.x; }
    }
  });
  if (xmin > xmax) return null;
  return { xmin, xmax, prof: prof.map(x => x === 1e9 ? null : x), profMax: profMax.map(x => x === -1e9 ? null : x) };
}
// fix137: 実測は左右両側ぶんを取る。実行時のヨーは配置側で符号が反転
// するため（sideSign）、片側の実測をもう片側へ使い回すと非対称ポーズで
// 帯域・union が実行時の姿勢と食い違う。measurePoseFitForSign(sign) が
// 従来の measurePoseFit 本体（ヨーだけ sign 倍）で、結果は fitSets137 に
// 側ごとのスナップショットとして保持し、現在の配置側のものを
// activateFits137() が poseFit / baseBox / fullUnionFit / bandFit へ
// 載せる。消費側は従来どおりこの4変数だけを見ればよい。
// sign = +1 が右配置（従来の計測と完全に同一のヨー・同一の結果）。
let fitSets137 = { right: null, left: null };
function snapshotFits137() {
  return JSON.parse(JSON.stringify({ poseFit, baseBox, fullUnionFit, bandFit }));
}
function activateFits137() {
  const s = fitSets137[dollSide()];
  if (!s) return;
  poseFit = s.poseFit; baseBox = s.baseBox; fullUnionFit = s.fullUnionFit; bandFit = s.bandFit;
}
function measurePoseFit() {
  fitSets137 = { right: null, left: null };
  measurePoseFitForSign(1);
  fitSets137.right = snapshotFits137();
  measurePoseFitForSign(-1);
  fitSets137.left = snapshotFits137();
  activateFits137();
}
function measurePoseFitForSign(sign) {
  poseFit = {}; baseBox = null; fullUnionFit = null; bandFit = null;
  if (!mixer || !vrm) return;
  const savedYaw = root.rotation.y;
  const yaws = [CFG.peekYawDeg * sign, CFG.faceYawDeg * sign, 0].map(d => THREE.MathUtils.degToRad(d));
  // fix128: 立ちポーズは実行時に角度版（faceYawDeg + STANDVIEW_CFG.yawDeg = -23°）も
  // 取る。実測の外で回すと帯域から外れて消える事故（fix122 の類）が起きるため、
  // 立ちポーズの実測ヨーにはこの角度を必ず含める（座りは従来どおり変更しない）。
  // fix137: 角度版も含め、ヨーはすべて sign 倍（左配置では実行時ヨーが反転するため）。
  const standVarYaw = THREE.MathUtils.degToRad((CFG.faceYawDeg + STANDVIEW_CFG.yawDeg) * sign);
  const yawsFor = f => sitPoseIds.has(f) ? yaws : [...yaws, standVarYaw];
  const files = Object.keys(poseActions), raw = {};
  for (const f of files) {
    for (const a of Object.values(poseActions)) a.stop();
    if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
    const act = poseActions[f];
    act.reset(); act.setEffectiveWeight(1); act.play();
    mixer.update(3);
    vrm.humanoid.update();   // 正規化→生ボーンへ伝播（これが無いと上のポーズはメッシュに届かない）
    let u = null, headY = null;
    for (const yaw of yawsFor(f)) {
      root.rotation.y = yaw; root.updateMatrixWorld(true);
      // fix82: 頭ボーンのワールド Y も測る（頭基準配置用）。頭の高さはヨー
      // （縦軸回転）では変わらないので、最初のヨーで1回だけ読めばよい。
      if (headY === null) { const hn = vrm.humanoid.getRawBoneNode('head'); if (hn) headY = hn.getWorldPosition(new THREE.Vector3()).y; }
      const b = skinnedBox();
      const xmin = b.cx - b.w / 2, xmax = b.cx + b.w / 2;
      if (!u) u = { top: b.top, bottom: b.bottom, xmin, xmax };
      else { u.top = Math.max(u.top, b.top); u.bottom = Math.min(u.bottom, b.bottom); u.xmin = Math.min(u.xmin, xmin); u.xmax = Math.max(u.xmax, xmax); }
    }
    raw[f] = { top: u.top, bottom: u.bottom, w: u.xmax - u.xmin, cx: (u.xmax + u.xmin) / 2, xmin: u.xmin, xmax: u.xmax, headY };
  }
  // fix104: 基準ポーズは「最初に登録された立ちポーズ」。フォルダ方式では
  // 登録順が種の並び（壁を背に寄り掛かる→…）になるよう揃えてあるため、
  // 旧同梱セットの基準（normal1.vrma = 壁を背に寄り掛かる）と一致する。
  // マニフェスト経由（フォルダ方式が使えない環境）では従来どおり normal1。
  const baseId = raw['normal1.vrma'] ? 'normal1.vrma' : (files.find(f => !sitPoseIds.has(f)) || files[0]);
  const base = raw[baseId];   // fix63: 基準ポーズは通常1（立位・接地）
  if (base) {
    baseBox = { xmin: base.xmin, xmax: base.xmax, top: base.top, bottom: base.bottom };
    for (const f of files) {
      const b = raw[f], dyBot = b.bottom - base.bottom, air = dyBot > 0.08;
      // 空中ポーズの腰下げは実測 dyBot ちょうどにする: 描画 bottom = 基準 bottom + dyBot - drop が
      // 立ち姿勢の接地ラインと一致する。骨格推定（腰−脛）は実測と大きくズレるため廃止した。
      poseFit[f] = { dyTop: b.top - base.top, dyBot, w: b.w, dcx: b.cx - base.cx, dxMin: b.xmin - base.xmin, dxMax: b.xmax - base.xmax, air, drop: air ? dyBot : 0,
        // fix82: 頭ボーンの高さの基準ポーズ比。頭が取れないモデルでは bbox の頭頂差で代用する
        headDy: (b.headY != null && base.headY != null) ? b.headY - base.headY : (b.top - base.top) };
    }
    // fix66: 全身フレーミング用の union（全ポーズ通算）を、読み込み時に1回だけここで確定させる。
    // top は最も高いポーズ、bottom は「描画時の足元（dyBot - drop）」が最も低いポーズ、
    // 右端は最も張り出すポーズに合わせる。applyFraming の全身分岐はこの union だけを使うので、
    // ポーズが変わっても S（px/m）と窓サイズが変わらなくなる（詳細は applyFraming 側のコメント）。
    // fix82: top は頭基準配置（loop の poseRootYOffset）で持ち上げ/下げした後の
    // 頭頂 = dyTop - headDy の最大値にする（配置後に頭頂が枠からはみ出さないため）。
    const fits = Object.values(poseFit);
    if (fits.length) fullUnionFit = {
      dyTop: Math.max(...fits.map(f => f.dyTop - (f.headDy || 0))),
      botRel: Math.min(...fits.map(f => f.dyBot - f.drop)),
      dxMax: Math.max(...fits.map(f => f.dxMax)),
      dxMin: Math.min(...fits.map(f => f.dxMin)),   // fix137: 左配置の全身ステージ拡張用に追加（右配置の経路は読まない）
    };
  }
  // fix87: 顔アップ/上半身の帯域実測（横はみ出し対策）。ポーズをもう一度適用し、
  // 帯域（cut + drop より上。drop は実行時の root 下げぶん）だけの横範囲と、
  // 頭頂からの深さ別の xmin プロファイルを取る。union は全身でしか使わない
  // 座りポーズを除く全ポーズ（＝顔アップ/上半身で実際に使われる立ちポーズ群）。
  // M が無い（通常あり得ない）場合は帯域なしのまま従来動作にフォールバックする。
  if (M && files.length) {
    const baseFile = baseId;   // fix104: 帯域の基準も measurePoseFit 本体と同じポーズに揃える
    const profTop0 = M.top + (0.05 + CFG.headroom) * K;   // フレーミングの頭頂（applyFraming の top と同じ値）
    const bandRaw = {};
    for (const f of files) {
      for (const a of Object.values(poseActions)) a.stop();
      if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
      const act = poseActions[f];
      act.reset(); act.setEffectiveWeight(1); act.play();
      mixer.update(3);
      vrm.humanoid.update();
      const drop = (poseFit[f] && poseFit[f].drop) || 0;
      const acc = { face: null, upper: null };
      for (const yaw of yawsFor(f)) {   // fix128: 帯域実測も立ちは角度版のヨーを含める（union 側と同じ yawsFor）
        root.rotation.y = yaw; root.updateMatrixWorld(true);
        for (const mode of ['face', 'upper']) {
          const bb = skinnedBandBox((mode === 'face' ? faceCutY() : upperCutY()) + drop, profTop0 + drop);
          if (!bb) continue;
          if (!acc[mode]) acc[mode] = bb;
          else {
            acc[mode].xmin = Math.min(acc[mode].xmin, bb.xmin);
            acc[mode].xmax = Math.max(acc[mode].xmax, bb.xmax);
            acc[mode].prof = acc[mode].prof.map((x, j) => (x === null ? bb.prof[j] : (bb.prof[j] === null ? x : Math.min(x, bb.prof[j]))));
            acc[mode].profMax = acc[mode].profMax.map((x, j) => (x === null ? bb.profMax[j] : (bb.profMax[j] === null ? x : Math.max(x, bb.profMax[j]))));   // fix137: xmax プロファイルも同じ作法で union する
          }
        }
      }
      bandRaw[f] = acc;
    }
    const bb0 = bandRaw[baseFile];
    if (bb0 && bb0.face && bb0.upper) {
      // バケット別 xmin → 「深さ < (j+1)*STEP の頂点だけの xmin」へ prefix-min で変換する
      const prefixMin = arr => { const out = []; let m = Infinity; for (const x of arr) { if (x !== null && x < m) m = x; out.push(m === Infinity ? null : m); } return out; };
      // fix137: xmax 側も対称に prefix-max で変換する（左配置の動画側判定用）
      const prefixMax = arr => { const out = []; let m = -Infinity; for (const x of arr) { if (x !== null && x > m) m = x; out.push(m === -Infinity ? null : m); } return out; };
      bandFit = {};
      for (const mode of ['face', 'upper']) {
        const stands = files.filter(f => !sitPoseIds.has(f) && bandRaw[f][mode]);
        const profPre = f => prefixMin(bandRaw[f][mode].prof);
        const basePre = profPre(baseFile);
        const profVal = (f, j) => { const pv = profPre(f)[j]; return pv === null ? bandRaw[f][mode].xmin : pv; };
        const profBaseVal = j => { const bv = basePre[j]; return bv === null ? bb0[mode].xmin : bv; };
        const profPreMax = f => prefixMax(bandRaw[f][mode].profMax);
        const basePreMax = profPreMax(baseFile);
        const profMaxVal = (f, j) => { const pv = profPreMax(f)[j]; return pv === null ? bandRaw[f][mode].xmax : pv; };
        const profBaseMaxVal = j => { const bv = basePreMax[j]; return bv === null ? bb0[mode].xmax : bv; };
        bandFit[mode] = {
          base: { xmin: bb0[mode].xmin, xmax: bb0[mode].xmax },
          dxMin: Math.min(...stands.map(f => bandRaw[f][mode].xmin - bb0[mode].xmin)),
          dxMax: Math.max(...stands.map(f => bandRaw[f][mode].xmax - bb0[mode].xmax)),
          profBase: Array.from({ length: BAND_PROF_N }, (_, j) => profBaseVal(j)),
          profDxMin: Array.from({ length: BAND_PROF_N }, (_, j) => Math.min(...stands.map(f => profVal(f, j) - profBaseVal(j)))),
          profBaseMax: Array.from({ length: BAND_PROF_N }, (_, j) => profBaseMaxVal(j)),
          profDxMax: Array.from({ length: BAND_PROF_N }, (_, j) => Math.max(...stands.map(f => profMaxVal(f, j) - profBaseMaxVal(j)))),
        };
      }
    }
  }
  for (const a of Object.values(poseActions)) a.stop();
  if (vrm.humanoid.resetNormalizedPose) vrm.humanoid.resetNormalizedPose();
  vrm.humanoid.update();
  currentPose = null;
  root.rotation.y = savedYaw; root.updateMatrixWorld(true);
}

// 表示範囲（顔/上半身/全身）に応じてカメラと窓寸法を組み直す
// fix47: 錨固定の非対称フレーミング。従来（fix46 まで）は全身でカメラ中心をポーズの union 中心に
// 合わせていたため、見切れを直すたびにドール自体が左右へずれていた。本修正では写像そのものを固定する:
//   ・錨: 基準姿勢の腰（M.hipsX）が、窓内 AX px（従来キャンバス左端 CL + 従来ステージ幅の半分）に常時一致
//   ・接地ライン: cut が窓下端に写る（従来キャンバスも bottom:0 で同じ写像だった）
//   ・スケール S = dollH / vh も従来どおり
// そのうえで frustum を窓全体に取り、ポーズの union が錨の右へはみ出す分だけ窓を右へ広げる。
// 左方向の張り出しは窓左端までの frustum（錨が窓の右寄りなので数 m 分ある）で吸収し、
// 動画矩形の上だけは clip-path の L 字が描画を止める（fix46 までキャンバス左端が担っていた役割）。
let M = null;
function applyFraming(fromPoseSwitch = false) {
  if (!M) return;
  const mode = cfg.framing || CFG.framing;
  const fit = mode === 'full' ? poseFit[currentPose] : null;
  // fix66: 全身モードのフレーミングは「現在のポーズの実測」ではなく、全ポーズの union
  // （fullUnionFit、読み込み時に measurePoseFit が確定）で組む。従来はポーズごとに
  // vh と S を組み直していたため、コンパクトなポーズ（男性座り＝低く座る）ほど大きく
  // 映り、足が垂れるポーズ（男性座り2＝空中座り）ほど小さく映って、ポーズが変わる
  // たびにドールの大きさが変わっていた（ユーザー実機報告「男性座りのほうが大きすぎる」）。
  // union なら S・窓サイズはポーズによらず一定で、コンパクトなポーズでは上下に余白が
  // 出るだけになる（ドールの大きさが一定であることが正）。全身以外は従来どおり
  // ポーズ非依存なので変えない。ポーズが無い場合は従来の式にフォールバックする。
  // fix82: 全身でのポーズごとの縦位置は、フレーミングではなく loop 側の頭基準
  // 配置（poseRootYOffset）が担う（頭のスクリーン位置を全ポーズで揃える）。
  // ここの union の dyTop は配置後の頭頂で取ってある（measurePoseFit 側）。
  const uFit = mode === 'full' ? fullUnionFit : null;
  let cut;
  if (mode === 'full') cut = M.bottom + (uFit ? uFit.botRel : (fit ? fit.dyBot - fit.drop : 0)) - 0.03 * K;   // 全身: union の足元まで全部見せる（爪先ぶんの余白を少し増やした）
  else if (mode === 'face') cut = faceCutY();   // 胸上〜顔アップ（fix87: 帯域実測と定義を共有するため faceCutY() に一本化）
  else cut = upperCutY();                        // 上半身（太もも切り）（同上）
  const top = M.top + (uFit ? uFit.dyTop : (fit ? fit.dyTop : 0)) + (0.05 + CFG.headroom) * K;   // 頭頂の実測値+余白 → 頭は切れない
  dollH = dollHFor(mode);
  const vh = top - cut;
  // fix48: 倍率はスケール S にだけ掛ける。カメラ写像の錨（腰→AX px）と接地ライン（cut→窓下端）は
  // 倍率に依らず同じ式で組み直すので、ドールは足元を基点に大きさだけが変わり、座位は動かない。
  const scaleF = effectiveDollScale(mode);
  const S = dollH / vh * scaleF;                                     // px/m（fix47 の S × 実効倍率）
  const CL = FX + skinML + FW - FB;                                  // 従来キャンバス左端（＝動画の右端）。fix54: FB 化でシンプルモードでも CL=動画右端・AX=CL+dollW/2 がそのまま保たれる
  const AX = CL + CFG.dollW / 2;                                     // 錨の窓内 x: 腰が常時ここに来る
  let stageW = CFG.dollW;                                            // 従来ステージ幅が下限
  if (baseBox && (uFit || fit)) {                                    // ポーズ union の自由側端が錨からはみ出す分だけ窓を広げる（fix66: 全身は union の dxMax を使うので窓幅もポーズ不変になる）
    // fix137: 自由側は右配置では +x（dxMax）、左配置では -x（dxMin）。
    // 左配置の実測は左の符号で測ったスナップショットが入っている。
    if (dollSide() === 'left') {
      const poseXmin = baseBox.xmin + (uFit ? uFit.dxMin : fit.dxMin);
      stageW = Math.max(stageW, CFG.dollW / 2 + (M.hipsX - poseXmin) * 1.10 * S);
    } else {
      const poseXmax = baseBox.xmax + (uFit ? uFit.dxMax : fit.dxMax);
      stageW = Math.max(stageW, CFG.dollW / 2 + (poseXmax - M.hipsX) * 1.10 * S);   // 1.10 は手ポーズで指先が伸びるぶん（従来踏襲）。S に倍率が入るので横も連動して広がる
    }
  }
  else if (bandFit && (mode === 'face' || mode === 'upper')) {
    // fix87: 顔アップ/上半身も、全身と同じ流儀で「帯域（cut より上）の実測右端が
    // 収まるまで」ステージを広げる。倍率は指定どおり（落とさない）。広げるのは
    // 右方向だけ（錨 AX と動画の位置は不変）で、上限は dollW の2倍と作業領域幅。
    // 上限でも収まらない場合は bandScaleCap（effectiveDollScale 側）が倍率を
    // 抑えているので、ここで上限に張り付いても幾何は一致する。
    // fix137: 左配置では広げる対象が帯域の実測左端（dxMin 側）に替わる。
    // 錨と動画の位置関係はブロック配置側が担い、ステージ幅の意味は同じ。
    const bf = bandFit[mode];
    if (dollSide() === 'left') {
      const poseBandXmin = bf.base.xmin + bf.dxMin;
      stageW = Math.max(stageW, CFG.dollW / 2 + (M.hipsX - poseBandXmin) * 1.10 * S);
    } else {
      const poseBandXmax = bf.base.xmax + bf.dxMax;
      stageW = Math.max(stageW, CFG.dollW / 2 + (poseBandXmax - M.hipsX) * 1.10 * S);
    }
    stageW = Math.min(stageW, CFG.dollW * 2, workW > 0 ? Math.max(CFG.dollW, workW - CL) : Infinity);
  }
  stageW = Math.min(stageW, Math.round(dollH * scaleF * 2.6));       // 異常値の暴走止め（vw(m) <= vh*2.6 の関係を倍率込みで維持）
  dollWCur = Math.round(stageW);                                     // dollWCur は「ステージ幅 px」として layout() と共用
  WIN_W = CL + dollWCur;
  // fix82（項目2b）: 全身表示の窓高さは「union 高さ」が基本だが、座りポーズ
  // の再生中だけ窓の下端を持ち上げる（poseWinH）。ここでは構造変更（表示
  // 範囲・倍率・スキン・モデル読込）のたびに現在ポーズの目標高さへ即寄せし、
  // ポーズ切替経由（fromPoseSwitch）の時だけ現在の eased 値を維持して
  // loop 側の ease に任せる。全身以外は従来どおり dollH 基準。
  framingS = S; unionWinH = Math.max(Math.round(dollH * scaleF), frameMinH());   // fix48: 窓はステージ高さ（倍率適用後）ぶん下へ伸びる。左上基点・枠の位置は不変。fix54: 左カラムの最低高は frameMinH()
  framingTopW = cut + unionWinH / S;   // union 高さの時の frustum 上端のワールド Y（従来の camY = cut + WIN_H/(2S) と一致する値）。項目2b の高さ変更はこの上端を固定して行う
  if (mode === 'full') {
    if (!fromPoseSwitch) { WIN_H = poseWinH(currentPose); winHVal = WIN_H; }
    // fromPoseSwitch の時は WIN_H / winHVal を触らない（loop が ease で追随する）
  } else {
    WIN_H = unionWinH; winHVal = WIN_H;
  }
  // frustum は窓全体。カメラ中心は frustum 上端（framingTopW）を固定して逆算する
  // （fix82: 下端だけが動く窓高さ変更でも、頭のスクリーン位置が動かないため。
  // union 高さの時は従来の「cut→窓下端」の写像と一致する）
  // fix137: カメラは常時通常の frustum（left < right、鏡像なし）。
  // 左右の違いは「錨が写る窓内 x（AXs）」だけ: 右配置は従来の AX、
  // 左配置は anchorXFor137（= dollWCur - dollW/2）。カメラの x を
  // 平行移動して腰を錨へ合わせるため、面の向き（カリング）は両側で
  // 一致する。applyWinHSize は top/bottom しか触らないため、この
  // 写像は高さ変更後も updateProjectionMatrix で保たれる。
  const camHalfW = WIN_W / (2 * S);
  cam = new THREE.OrthographicCamera(-camHalfW, camHalfW, WIN_H / (2 * S), -WIN_H / (2 * S), 0.1, 10);
  const AXs = anchorXFor137(dollSide(), { fx: FX, skinML, fw: FW, fb: FB, dollW: CFG.dollW, dollWCur });
  cam.position.set(M.hipsX + (WIN_W / 2 - AXs) / S, framingTopW - WIN_H / (2 * S), 3);
  camBasePos = { x: cam.position.x, y: cam.position.y };   // fix68: 座り用カメラピッチ（animate が注視点として使う）の基準位置
  applyCanvas(true);
}

// ===== 仕草（ポーズとは別の層。時々だけ、小さく） =====
// 体のポーズはそのままに、腕や頭や足先だけを一時的に動かす。ミキサーの後に重ねるのでポーズと喧嘩しない
// fix69: 腕を動かす仕草は armswing（腕ぶらぶら）だけに絞った（ユーザー決定
// 2026-12-08）。wave（手を振る）/ behind（後ろ手）/ clasp（腕組み）は定義・
// 抽選・メニューの全経路から削除し、fix68 の到達率スケール（ARM_SHRINK）も
// 対象を失ったため撤去した。armswing 自体は一切変更していない。
const GESTURES = {
  tilt: { dur: 4.5, inS: 1.0, outS: 1.3 },                                        // 首を傾げる（頭は animate 側で処理）
  look: { dur: 3.8, inS: 0.7, outS: 0.9 },                                        // こちら（ユーザー側）に顔を向ける（animate側で処理）
  wind: { dur: 5.5, inS: 1.2, outS: 1.6 },                                        // 窓から風が吹き込んで髪が揺れる（applyGesture側で処理）
  tap: { dur: 4.0, inS: 0.5, outS: 0.8 },                                         // 片足トントン（再生中・全身表示のみ・足先は applyGesture で処理）
  tap_back: { dur: 4.2, inS: 0.6, outS: 0.9, bones: {                             // 片足を後ろに引いて爪先でトントン（fix65: 引きはポーズからの相対回転で最大でも約9°。数値は startGesture で相対変換される）
    rightUpperLeg: [0.15, 0, 0], rightLowerLeg: [0.09, 0, 0], rightFoot: [0.15, 0, 0] } },
  // ===== fix59: 仕草の追加（「生きている感じ」はここで作る。微動作は廃止した） =====
  gaze: { dur: 4.2, inS: 0.8, outS: 1.0 },                                        // 動画への視線・顔向け: 正面のまま顔と目だけを窓（動画）側へ数秒向ける。頭と目は animate 側で処理
  armswing: { dur: 5.0, inS: 0.9, outS: 1.1 },                                    // 腕をぶらぶら: 肩を支点に力の抜けた小さな揺れ。applyGesture 側で処理
  legswing: { dur: 5.0, inS: 0.9, outS: 1.1 },                                    // 片足をぶらぶら: 足が宙にあるポーズ（座り）の時だけ、下腿が小さく揺れる。applyGesture 側で処理
  doze: { dur: 7.5, inS: 1.2, outS: 1.0 },                                        // 舟をこぐ: まぶたが閉じ、頭がだんだん深く頷き、最後にハッと戻る。まぶたと頭は animate 側で処理
  lean: { dur: 4.6, inS: 1.0, outS: 1.2, bones: {                                 // 窓を覗く前のめり: 背骨と胸が窓方向へ少しだけ傾く（fix65: ポーズからの相対回転で実効 3.6°/4.1°。数値は startGesture で相対変換される）
    spine: [0.055, -0.03, 0], chest: [0.045, -0.055, 0] } },
};
let gesture = null, nextGestureAt = 20, lastGestureName = null, gestureQueue = [];
// fix75: 仕草 ON/OFF（メニューの「仕草: ON／OFF」、cfg.gestureEnabled に保存）。
// OFF の間は自動の仕草系（ランダム仕草・視線スケジューラ・うなずき・脚の開き・
// ランダム表情・舟をこぐ）を全て「始めない」。頭撫でやホバーへの反応は
// ユーザー操作への応答なので仕草には含めず、従来どおり効かせる。
// 実行中の仕草・視線は終わりまで続ける（途中で打ち切ると頭の角度などが
// 跳ねるため。doze の派生だけは setGestureEnabled 側で打ち消す）。
function gesturesEnabled() { return cfg.gestureEnabled !== false; }
// fix121: 仕草の頻度（手足／頭）。cfg.limbFreq / cfg.headFreq に
// 'often' | 'normal' | 'rare' | 'off' で保存し、未設定・不正値は
// 'normal'（＝現行と等価）。倍率やカテゴリ分けは [fix121-freq] 側。
// マスター ON/OFF（gesturesEnabled）が最上位で、頻度はその下に効く。
function limbFreq() { return freqLevelFor(cfg.limbFreq); }
function headFreq() { return freqLevelFor(cfg.headFreq); }
// fix121（追加）: ポーズの変わる頻度。cfg.poseFreq に同じ4段階で保存。
// 対象は自動の定期切替（240秒）だけで、手動の切替には影響しない。
function poseFreq() { return freqLevelFor(cfg.poseFreq); }
// fix66: armswing 等のために、開始時点のポーズ値（対象ボーンの quaternion）を
// スナップショットする。applyGesture は毎フレーム「この値 × 小さな回転」で
// 書き直すため、実効振幅が公称値どおりになり、フレーム間の積分も起きない。
// ポーズが切り替わったら applyGesture 側で取り直す（basePose で検出する）。
// fix67: tap / tap_back（足・爪先の揺れ）と legswing（下腿・足）も同じ方式に
// 統一した。対象ボーンは仕草ごとにここで決める（tap 系は常に右足。tap_back の
// 「引き」は従来どおり絶対目標の slerp が担い、スナップショットは揺れ専用）。
function makeGestureBase(name, side) {
  const base = {};
  const bones = (name === 'tap' || name === 'tap_back') ? ['rightFoot', 'rightToes']
    : name === 'legswing' ? [side + 'LowerLeg', side + 'Foot']
    : (side === 'both' ? ['left', 'right'] : [side]).flatMap(sd => [sd + 'UpperArm', sd + 'LowerArm']);   // 残るのは armswing 用
  for (const b of bones) { const nd = vrm.humanoid.getNormalizedBoneNode(b); if (nd) base[b] = { node: nd, q: nd.quaternion.clone() }; }
  return { base, basePose: currentPose };
}
function startGesture(forcedName = null) {
  let name = forcedName;
  if (!name) {
    const playing = player && player.getPlayerState && player.getPlayerState() === 1;
    const full = (cfg.framing || CFG.framing) === 'full';
    const sitting = !!(poseFit[currentPose] && poseFit[currentPose].air);   // fix59: 足が宙にあるポーズ（座り）かどうか
    let names = Object.keys(GESTURES).filter(n =>
      n !== 'gaze'   // fix65: 動画への視線は専用スケジューラ（GAZE_CFG）が担うので、仕草の抽選からは外す（定義と強制プレビューは残す）
      && (!n.startsWith('tap') || (playing && full)) && n !== lastGestureName
      && (n !== 'legswing' || sitting));        // fix59: 片足ぶらぶらは足が自由な時だけ
    if (!names.length) {
      names = ['tilt'];
    }
    // fix121: 頻度（手足／頭）を重みにした抽選。両方「普通」なら従来の
    // 一様抽選と等価。「なし」のカテゴリは選ばれない。全候補の重みが
    // 0 の時（フォールバックの tilt だけが残り頭が「なし」の場合など）
    // は何も始めず、次の抽選を先送りする。
    name = pickGestureFreq(names, limbFreq(), headFreq(), Math.random);
    if (!name) { nextGestureAt = t + 25 + Math.random() * 35; return; }
  }
  lastGestureName = name;
  const def = GESTURES[name];
  const targets = {};
  if (def.bones) for (const [b, e] of Object.entries(def.bones)) {
    const nd = vrm.humanoid.getNormalizedBoneNode(b);
    // fix67: baseQ = 開始時点のポーズ値のスナップショット。applyGesture は毎フレーム
    // 「baseQ から目標へ重み w だけ slerp」した値を書き直す（従来は現在の値から
    // slerp していたため、静止ポーズ上では仕草が終わっても目標位置に残留し、
    // 相対目標の lean / tap_back では繰り返すたびに積み上がっていた。実測は
    // README-fix67.txt の監査表を参照）。
    if (nd) targets[b] = { node: nd, q: new THREE.Quaternion().setFromEuler(new THREE.Euler(...e, 'XYZ')), baseQ: nd.quaternion.clone() };
  }
  // fix65: lean / tap_back は「ポーズからの相対回転」で目標を作る。絶対値目標だと
  // ポーズ自体の骨の傾きとの差がそのまま実効角度になり、意図より大きく動いてしまう
  // （実測: lean の胸がポーズから 17.3° も動いていた）。開始時点の骨の向き（＝ポーズの
  // 値）に小さな回転を掛けたものを目標にすれば、実効角度はポーズによらず数値どおりになる。
  if ((name === 'lean' || name === 'tap_back') && def.bones) {
    for (const [b, e] of Object.entries(def.bones)) {
      const tg = targets[b];
      // fix137: lean の捻り（y 成分）は「窓方向へ」なので配置で符号反転する
      // （tap_back の y は 0 なので影響なし）。
      const ee = name === 'lean' ? [e[0], e[1] * sideSign(), e[2]] : e;
      if (tg) tg.q.copy(tg.node.quaternion).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(...ee, 'XYZ')));
    }
  }
  // fix59: 左右を使う仕草は開始時に側を決める（腕ぶらぶらは時々両腕）
  let side = Math.random() < 0.5 ? 'left' : 'right';
  if (name === 'armswing' && Math.random() < 0.3) side = 'both';
  // スナップショット方式の理由: 単純な quaternion.multiply の積み重ねには
  // できない。three.js の PropertyMixer は「値が変わった時だけ」ボーンへ
  // 書き戻すため、静止ポーズでは mixer が毎フレーム上書きしてくれず、乗算が
  // フレーム間で積分されてしまう（実測: 公称 0.015 rad の armswing が実効
  // 21° まで育った）。そこで armswing / tap / tap_back / legswing は開始時点の
  // ポーズ値をスナップショット（gesture.base）し、毎フレーム「base × 小さな
  // 回転」で書き直す。これで実効振幅が公称値と一致する（fix66/67）。
  let base = null, basePose = null;
  if (name === 'armswing' || name === 'tap' || name === 'tap_back' || name === 'legswing') { const mb = makeGestureBase(name, side); base = mb.base; basePose = mb.basePose; }
  gesture = { name, def, targets, t0: t, dir: Math.random() < 0.5 ? -1 : 1, side, base, basePose };
  // fix68: doze は終了後の派生（ガクンと起きる／そのまま寝る／何事もなく復帰）を
  // 開始時に抽選しておく。dozePose が最終局面の「戻り方」を ending で変えるため、
  // 終了間際ではなく開始時に決める必要がある。派生フェーズ自体は applyGesture の
  // 終了検出が dozeAfter へ引き継ぐ。
  if (name === 'doze') gesture.ending = dozePickEnding(Math.random());
  // 次は25〜60秒後
  nextGestureAt = t + def.dur + 25 + Math.random() * 35;
}
function gestureEnv() {
  if (!gesture) return 0;
  const age = t - gesture.t0, { dur, inS, outS } = gesture.def;
  if (age >= dur) { gesture = null; return 0; }
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  return Math.min(s(age / inS), s((dur - age) / outS));
}
// [fix68-doze-begin]
// fix59: 舟をこぐ（居眠り）の時間パターン。経過 age と総時間 dur から
// まぶた (eye: 0=開 〜 1=閉) と頭の頷き (rx) ・傾き (rz) を返す純粋関数。
// まぶたは約1.6秒かけてゆっくり閉じ、頷きは約1.7秒周期で2〜3回、回ごとに深くなる。
// fix68: 頷きの最大角度を 0.14 rad（約8°）→ 0.10 rad（約5.7°）に一段減らした
// （後述の「うなずき」仕草と見分けがつくように）。また、サイクルの終わり方は
// 開始時に抽選した ending で変わる:
//   ending='none'（既定）: 最後の0.7秒でハッと戻る（従来どおり）
//   ending='drop'        : 戻らず閉じたまま、終了後に派生フェーズへ渡す
const DOZE_CFG = {
  nodMax: 0.10,          // 頷きの最大角度 (rad)。約5.7°
  startleChance: 0.30,   // 派生: ガクンと落ちてハッと起きる確率
  sleepChance: 0.20,     // 派生: そのまま俯いて眠る確率（残りは 'none'）
  startleDropRx: 0.30,   // ガクンの落ち込み角度 (rad)。約17°
  startleDur: 1.15,      // ガクン全体の長さ（秒）: 落ち 0.35 + 静止 0.5 + 戻り 0.3
  sleepRx: 0.38,         // 睡眠中の俯き角度 (rad)。約22°（doze の反復より深い）
  sleepSinkS: 2.5,       // 睡眠へ沈む時間（秒）
  sleepDur: 300,         // 眠る時間（秒）。約5分
  sleepWakeS: 3.5,       // ゆっくり起きる時間（秒）
};
function dozePose(age, dur, ending) {
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  const wake = ending === 'drop' ? 0 : s((age - (dur - 0.7)) / 0.7);            // 終盤の「ハッと戻る」（drop の時は戻らない）
  const eye = s(age / 1.6) * (1 - wake) * 0.92;
  const nodT = Math.max(0, age - 0.8);
  const cyc = nodT / 1.7;
  const depth = Math.min(1, 0.35 + cyc * 0.30);         // だんだん深く
  const nod = Math.pow(Math.max(0, Math.sin(cyc * Math.PI)), 1.5) * DOZE_CFG.nodMax * depth * (1 - wake);   // fix68: 最大でも約5.7°
  return { eye, rx: nod, rz: Math.sin(age * 0.9) * 0.02 * (1 - wake) };
}
// doze のサイクル終了後の派生を抽選する純粋関数（rng は 0..1）。
// 'startle' = ガクンと落ちてハッと起きる / 'sleep' = そのまま俯いて眠る / 'none' = 何事もなく復帰。
function dozePickEnding(rng) {
  if (rng < DOZE_CFG.startleChance) return 'startle';
  if (rng < DOZE_CFG.startleChance + DOZE_CFG.sleepChance) return 'sleep';
  return 'none';
}
// 派生フェーズの頭・まぶたを返す純粋関数。kind='startle' は age が startleDur まで、
// kind='sleep' は age が sleepSinkS + sleepDur + sleepWakeS まで有効。それ以外は eye=0, rx=0。
// 睡眠中は呼吸表現を入れない（ドールなので。頭もまぶたも完全に静止する）。
function dozeAfterPose(kind, age) {
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  if (kind === 'startle') {
    if (age < 0 || age >= DOZE_CFG.startleDur) return { eye: 0, rx: 0 };
    if (age < 0.35) { const u = age / 0.35; return { eye: 0.92, rx: 0.06 + (DOZE_CFG.startleDropRx - 0.06) * u * u }; }   // ガクン: 加速しながら素早く深く落ちる
    if (age < 0.85) return { eye: 0.92, rx: DOZE_CFG.startleDropRx };                                                    // 短い静止
    const u = s((age - 0.85) / 0.30);                                                                                    // ハッと: 素早く戻って、まぶたも開く
    return { eye: 0.92 * (1 - u), rx: DOZE_CFG.startleDropRx * (1 - u) };
  }
  if (kind === 'sleep') {
    const total = DOZE_CFG.sleepSinkS + DOZE_CFG.sleepDur + DOZE_CFG.sleepWakeS;
    if (age < 0 || age >= total) return { eye: 0, rx: 0 };
    if (age < DOZE_CFG.sleepSinkS) { const u = s(age / DOZE_CFG.sleepSinkS); return { eye: 0.92 + 0.08 * u, rx: 0.06 + (DOZE_CFG.sleepRx - 0.06) * u }; }   // ゆっくり沈む
    if (age < DOZE_CFG.sleepSinkS + DOZE_CFG.sleepDur) return { eye: 1, rx: DOZE_CFG.sleepRx };                            // 眠り（約5分、完全静止）
    const u = s((age - DOZE_CFG.sleepSinkS - DOZE_CFG.sleepDur) / DOZE_CFG.sleepWakeS);                                     // ゆっくり起きる
    return { eye: 1 - u, rx: DOZE_CFG.sleepRx * (1 - u) };
  }
  return { eye: 0, rx: 0 };
}
function dozeAfterDur(kind) { return kind === 'startle' ? DOZE_CFG.startleDur : kind === 'sleep' ? DOZE_CFG.sleepSinkS + DOZE_CFG.sleepDur + DOZE_CFG.sleepWakeS : 0; }
// [fix68-doze-end]
let dozeAfter = null;   // fix68: doze 終了後の派生フェーズ { kind: 'startle'|'sleep', t0 }。睡眠が最優先で、他の仕草・視線・表情・うなずきは全て止まる
const sleepActive = () => !!(dozeAfter && dozeAfter.kind === 'sleep');
// ===== fix65→68: 動画への視線・頭向け（専用スケジューラ） =====
// fix59 では仕草の抽選（25〜60秒間隔・持続約4秒）に混ざっていた gaze を fix65 で
// 独立させ、頻度を上げて持続も延ばした。fix68 では「頭を動画に」と「視線だけ
// 動画に」を別のものとして分け、3種類のバリエーションにした（ユーザー指示
// 2026-12-08）:
//   eye    = 視線だけ動画に: 目だけが動画を向く。頻度は多め（イベント間 6〜15 秒、
//            持続 2〜5 秒）。頻度の主役。
//   glance = 頭のチラ見: 頭ごとクイッと動画を見る短い往復。可愛いので残すが、
//            動きがうるさくならないよう頻度は控えめ（出現 25%）・短い（1.2〜2.2 秒）。
//   long   = 頭を動画に: 頭ごと動画を向いたまま長く見る（長い回は 1〜5 分、
//            出現 1%。fix70 で 10% から引き下げた: 確率はイベント回数ベースで、
//            時間占有率では約58%を占めて役割が逆転していたため。GAZE_CFG 側の
//            コメントと README-fix70.txt の占有率表を参照）。この最中にだけ
//            「うなずき」（fix68）がランダムで発生する。
// 間隔・持続・段階付け・出現確率はすべて GAZE_CFG に集約する。
// [fix68-gaze-begin]
const GAZE_CFG = {
  nextMin: 6, nextMax: 15,          // イベント間の休み（秒）。主役は eye なので、この間隔がそのまま「視線だけ」の頻度になる
  eye:    { durMin: 2,   durMax: 5,   eyeIn: 0.30, outS: 0.8 },                              // 視線だけ: 頭は動かない
  glance: { chance: 0.25, durMin: 1.2, durMax: 2.2, headIn: 0.35, eyeIn: 0.20, outS: 0.5 },   // 頭のチラ見
  // fix70: chance は「イベント回数」ベースの確率。時間占有率は持続時間に
  // 強く左右される点に注意: long は chance 0.10 でも平均持続 180 秒のため
  // 全時間の約58%を占有し、役割分担が時間では逆転していた（実機観察で
  // 発覚）。0.01 に下げると占有率は eye 約17% / glance 約3% / long 約12%
  // となり、「視線だけが主役・長見は稀だが長い」が時間でも成立する。
  // 計算の詳細は README-fix70.txt の占有率表を参照。
  long:   { chance: 0.01, durMin: 60,  durMax: 300, headIn: 2.5,  eyeIn: 0.6,  outS: 2.0 },   // 頭の長見（1〜5分）
};
// 視線イベントの種類を抽選する純粋関数（rng は 0..1）。long → glance → eye の順に判定する。
function gazePickKind(rng) {
  if (rng < GAZE_CFG.long.chance) return 'long';
  if (rng < GAZE_CFG.long.chance + GAZE_CFG.glance.chance) return 'glance';
  return 'eye';
}
// 視線イベントの重み {head, eye}（各 0..1）を、種類・開始時刻 t0・持続 dur・現在時刻 now
// から返す純粋関数。目は速く入り（eyeIn）、頭は遅れて入る（headIn）。出は共通（outS）。
// 'eye' 種類では頭の重みは常に 0。イベント範囲外では重み 0。
function gazeWeightsFor(kind, t0, dur, now) {
  const age = now - t0;
  if (age < 0 || age >= dur) return { head: 0, eye: 0 };
  const c = GAZE_CFG[kind] || GAZE_CFG.eye;
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  const out = s((dur - age) / c.outS);
  return { head: kind === 'eye' ? 0 : Math.min(s(age / c.headIn), out), eye: Math.min(s(age / c.eyeIn), out) };
}
// [fix68-gaze-end]
let gazeState = null, nextGazeAt = 5;   // { kind, t0, dur, angleF } / 次回の開始予定（t 秒系）。初回は早めに来るよう 5 秒
let patGateState = { freeze: null, release: null };   // fix75: 撫で中の視線 head 重みの保持状態（gazePatGate が更新する）
function gazeWeights() {
  if (!gazeState) return { head: 0, eye: 0 };
  const st = gazeState;
  const w = gazeWeightsFor(st.kind, st.t0, st.dur, t);
  if (t - st.t0 >= st.dur) gazeState = null;
  // fix75: 頭チラ見（glance）の角度は発生ごとにランダム（通常目標の 40〜100%、
  // 開始時に angleF として抽選済み）。浅いチラ見としっかりしたチラ見が混ざる。
  // 視線だけ（eye）と長見（long）の角度は従来どおり。
  if (st.kind === 'glance') w.head *= (st.angleF || 1);
  return w;
}
// fix70: 視線の種類別プレビュー（テスト用）の開始処理。通常運用では種類
// ごとの目撃が難しい（視線だけ約74%／頭チラ見25%／頭の長見1%、長見は
// 1〜5分占有する）ため、仕草メニューから種類を指定して発動できるように
// した。開始条件はスケジューラと同じ（居眠り中・その派生中は始めない）に、
// fix69 の優先順位（睡眠 ＞ 撫で ＞ 視線）を重ね、満たさない場合は理由を
// トーストで知らせる。発動すれば既存の視線イベントは置き換え、終了後の
// 次回予定もスケジューラと同じ作法で組み直す（数値・確率は一切変えない）。
// 長見のプレビューも通常どおり長い（60〜300 秒）で、トーストでその旨を示す。
// fix75: メニューのプレビュー項目は項目8で全て削除したため、この関数は
// 現在メニューからは呼ばれない（仕組みだけ内部に残してある）。
function startGazePreview(kind) {
  const label = { eye: '視線だけ動画に', glance: '頭チラ見', long: '頭の長見' }[kind];
  const fail = msg => { say('視線プレビュー: ' + msg); return false; };
  if (!label || !GAZE_CFG[kind]) return fail('種類が不正です');
  if (!vrm || !currentPose) return fail('モデルが読み込まれていません');
  if (sleepActive()) return fail('眠っている間は始めません');
  if (patActiveNow(t)) return fail('撫でている間は始めません');
  if ((gesture && gesture.name === 'doze') || dozeAfter) return fail('居眠り中は始めません');
  const gc = GAZE_CFG[kind];
  const dur = gc.durMin + Math.random() * (gc.durMax - gc.durMin);
  gazeState = { kind, t0: t, dur, angleF: kind === 'glance' ? glanceAngleFactor(Math.random()) : 1 };   // 既存の視線イベントがあれば置き換える。fix75: チラ見は角度も抽選する
  nextGazeAt = t + dur + GAZE_CFG.nextMin + Math.random() * (GAZE_CFG.nextMax - GAZE_CFG.nextMin);
  if (kind === 'long') nextNodAt = t + NOD_CFG.intervalMin + Math.random() * (NOD_CFG.intervalMax - NOD_CFG.intervalMin);   // スケジューラと同じ: 長見中のうなずきも効く
  say('視線プレビュー: ' + label + (kind === 'long' ? '（テスト用: そのまま1〜5分続きます）' : ''));
  return true;
}
// ===== fix68: うなずき（「頭を動画に」の最中にだけ発生する新規仕草） =====
// 動画の内容に頷く感じの、小さな縦の動き。doze の反復（最大 0.10 rad・1.7 秒周期で
// だんだん深くなる）とは、角度（最大約4°）・リズム（約0.75 秒の山を2回）・文脈
// （長見の最中だけ）で区別する。間隔・振幅は NOD_CFG に集約する。
// [fix68-nod-begin]
const NOD_CFG = { intervalMin: 8, intervalMax: 20, amp: 0.07, dur: 1.55 };
// うなずきの頭の縦の動き（rad）を返す純粋関数: 小さな半サインを2回（2回目は少し弱く）。
function nodRxAt(age) {
  if (age < 0 || age >= NOD_CFG.dur) return 0;
  const bump = u => (u < 0 || u > 1) ? 0 : Math.sin(u * Math.PI);
  return NOD_CFG.amp * (bump(age / 0.75) + 0.7 * bump((age - 0.85) / 0.7));
}
// [fix68-nod-end]
let nodState = null, nextNodAt = 0;   // { t0 } / 次回のうなずき予定（t 秒系）
let windSaved = null;   // 風仕草で書き換えたスプリングボーン設定の退避
// ===== fix68: 脚の開き（長時間の微変化） =====
// 左右どちらかの脚を1本だけ、ごく軽く外へ開いたまま数分保ち、ゆっくり戻る。
// 数分おきに発生する「佇まいの癖」のような層で、仕草（数秒）とは時間軸が違う。
// 書き方は仕草と同じスナップショット方式（開始時のポーズ値を土台に毎フレーム
// 絶対書き直し）にして、静止ポーズ上で積分させない。立位ポーズでのみ行う
// （座り・空中では行わない）。間隔・持続・角度は LEGOPEN_CFG に集約する。
// 開く向きの局所 Z 符号は実 VRM ハーネスで実測した: 左脚は +Z で足先が外側
// （+X）へ、右脚は −Z で外側（−X）へ動く（README-fix68.txt に実測値）。
// [fix68-legopen-begin]
// fix70: 開く/戻る遷移の速度を実機フィードバックで2倍にした（inS 6→3 秒、
// outS 8→4 秒）。保持時間（durMin/durMax）・間隔・角度（amp）は変更なし。
// fix75: 遷移はさらに速く、それぞれ約1秒にした（inS 3→1 秒、outS 4→1 秒。
// ユーザー指示 2026-12-08）。保持・間隔・角度は引き続き変更なし。
const LEGOPEN_CFG = { intervalMin: 120, intervalMax: 300, durMin: 120, durMax: 300, inS: 1, outS: 1, amp: 0.06 };
// 脚開きの包絡（0..1）を返す純粋関数: 数秒かけて開き、保ち、数秒かけて戻る
function legOpenEnvelope(age, dur) {
  if (age < 0 || age >= dur) return 0;
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  return Math.min(s(age / LEGOPEN_CFG.inS), s((dur - age) / LEGOPEN_CFG.outS));
}
// [fix68-legopen-end]
let legOpen = null, nextLegOpenAt = 150;   // { side, t0, dur, node, q, basePose } / 次回の開始予定（t 秒系）
function applyLegOpen() {
  if (!legOpen || !legOpen.node) return;
  const age = t - legOpen.t0;
  if (age >= legOpen.dur) { legOpen.node.quaternion.copy(legOpen.q); legOpen = null; return; }   // 終了時は土台へ正確に戻す（fix67 の復元と同じ考え方）
  if (legOpen.basePose !== currentPose) {   // ポーズが替わったら、フェードが落ち着いてから土台を取り直す。それまでは書き込まない（古いポーズの値を書き続けない）
    if (!gesture && t - lastPoseSwitch > curFadeDur + 0.1) { legOpen.q.copy(legOpen.node.quaternion); legOpen.basePose = currentPose; }
    return;
  }
  if (gesture && gesture.name === 'tap_back' && legOpen.side === 'right') return;   // tap_back の「引き」が右大腿の目標を持つ間は譲る（同じ骨を取り合わない）
  const wgt = legOpenEnvelope(age, legOpen.dur);
  if (wgt <= 0) return;
  const sgn = legOpen.side === 'left' ? 1 : -1;   // 実測で確定した「外へ開く」向き（上のコメント参照）
  legOpen.node.quaternion.copy(legOpen.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, sgn * LEGOPEN_CFG.amp * wgt)));
}
// fix69: 脚の開きの開始処理を関数に切り出した（従来は animate 内に直書きだった）。
// preview=true は仕草メニューのテスト用プレビュー: 条件を満たさない場合は理由を
// トーストで知らせ、満たせばその場で発動する（保持時間は通常どおり 2〜5 分）。
// 自動開始の条件（立位ポーズのみ・座り/空中では行わない）は従来どおり。
function startLegOpen(preview = false) {
  const fail = msg => { if (preview) say('脚を少し開く: ' + msg); return false; };
  if (!vrm || !currentPose) return fail('モデルが読み込まれていません');
  if (sitPoseIds.has(currentPose) || (poseFit[currentPose] && poseFit[currentPose].air)) return fail('立位ポーズの時だけ有効です');
  if (legOpen) { legOpen.node.quaternion.copy(legOpen.q); legOpen = null; }   // 発動中なら一度土台へ戻してから張り直す
  const side = Math.random() < 0.5 ? 'left' : 'right';
  const nd = vrm.humanoid.getNormalizedBoneNode(side + 'UpperLeg');
  if (!nd) return fail('脚のボーンが見つかりません');
  legOpen = { side, t0: t, dur: LEGOPEN_CFG.durMin + Math.random() * (LEGOPEN_CFG.durMax - LEGOPEN_CFG.durMin), node: nd, q: nd.quaternion.clone(), basePose: currentPose };
  // fix121: 次回までの間隔には手足の頻度倍率を掛ける（よく動く＝半分、
  // たまに＝2倍、なし＝Infinity で自動開始側のゲートと合わせて止まる）。
  nextLegOpenAt = t + legOpen.dur + freqIntervalFor(LEGOPEN_CFG.intervalMin + Math.random() * (LEGOPEN_CFG.intervalMax - LEGOPEN_CFG.intervalMin), limbFreq());
  if (preview) say('仕草プレビュー: 脚を少し開く（' + (side === 'left' ? '左' : '右') + '脚。そのまま数分保ちます）');
  return true;
}
function applyGesture() {
  const gPrev = gesture;   // fix67: 終了検出用（gestureEnv が期限切れで null にする）
  const w = gestureEnv();
  if (gPrev && !gesture) {
    // fix67: 仕草が終わった瞬間、対象ボーンを開始時スナップショットへ正確に戻す。
    // 最後の書き込みは包絡の裾（w≈0.004）ぶんだけ目標寄りに残るため、そのままでは
    // 次の仕草のスナップショットに混入し、繰り返しで少しずつ積み上がる
    // （実測: tap_back の引きで +0.034°/回）。mixer は静止ポーズを書き戻さない
    // ので、ここで戻し切るのが唯一の復元点になる。
    for (const tg of Object.values(gPrev.targets || {})) { if (tg.baseQ) tg.node.quaternion.copy(tg.baseQ); }
    if (gPrev.base) for (const b of Object.values(gPrev.base)) b.node.quaternion.copy(b.q);
    // fix68: doze が派生つきで終わったら、派生フェーズ（ガクン／睡眠）へ引き継ぐ。
    // 頭とまぶたの駆動は animate 側が dozeAfter を見て dozeAfterPose で行う。
    if (gPrev.name === 'doze' && gPrev.ending && gPrev.ending !== 'none' && !dozeAfter) dozeAfter = { kind: gPrev.ending, t0: t };
  }
  if (!gesture || gesture.name !== 'wind') {               // 風が終わっていたら設定を必ず元に戻す
    if (windSaved) {
      // fix57: モデル切替で関節が破棄されていると要素が null 混じりになり、
      // 「Cannot read properties of null (reading 'dir')」で落ちていた。
      // 要素ごとに存在を確認し、異常な要素は捨てて、ブロック全体も守る。
      try {
        for (const s of windSaved) {
          if (!s || !s.j || !s.j.settings || !s.dir) continue;
          s.j.settings.gravityDir.copy(s.dir); s.j.settings.gravityPower = s.pow;
        }
      } catch (err) { console.error('wind restore:', err); }
      windSaved = null;
    }
  }
  applyLegOpen();   // fix68: 脚の開きは仕草とは独立の層なので、仕草が無いフレームでも毎回通す
  if (!gesture || w <= 0) return;
  // fix66: armswing のスナップショットは、仕草の途中でポーズが切り替わったら
  // 取り直す（古いポーズの値を書き続けて腕だけ取り残されるのを防ぐ）
  // fix67: tap / tap_back / legswing の base と、ターゲット仕草（lean /
  // tap_back の引き）の baseQ も同じ取り直し対象に加えた。
  if (gesture.basePose !== currentPose && (gesture.base || Object.keys(gesture.targets).length)) {
    if (gesture.base) { const mb = makeGestureBase(gesture.name, gesture.side); gesture.base = mb.base; }
    for (const tg of Object.values(gesture.targets)) tg.baseQ = tg.node.quaternion.clone();
    gesture.basePose = currentPose;
  }
  // fix67: ターゲットへの slerp は「現在の値から」ではなく「開始時スナップショット
  // （baseQ）から重み w だけ」とする。ピーク（w=1 で目標に一致）は従来と同じだが、
  // w が 0 に戻ればポーズ値へ正確に戻り、残留も積み上がりも起きない。
  for (const tg of Object.values(gesture.targets)) tg.node.quaternion.copy(tg.baseQ).slerp(tg.q, w);
  if (gesture.name === 'tap' || gesture.name === 'tap_back') {   // 足先の揺れ（ポーズの値への相対回転）
    // fix65: 揺れの振幅は足・爪先とも最大で約1.5°に抑える（従来 tap は足2.3°/爪先2.9°で、
    // ユーザー実測でも大きく出ていた。その半分以下が目安）
    // fix67: 書き方は開始時スナップショット（gesture.base）への絶対書き直しにする
    // （従来の単純な multiply は静止ポーズ上でフレーム間に積分されて育つため。
    // armswing と同じ対策）。tap_back の「引き」（右足の絶対目標）は
    // targets の slerp が担うので、足だけは base から目標へ slerp した値を解析的に
    // 再現してから揺れを重ねる（上の汎用 slerp と同じ結果になり、二重にはならない）。
    const k = Math.sin((t - gesture.t0) * 8) * 0.020 * w;
    const kt = Math.sin((t - gesture.t0) * 8) * 0.025 * w;
    const fB = gesture.base && gesture.base.rightFoot;
    if (fB) {
      fB.node.quaternion.copy(fB.q);
      const tgF = gesture.targets && gesture.targets.rightFoot;   // tap_back の時だけ存在する
      if (tgF) fB.node.quaternion.slerp(tgF.q, w);
      fB.node.quaternion.multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(k, 0, 0)));
    }
    const toB = gesture.base && gesture.base.rightToes;
    if (toB) toB.node.quaternion.copy(toB.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(kt, 0, 0)));
  }
  if (gesture.name === 'armswing') {   // fix59: 腕をぶらぶら。肩を支点に前後＋小さな横揺れ、前腕は少し遅れて追随する
    // fix66: 振幅をさらに下げて実効で約1°にした（ユーザー指示「腕の動きも大きい。
    // 1度で十分かも」）。上腕は前後0.86°+横0.52°（合成の実測で約1.0°）、前腕は約0.74°。
    // fix69: 腕を動かす仕草はこの armswing だけになった（wave/behind/clasp は削除）。数値は fix67 のまま不変。
    // 書き方は開始時スナップショット（gesture.base）への絶対書き直しにする
    // （単純な乗算の積み重ねだとフレーム間で積分されて実効が育つため。startGesture 側のコメント参照）。
    const sides = gesture.side === 'both' ? ['left', 'right'] : [gesture.side];
    for (const sd of sides) {
      const ph = sd === 'left' ? 0 : 1.3;   // 左右で位相をずらして機械的な同期を避ける
      const uaB = gesture.base && gesture.base[sd + 'UpperArm'];
      if (uaB) uaB.node.quaternion.copy(uaB.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(
        Math.sin((t - gesture.t0) * 2.3 + ph) * 0.015 * w, 0, Math.sin((t - gesture.t0) * 1.6 + ph) * 0.009 * w)));
      const laB = gesture.base && gesture.base[sd + 'LowerArm'];
      if (laB) laB.node.quaternion.copy(laB.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(
        Math.sin((t - gesture.t0) * 2.3 - 0.7 + ph) * 0.013 * w, 0, 0)));
    }
  }
  if (gesture.name === 'legswing') {   // fix59: 片足をぶらぶら。下腿が膝を支点に小さく前後し、足先が少し遅れてついてくる
    // fix65: 下腿は最大約3.4°、足先は約2.6°に抑制（従来は下腿5.7°で大きく出ていた）
    // fix67: 書き方は開始時スナップショット（gesture.base）への絶対書き直しにする
    // （tap と同じ積分対策。振幅の数値自体は fix65 のまま変えていない）
    const llB = gesture.base && gesture.base[gesture.side + 'LowerLeg'];
    if (llB) llB.node.quaternion.copy(llB.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.sin((t - gesture.t0) * 2.8) * 0.060 * w, 0, 0)));
    const ftB = gesture.base && gesture.base[gesture.side + 'Foot'];
    if (ftB) ftB.node.quaternion.copy(ftB.q).multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.sin((t - gesture.t0) * 2.8 - 0.6) * 0.045 * w, 0, 0)));
  }
  if (gesture.name === 'wind') {                           // 窓からの風: 全スプリングの重力方向を横へ倒し、ゆらゆらさせる
    try {   // fix57: 退避/書換え中の例外で描画ループを止めない（復元側と同じ理由）
      const mgr = vrm.springBoneManager;
      if (mgr && mgr.joints) {
        if (!windSaved) { windSaved = []; for (const j of mgr.joints) { if (j && j.settings && j.settings.gravityDir) windSaved.push({ j, dir: j.settings.gravityDir.clone(), pow: j.settings.gravityPower }); } }
        windSaved = windSaved.filter(s => s && s.j && s.j.settings && s.dir);   // 異常な要素はここで捨てる
        const sway = Math.sin((t - gesture.t0) * 2.1) * 0.35 + Math.sin((t - gesture.t0) * 3.7) * 0.15;
        for (const s of windSaved) {
          s.j.settings.gravityDir.copy(s.dir).add(new THREE.Vector3(1.1 * w * sideSign(), 0.25 * w, sway * w)).normalize();   // fix137: 風は窓（動画）側から吹くので、横成分の符号は配置で反転する
          s.j.settings.gravityPower = s.pow * (1 + 0.5 * w);
        }
      }
    } catch (err) { console.error('wind gesture:', err); }
  }
}

// ===== 腕の微動作（fix58）は fix59 で全撤去 =====
// ユーザー判定で失敗（常にグネグネ動く・角度が大きい）だったため、applyMicroMotion
// 一式を取り除いた。「生きている感じ」は fix59 で追加した仕草（動画への視線・
// 舟をこぐ・腕/片足ぶらぶら等）が担う。30fps 上限（CFG.fps）は維持する。

// ===== 描画ループ（fix58: 上限30fpsに間引き・見えていない間は停止。dt は実経過時間なので速度は不変） =====
let last = 0, t = 0, react = null, blink = { next: 2, t: -1 };
// 頭なで→笑顔: 頭の画面上の円の中でポインタが動き回った量を数える
let patAcc = 0, patLast = null, patCooldownUntil = 0, smileName = null, smileVal = 0, smileUntil = 0;
// fix62: ポインタ接近 (hoverNear は animate が毎フレーム更新) の間だけ小さく
// 微笑むための値。なでの笑顔 (smileVal) とは別に持ち、表示は大きい方を使う
let hoverNear = false, hoverSmileVal = 0;
// [fix66-pat-begin]
// fix66: 頭撫での「頭を右に倒したまま」の量（patTiltVal, 0..1）の更新を担う純粋関数。
// 撫で判定が続いている間（active）は 1 へ、無くなったら 0 へ、どちらも ease で
// 寄せる（カクつかせない）。係数はなで笑顔と同じ系の dt 補正（60fps 基準）。
function patHoldStep(hold, active, dt) {
  const target = active ? 1 : 0;
  const k = 1 - Math.pow(0.90, dt * 60);
  const v = hold + (target - hold) * k;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
// [fix66-pat-end]
let patTiltVal = 0, lastPatStrokeAt = -1e9;   // fix66: 倒し量の現在値と、最後に「撫でる動き」を検出した時刻（t 秒系）
// fix69: 撫で専用の時刻マーカー。patSmileUntil は撫で笑顔の表示終了時刻で、
// 合図用の dollSignal は smileUntil だけを使うためこちらには入らない（合図の
// 笑顔は従来どおり合成の対象）。patBlockUntil は「撫でる動き」の検出から
// PAT_BLOCK_S 秒後までで、内訳は撫で判定の窓 0.45 秒＋余韻 1.2 秒。
// patActiveNow が真の間は: 表情は撫で笑顔のパラメータだけで作り（項目1）、
// 視線スケジューラとホバーの頭向けを止める（項目3。優先順位は 撫で ＞ 視線）。
const PAT_BLOCK_S = 1.65;
let patSmileUntil = 0, patBlockUntil = 0;
function patActiveNow(now) { return now < patSmileUntil || now < patBlockUntil; }
// [fix85-arbiter-begin]
// ===== fix85: 表情の一元化（アービター） =====
// fix69（撫で中は笑顔パラメータだけ）と fix76（居眠り中は笑顔 0）は、その時点の
// 書き手を個別に塞いだが、実機ではまだ「撫で笑顔に何かの表情数値が加算されて
// 表情が崩れる」が残った。監査（README-fix85）の結論: チャンネル単位では残って
// いなかった加算が、モーフ単位では残っていた。VRoid 系の笑顔プリセット
// （happy = Fcl_ALL_Joy 等）は複合モーフでまぶたにも「閉じる」変位を持ち、
// three-vrm はモーフ単位で重みを加算するため、撫で笑顔（最大 1.0）と通常の
// まばたき（blink、最大 1.0）が重なると、まぶた変位が満閉じを超える
// （実 VRM 実測: 基準頂点で 1.22 倍、最悪頂点では 1.43 倍 → 貫通・潰れ）。
// 対策として、表情の最終出力は applyExpressions（アービター）だけが行い、
// 各仕組みは意図値（smileIntent / relaxedIntent / blinkIntent）を出すだけに
// する。アービターは優先規則の最終判定と「まぶた予算」を担う:
//   まぶた予算: blink出力 + shareSmile×笑顔出力 + shareRelaxed×relaxed出力 <= 1
//   （fix88 で neutral の寄与を組み込み、基準を 1 + nBlink に拡張。下記 fix88 節を参照）
//   （share は blink 満閉じに対する各プリセットのまぶた変位の割合で、モデル
//   読み込み時に実測する = computeExprShares（fix88 で改名・neutral 分を追加）。実測できないモデルでは 0 になり
//   従来動作と等価）。
// 優先規則（新旧対応は README-fix85 に明記）:
//   居眠り中: 笑顔 0・relaxed 0（fix76 の規則をアービターが最終保証）
//   撫で中: relaxed 0（fix69 の規則をアービターが最終保証。笑顔の意図値は
//           smileValueFor が撫で笑顔だけから作る）
//   通常時: 笑顔系プリセットは smileName の1つだけを使い、他の笑顔系名
//           （happy/joy/fun の残り）は毎フレーム 0 を書いて重なりを断つ。
// ===== fix88: neutral は「土台」ではなくもう1つの顔状態（置き換え方式） =====
// fix85 でも実機で「撫で笑顔が崩れる」が残り、ユーザーが「neutral の数値に
// 笑顔係数を加算してないか」と指摘した。実測すると指摘どおりで、しかも
// fix85 のまぶた予算は neutral の寄与を数えていなかった（README-fix88 に
// 実測値）。VRoid 系の neutral（Fcl_ALL_Neutral）は無変位ではなく「既定の
// 顔」そのものの複合モーフで、happy（Fcl_ALL_Joy）とは変位方向を強く共有
// する（基準モデル実測: 口元で neutral の変位は happy 方向へ 0.81 倍射影）。
// Fcl_ALL_* はどれも「顔の状態」なので、正しい合成は加算ではなく状態間の
// 移行（クロスフェード）。fix88 ではアービターが neutral も毎フレーム書き、
// 能動表情（笑顔/relaxed）が上がる分だけ neutral を下げる。下げ幅は
// 重みクロスフェード（neutral 候補 = 1 - w、重みの和が 1 になる真の補間）
// を基本とし、w = 1 で neutral は 0 になって表情の顔がそのまま出る。
// 凸結合なので、変位の「大きさ」は全頂点で neutral 単独／表情単独の範囲を
// 超えない（README-fix88 の検証参照）。ただしこの置き換えを始めるかは、
// neutral の表情方向への射影比 ρ（= computeExprShares の nSmile /
// nRelaxed）で決める:
//   ρ >= 0.05: 置き換えする（共有が実在する）。
//   ρ < 0.05（共有は誤差範囲）: neutral は 1 のまま。共有がほぼ無いのに
//     neutral を下げると、無関係な顔成分（目の基準形など）まで消えてしまう
//     ため触らない（この場合の加算の超過は最大でも表情変位の 5% 未満）。
// まぶた予算にも neutral を組み込む: 満閉じの基準は「neutral の顔に blink
// 満開を重ねた設計上の閉じ」= 1 + nBlink とし、
//   nBlink×neutral出力 + shareSmile×笑顔 + shareRelaxed×relaxed + blink
//   <= 1 + nBlink
// となるよう blink を抑える。通常時（能動表情ゼロ）は neutral = 1 で
// blink の上限も 1 のまま＝従来どおり（fix45 の「通常フェイスは neutral
// を参照する」を維持）。
let smileIntent = 0, relaxedIntent = 0, blinkIntent = 0;
let exprShares = null, exprSharesVrm = null;   // computeExprShares の結果（モデルごとに1回実測）
// 表情の最終値を決める純粋関数。o = { dozing, patting, smile, relaxed, blink,
// shareSmile, shareRelaxed, nBlink, nSmile, nRelaxed }
// → { smile, relaxed, blink, neutral }（neutral 以外は 0..1、neutral も 0..1）。
function exprArbiter(o) {
  let smile = Math.min(1, Math.max(0, o.smile || 0));
  let relaxed = Math.min(1, Math.max(0, o.relaxed || 0));
  let blink = Math.min(1, Math.max(0, o.blink || 0));
  if (o.dozing) { smile = 0; relaxed = 0; }
  else if (o.patting) { relaxed = 0; }
  // fix88: 置き換え方式。共有（ρ >= 0.05）がある能動表情について、重み
  // クロスフェードで neutral を下げる（上記 fix88 節を参照）。
  let neutral = 1;
  for (const [w, rho] of [[smile, o.nSmile || 0], [relaxed, o.nRelaxed || 0]]) {
    if (w > 0 && rho >= 0.05) neutral = Math.min(neutral, 1 - w);
  }
  const used = (o.shareSmile || 0) * smile + (o.shareRelaxed || 0) * relaxed;
  const cap = Math.max(0, 1 + (o.nBlink || 0) * (1 - neutral) - used);
  if (blink > cap) blink = cap;   // まぶた予算: neutral のまぶた成分も数えた上で、合算が「neutral＋blink 満開」の設計上の閉じを超えないようにする
  // fix111: 居眠り・睡眠中だけは、blink の意図値を「瞼の合計の閉じ率」として
  // 解釈し直す。fix88 の予算は「neutral の顔＋blink 満開 = 設計上の閉じ」
  // （合計 1 + nBlink）を許すが、実モデル実測（rnn_0_rljr、nBlink = 0.321）
  // では睡眠の定常状態が neutral=1・blink=1 のまま約5分続くため、瞼の合計
  // 変位が blink 単独の閉じ位置の 1.321 倍で張り付き、瞼が貫通して見えた
  // （実機報告 2026-12-08）。通常の瞬きや撫で笑顔でも一瞬だけ 1.321 倍に
  // 達するが 0.16 秒程度で見えない。張りっぱなしになる居眠り経路でのみ、
  // neutral の瞼成分（nBlink × neutral）を blink から差し引いて、合計が
  // 意図値どおり（最大でちょうど 1.0 = 閉じ位置）になるようにする。
  // nBlink が 0（実測できない・neutral に瞼成分が無いモデル）では差し引きは
  // 0 で従来と完全等価。非 doze 経路（通常瞬き・撫で笑顔）は一切変えない。
  if (o.dozing) {
    const comp = (o.nBlink || 0) * neutral;
    if (comp > 0) blink = Math.min(blink, Math.max(0, blink - comp));
  }
  return { smile, relaxed, blink, neutral };
}
// モデル読み込み時に1回だけ、表情プリセット同士の「変位の共有」を実測する。
// ・smile / relaxed（fix85）: まぶた頂点（blink のモーフ変位が大きい頂点群）
//   について、各プリセットの変位を blink 変位方向へ射影した比の最大値。
// ・nBlink（fix88）: 同じまぶた頂点での neutral の射影比（neutral の顔が
//   まぶたを満閉じ方向へどれだけ動かしているか）。
// ・nSmile / nRelaxed（fix88）: 各プリセット自身の変位が大きい頂点群について、
//   neutral の変位をそのプリセットの変位方向へ射影した比の最大値（= neutral
//   がその表情の変位をどれだけ既に含んでいるか。1 を超えることもある）。
// 射影比は保守側＝大きめに見積もる（最大値）。実測できない場合（モーフが
// 無い等）は全て 0 を返し、その場合は予算もクロスフェードも働かない
// （従来動作と等価）。
function computeExprShares(vrmObj, smilePresetName) {
  const shares = { smile: 0, relaxed: 0, nBlink: 0, nSmile: 0, nRelaxed: 0 };
  try {
    const em = vrmObj && vrmObj.expressionManager;
    if (!em) return shares;
    const bindsOf = name => {
      if (!name) return [];
      const e = em.getExpression(name);
      if (!e) return [];
      const out = [];
      for (const b of (e._binds || e.binds || [])) {
        const prims = b.primitives || (b.node ? [b.node] : []);
        for (const p of prims) if (p && p.geometry) out.push({ geo: p.geometry, index: b.index, weight: b.weight == null ? 1 : b.weight });
      }
      return out;
    };
    const disp = (bind, i, out) => {
      const g = bind.geo;
      const m = g.morphAttributes && g.morphAttributes.position && g.morphAttributes.position[bind.index];
      if (!m) { out.set(0, 0, 0); return out; }
      out.set(m.getX(i), m.getY(i), m.getZ(i));
      if (!g.morphTargetsRelative) { const bp = g.attributes.position; out.x -= bp.getX(i); out.y -= bp.getY(i); out.z -= bp.getZ(i); }
      return out.multiplyScalar(bind.weight);
    };
    const sumDisp = (binds, i, out) => { out.set(0, 0, 0); const tmp = new THREE.Vector3(); for (const b of binds) { disp(b, i, tmp); out.add(tmp); } return out; };
    const byGeo = new Map();   // geometry -> { blink: [], smile: [], relaxed: [], neutral: [] }
    const addBinds = (key, binds) => { for (const b of binds) { if (!byGeo.has(b.geo)) byGeo.set(b.geo, { blink: [], smile: [], relaxed: [], neutral: [] }); byGeo.get(b.geo)[key].push(b); } };
    addBinds('blink', bindsOf('blink'));
    if (!byGeo.size) return shares;
    addBinds('smile', bindsOf(smilePresetName));
    addBinds('relaxed', bindsOf('relaxed'));
    addBinds('neutral', bindsOf('neutral'));
    const db = new THREE.Vector3(), de = new THREE.Vector3(), dn = new THREE.Vector3();
    for (const [geo, g] of byGeo) {
      if (!g.blink.length) continue;
      const count = geo.attributes.position.count;
      const magsOf = binds => {
        const mags = new Float32Array(count);
        let maxD = 0;
        for (let i = 0; i < count; i++) { const d = sumDisp(binds, i, db).length(); mags[i] = d; if (d > maxD) maxD = d; }
        return { mags, maxD };
      };
      const blinkM = magsOf(g.blink);
      if (blinkM.maxD <= 0) continue;
      // まぶた頂点群: fix85 の smile / relaxed に加え、fix88 の nBlink を測る
      for (let i = 0; i < count; i++) {
        if (blinkM.mags[i] < 0.6 * blinkM.maxD) continue;
        sumDisp(g.blink, i, db);
        for (const key of ['smile', 'relaxed']) {
          if (!g[key].length) continue;
          sumDisp(g[key], i, de);
          const r = de.dot(db) / db.lengthSq();
          if (r > shares[key]) shares[key] = r;
        }
        if (g.neutral.length) {
          sumDisp(g.neutral, i, dn);
          const r = dn.dot(db) / db.lengthSq();
          if (r > shares.nBlink) shares.nBlink = r;
        }
      }
      // fix88: neutral が笑顔 / relaxed の変位をどれだけ含むか（各プリセット
      // 自身の有意頂点で、neutral 変位をプリセット変位方向へ射影した比）
      for (const [key, nk] of [['smile', 'nSmile'], ['relaxed', 'nRelaxed']]) {
        if (!g[key].length || !g.neutral.length) continue;
        const m = magsOf(g[key]);
        if (m.maxD <= 0) continue;
        for (let i = 0; i < count; i++) {
          if (m.mags[i] < 0.6 * m.maxD) continue;
          sumDisp(g[key], i, de);
          sumDisp(g.neutral, i, dn);
          const r = dn.dot(de) / de.lengthSq();
          if (r > shares[nk]) shares[nk] = r;
        }
      }
    }
    shares.smile = Math.min(1, Math.max(0, shares.smile));
    shares.relaxed = Math.min(1, Math.max(0, shares.relaxed));
    shares.nBlink = Math.min(1, Math.max(0, shares.nBlink));
    shares.nSmile = Math.min(100, Math.max(0, shares.nSmile));
    shares.nRelaxed = Math.min(100, Math.max(0, shares.nRelaxed));
    return shares;
  } catch { return { smile: 0, relaxed: 0, nBlink: 0, nSmile: 0, nRelaxed: 0 }; }
}
// [fix85-arbiter-end]
// [fix76-smile-begin]
// fix76: 笑顔チャンネル（smileName）へ書く値を決める純粋関数。
// - dozing（doze / dozeAfter の最中）は無条件に 0: まぶたは 'blink' 単独が持ち、
//   目を閉じる成分のある笑顔系プリセットを加算させない（貫通の修正）。
// - それ以外は fix69 までの規則どおり: 撫で中（patOnly）は撫で笑顔だけ、
//   通常時は 撫で笑顔・ホバー微笑み・ランダム微笑みの max 合成。
function smileValueFor(dozing, patOnly, smileVal, hoverSmileVal, exprSmileVal) {
  if (dozing) return 0;
  return patOnly ? smileVal : Math.max(smileVal, hoverSmileVal, exprSmileVal);
}
// [fix76-smile-end]
function updatePat(now, dt) {
  if (!vrm || !head || !cam) return;
  const r = canvas.getBoundingClientRect();
  const hv = head.getWorldPosition(new THREE.Vector3()); hv.y += 0.10 * K;
  hv.project(cam);
  const hx = r.left + (hv.x * 0.5 + 0.5) * r.width, hy = r.top + (-hv.y * 0.5 + 0.5) * r.height, hr = dollWCur * 0.20;   // fix47: キャンバスが窓全体になったので、なで判定の半径は従来どおりステージ幅基準にする
  const inside = pointerPos && Math.hypot(pointerPos.x - hx, pointerPos.y - hy) < hr;
  const moved = (inside && patLast) ? Math.hypot(pointerPos.x - patLast.x, pointerPos.y - patLast.y) : 0;
  if (inside && patLast) patAcc += moved;
  else patAcc = Math.max(0, patAcc - 3);
  patLast = pointerPos ? { ...pointerPos } : null;
  // fix66: 撫で続けている間は頭を右に倒したままにする（ユーザー指示）。頭の円の
  // 中で実際にポインタが動いた瞬間を「撫でる動き」として記録し、その直後
  // 0.45 秒以内は「撫で判定あり」とみなす。倒し量は patHoldStep で ease させ、
  // 実際の頭の回転は animate 側が patTiltVal を rz に加える（符号・量は従来の
  // 撫で反応 react 'head' の rz = -0.04 が土台）。
  if (moved > 0.8) { lastPatStrokeAt = now; patBlockUntil = now + PAT_BLOCK_S; }   // fix69: 視線ブロック（項目3）の窓もここで延ばす
  // fix68: 眠っている間は撫で反応（頭の傾け・笑顔）も止める（睡眠が最優先）
  // fix70: うち「頭の傾け」だけはユーザー指示で睡眠中も継続させる（眠ったまま
  // 撫でられて少し傾くのは良いが、正面向きのガクンだけは消す。項目4）。笑顔の
  // 抑制（直下の patAcc 判定の !sleepActive()）は fix68 のまま維持する。
  patTiltVal = patHoldStep(patTiltVal, !!inside && (now - lastPatStrokeAt) < 0.45, dt);
  if (patAcc > 130 && now > patCooldownUntil && !sleepActive()) {
    patAcc = 0; patCooldownUntil = now + 4;
    smileUntil = now + 2.8;
    patSmileUntil = smileUntil;   // fix69: 撫で笑顔の窓を撫で専用マーカーにも記録する（項目1・3の判定に使う）
    // fix66: 撫での頭の動きは上の「倒したまま」方式に移行したため、従来の
    // 0.5 秒パルス（react 'head'）は撫では使わない（合図用の dollSignal は従来どおり react を使う）
    if (vrm.expressionManager && !smileName) smileName = ['happy', 'joy', 'fun'].find(n => vrm.expressionManager.getExpression(n)) || null;
  }
  if (vrm && vrm.expressionManager && !smileName) smileName = ['happy', 'joy', 'fun'].find(n => vrm.expressionManager.getExpression(n)) || null;   // fix62: 接近の微笑みでも使うので、なでが無くても解決しておく
  // fix76: doze / dozeAfter（派生・睡眠含む）の間は、まぶたの所有権は 'blink'
  // チャンネル単独にする。笑顔系プリセット（VRoid の happy = Fcl_ALL_Joy 等）は
  // まぶた頂点にも閉じる方向の変位を持ち、three-vrm はモーフ単位で重みを加算
  // するため、doze の blink（最大 0.92、睡眠は 1.0）と重なると満閉じを超えて
  // まぶたが貫通する（実 VRM 実測: blink 0.92 + happy 0.45 で基準頂点の変位が
  // 満閉じの 1.02 倍、+ happy 1.0 で 1.15 倍。README-fix76 参照）。従来この
  // updatePat の笑顔チャンネルには doze のゲートが無く、ホバー微笑み・撫で
  // 笑顔・合図の笑顔が doze 中も書き込まれていたのが加算の経路だった。
  // 優先順位: doze（派生・睡眠含む）＞ 撫で笑顔。fix69 の「撫で中は笑顔
  // パラメータだけ」は doze と重ならない通常時の規則として維持する（doze 中は
  // 笑顔パラメータ自体を 0 に固定するので矛盾しない）。値の決定は純粋関数
  // smileValueFor に切り出した（[fix76-smile]）。
  const dozing = !!(gesture && gesture.name === 'doze') || !!dozeAfter;   // updateExpr 側の dozing 判定と同一条件
  // fix62: 接近中は少しだけ微笑む（最大 0.45、なでの笑顔より控えめ）
  // fix76: doze 中はホバー微笑みの目標も 0 にする（内部値から 0 側へ ease させ、
  // doze 明けに微笑みが飛び出さないようにする）
  const hovTarget = (hoverNear && !dozing) ? 0.45 : 0;
  hoverSmileVal += (hovTarget - hoverSmileVal) * (1 - Math.pow(0.88, dt * 60));
  if (vrm && vrm.expressionManager && smileName) {
    const target = (now < smileUntil && !dozing) ? 1 : 0;   // fix76: doze 中は撫で/合図の笑顔も目標 0（内部値を枯らして明けの飛び出しを防ぐ）
    smileVal += (target - smileVal) * (1 - Math.pow(0.88, dt * 60));   // fix58: 60fps時の0.12/フレームと等価な dt 補正（fps変更で笑顔の速さが変わらないように）
    // fix69（項目1）: 撫で判定が有効な間は、笑顔チャンネルは撫で笑顔（smileVal）
    // のパラメータだけで作る。従来は接近の微笑み（hoverSmileVal）とランダム
    // 表情の微笑み（exprSmileVal）も同じチャンネルへ max 合成で入っていたため、
    // 撫で中でも他の源泉の値が混ざり得た。patOnly の間は合成から外し、値が 0 の
    // 時も書き込んで、前に書かれた他源泉の値が残らないようにする。
    const patOnly = patActiveNow(now);
    smileIntent = smileValueFor(dozing, patOnly, smileVal, hoverSmileVal, exprSmileVal);   // fix62/65/69 の合成規則＋fix76 の doze ゲート。fix85: 直接書かず意図値として出す（最終出力は applyExpressions が一元化）
  }
}
// ===== fix65: 表情のランダム変化（仕草と同じ作法で、時々そっと表情が変わる） =====
// 候補は穏やかなものだけ: 小さな微笑み（なで笑顔と同じ smileName を弱く）と、
// リラックスした目元（'relaxed' プリセットがあるモデルだけ）。強い表情
// （驚き・怒り等）は使わない。数秒かけてゆっくり出て、ゆっくり戻る。
// 競合回避: 微笑みは updatePat 側で max 合成される（なで笑顔が優先）。居眠り
// （doze）中は開始も継続もしない（まぶたの所有権が doze 側にあるため）。
// なで笑顔の表示中も開始しない。
// fix69（項目1）: 撫で判定が有効な間は開始せず、実行中なら打ち切る（relaxed は
// 0 に戻す）。撫で中の表情は撫で笑顔のパラメータだけで作るため。
// 間隔・持続・強さの定数は EXPR_CFG に集約する。
// [fix65-expr-begin]
const EXPR_CFG = { intervalMin: 20, intervalMax: 45, durMin: 4, durMax: 7, inS: 1.8, outS: 2.2, smilePeak: 0.40, relaxedPeak: 0.50 };
// 表情イベントの包絡（0..1）を返す純粋関数: age が [0, dur) の間だけ、滑らかに出て戻る
function exprEnvelope(age, dur) {
  if (age < 0 || age >= dur) return 0;
  const s = x => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  return Math.min(s(age / EXPR_CFG.inS), s((dur - age) / EXPR_CFG.outS));
}
// [fix65-expr-end]
let exprEvent = null, nextExprAt = 15, exprSmileVal = 0, exprRelaxedApplied = 0;   // { kind:'smile'|'relaxed', t0, dur, peak }
function exprCandidates() {
  const ex = vrm && vrm.expressionManager;
  if (!ex) return [];
  const list = [];
  if (smileName) list.push('smile');
  try { if (ex.getExpression('relaxed')) list.push('relaxed'); } catch { /* プリセットが無いモデルでは候補にしない */ }
  return list;
}
function updateExpr(now) {
  exprSmileVal = 0;
  if (!vrm || !vrm.expressionManager) return;
  const dozing = !!(gesture && gesture.name === 'doze') || !!dozeAfter;   // fix68: doze の派生（ガクン/睡眠）中も表情は止める
  const patting = patActiveNow(now);   // fix69（項目1）: 撫で中はランダム表情を止める。従来は開始だけ smileUntil で抑えられ、実行中の relaxed イベントは撫で中も別チャンネルに残り続けていた（ユーザーの観察どおり重なっていた）
  if (exprEvent && (dozing || patting || now - exprEvent.t0 >= exprEvent.dur)) {   // 居眠り・撫でが始まったら表情イベントは打ち切る（relaxed は 0 に戻す）
    if (exprEvent.kind === 'relaxed' && exprRelaxedApplied > 0) { relaxedIntent = 0; exprRelaxedApplied = 0; }   // fix85: 意図値を 0 にする（実際の書き込みはアービターが毎フレーム行う）
    exprEvent = null;
  }
  if (!exprEvent && !dozing && !patting && gesturesEnabled() && smileUntil <= now && currentPose && now >= nextExprAt) {   // fix75: 仕草 OFF の間はランダム表情も始めない
    const cands = exprCandidates();
    if (cands.length) {
      const kind = cands[Math.floor(Math.random() * cands.length)];
      exprEvent = { kind, t0: now, dur: EXPR_CFG.durMin + Math.random() * (EXPR_CFG.durMax - EXPR_CFG.durMin), peak: kind === 'smile' ? EXPR_CFG.smilePeak : EXPR_CFG.relaxedPeak };
    }
    nextExprAt = now + EXPR_CFG.intervalMin + Math.random() * (EXPR_CFG.intervalMax - EXPR_CFG.intervalMin);   // 候補が引けなくても次回を先送りする
  }
  if (exprEvent) {
    const v = exprEnvelope(now - exprEvent.t0, exprEvent.dur) * exprEvent.peak;
    if (exprEvent.kind === 'smile') exprSmileVal = v;   // 実際の書き込みは updatePat の max 合成に任せる
    else { relaxedIntent = v; exprRelaxedApplied = v; }   // fix85: 意図値として出す（書き込みは applyExpressions）
  }
}
// fix85: 表情の最終出力はこの関数だけが行う（アービター）。各仕組みは意図値
// （smileIntent / relaxedIntent / blinkIntent）を出すだけにし、チャンネルへの
// setValue はここに集約する。loop の末尾（updateExpr の後）で呼ばれる。
// setValue は重みの保存のみで、モーフへの適用は次フレームの vrm.update() が
// 行うため、ここが実質的な最終書き手になる（同梱ポーズには表情トラックが
// 無いことを fix85 で確認済み。ユーザー追加ポーズに表情トラックがある場合、
// ミキサー側の書き込みは次フレームの vrm.update で優先される余地が残る）。
function applyExpressions() {
  if (!vrm || !vrm.expressionManager) return;
  const em = vrm.expressionManager;
  if (exprSharesVrm !== vrm) { exprShares = computeExprShares(vrm, smileName); exprSharesVrm = vrm; }   // モデルごとに1回だけ実測
  const out = exprArbiter({
    dozing: !!((gesture && gesture.name === 'doze') || dozeAfter),
    patting: patActiveNow(t),
    smile: smileIntent, relaxed: relaxedIntent, blink: blinkIntent,
    shareSmile: exprShares ? exprShares.smile : 0, shareRelaxed: exprShares ? exprShares.relaxed : 0,
    nBlink: exprShares ? exprShares.nBlink : 0, nSmile: exprShares ? exprShares.nSmile : 0, nRelaxed: exprShares ? exprShares.nRelaxed : 0,   // fix88: neutral の共有実測
  });
  const has = n => { try { return !!em.getExpression(n); } catch { return false; } };
  if (smileName && has(smileName)) em.setValue(smileName, out.smile);
  for (const n of ['happy', 'joy', 'fun']) if (n !== smileName && has(n)) em.setValue(n, 0);   // 使わない笑顔系名は常に 0（別名プリセット同士の重なりを断つ）
  if (has('relaxed')) em.setValue('relaxed', out.relaxed);
  if (has('blink')) em.setValue('blink', out.blink);
  if (has('neutral')) em.setValue('neutral', out.neutral);   // fix88: neutral もアービターが毎フレーム書く（通常時は 1、能動表情が上がると置き換え式に下がる）
}
let pointerPos = null, hoverCheck = 0;
function animate(dt) {
  t += dt;
  // マウスが静止していても「ドールの上にいる」状態が切れないよう、最後のポインタ位置を定期再判定する
  // （mousemoveイベント頼みだと、止まったマウスで対面が解除され、姿勢が行ったり来たりして落ち着かなくなる）
  hoverCheck += dt;
  if (hoverCheck > 0.3 && pointerPos && root) { hoverCheck = 0; if (hoverDoll(pointerPos.x, pointerPos.y)) lastNear = performance.now(); }
  // 姿勢の状態遷移: マウスが近くにいる間は対面（face）、離れて一定時間たつと覗き（peek）へ
  const facing = performance.now() - lastNear < CFG.faceTimeoutMs;
  hoverNear = facing;   // fix62: updatePat の「接近中は少し微笑む」が参照する
  // fix61→63: 正面前提のポーズ（frontPoseIds）適用中も、覗き状態に回さず正面（対面の角度）に
  // 固定する。ポーズのデータは顔が正面を向く前提で作られているため。頭の基準角も対面側に
  // 揃える（視線仕草 gaze 等の一時的な頭の動きはこの基準の上に乗るので妨げない）。
  // fix62: ポインタ接近で体（ルート）はもう回さない。全身で振り向く対面は大げさで
  // 「ちょっと猥雑」（ユーザー評）なため、接近時は頭だけをユーザーへ向け、少し
  // 微笑むだけにする。頭の目標は「頭の世界向きが対面の向き
  // (faceYawDeg + faceHeadYawDeg) になる」ローカル角 ＝ 世界目標 − ルート目標角
  // で決めるので、体が覗き向き (-38°) のままでも顔はこちらを向く。
  const poseFront = !!currentPose && frontPoseIds.has(currentPose);
  // fix68: 座りポーズの時は向きバリエーション（sitYawVar: 0=正面 / -15°=動画側へやや右回転）を基準角に加える。通常ポーズの向き規則は変えない
  // fix128: 立ちポーズも同じ扱いで standYawVar を加える（抽選は座りと排他なので、現在のポーズ側の値だけが効く）。頭の目標角は rootDeg から導く従来の式のままなので、視線・頷き等の前提は座り版と揃う
  const rootDeg = poseFront ? faceYawDeg() + (sitPoseIds.has(currentPose) ? sitYawVar : standYawVar) : peekYawDeg();   // fix137: 基準ヨーは配置側の符号つき（sitYawVar/standYawVar も代入時に符号つき）
  const tYaw = THREE.MathUtils.degToRad(rootDeg);
  // fix69（項目3）: 撫で判定が有効な間（＋余韻）は視線まわりを止める。優先順位は
  // 撫で ＞ 視線。ホバーの頭向け（facing による頭の目標）もここで抑える。
  const patBlock = patActiveNow(t);
  // fix70（項目4）: 睡眠中はホバーの頭向け（正面向き）も無視する。眠っている
  // ドールに触れた途端、頭の yaw だけユーザー側へ回って「ガクンと正面向く」
  // ため。頭の目標は通常時の基準角のままにし、俯き（dozeAfter の rx）を保つ。
  const tHead = THREE.MathUtils.degToRad(
    (facing && !patBlock && !sleepActive()) ? (faceYawDeg() + faceHeadYawDeg()) - rootDeg
           : (poseFront ? faceHeadYawDeg() : peekHeadYawDeg()));   // fix137: 頭の目標も配置側の符号つき
  const ease = 1 - Math.exp(-dt * 3.2);                          // 滑らかに、でも間延びしない速さで振り向く
  curYaw += (tYaw - curYaw) * ease; curHeadYaw += (tHead - curHeadYaw) * ease;
  if (root) root.rotation.y = curYaw;
  if (gesture && gesture.name === 'look') {   // 仕草: こちらに顔を向ける（体も少しだけ寄せる）
    const w = gestureEnv();
    root.rotation.y = curYaw + (THREE.MathUtils.degToRad(faceYawDeg()) - curYaw) * 0.55 * w;
  }
  // 長く同じポーズなら静かに別のスタンスへ（間隔は長めに）。
  // fix62: 接近/離脱でのポーズ切替（対面プールへの切替）は廃止した。体は回らない
  // のでプールも非対面側 (peek/full) で固定する。
  // fix69: wasFacing（接近状態の記録）は唯一の参照元だった wave 仕草の削除に伴い撤去した。
  if (currentPose) {
    if (t - lastPoseSwitch > freqIntervalFor(240, poseFreq()) && !poseLock) playPose(pickPoseSmart(poolName(false)));   // 定期切替（240秒）。選択はスタイル連動（pickPoseSmart）。fix75: ポーズ固定中は定期切替を止める。fix121: 間隔にポーズの頻度倍率を掛ける（よく変わる=120秒／普通=240秒／たまに=480秒／変わらない=Infinity で自動切替停止。手動切替は playPose の直接経路なので無影響）
  }
  // 呼吸はしない（ドールなので）。背骨はポーズの値のまま静止させる
  if (!gesture && !react && !dozeAfter && currentPose && gesturesEnabled()) {   // fix68: doze の派生（特に睡眠）中は仕草を始めない。fix75: 仕草 OFF の間はランダム仕草（舟をこぐ含む）を始めない
    if (gestureQueue.length) startGesture(gestureQueue.shift());       // キュー優先（fix75 でメニューのプレビューは無くなり、現在キューへの投入経路は無い）
    else if (t > nextGestureAt) startGesture();
  }
  // fix65→68: 動画への視線は専用スケジューラで回す（仕草とは独立）。fix68 で種類
  // （eye/glance/long）を抽選するようになった。居眠り中と、その派生（ガクン/睡眠）
  // の間は始めない（まぶたが閉じている間に視線だけ動くと不自然なため）
  if (!gazeState && currentPose && t > nextGazeAt && !(gesture && gesture.name === 'doze') && !dozeAfter && !patBlock && gesturesEnabled()) {   // fix69: 撫で中は視線イベントを始めない。fix75: 仕草 OFF の間も始めない
    const kind = gazePickKind(Math.random());
    const gc = GAZE_CFG[kind];
    gazeState = { kind, t0: t, dur: gc.durMin + Math.random() * (gc.durMax - gc.durMin), angleF: kind === 'glance' ? glanceAngleFactor(Math.random()) : 1 };   // fix75: チラ見は角度（40〜100%）も発生ごとに抽選する
    nextGazeAt = t + gazeState.dur + GAZE_CFG.nextMin + Math.random() * (GAZE_CFG.nextMax - GAZE_CFG.nextMin);
    if (kind === 'long') nextNodAt = t + freqIntervalFor(NOD_CFG.intervalMin + Math.random() * (NOD_CFG.intervalMax - NOD_CFG.intervalMin), headFreq());   // fix68: 長見のうなずきは、長見が始まって少し経ってから。fix121: 間隔に頭の頻度倍率を掛ける
  }
  if (dozeAfter && t - dozeAfter.t0 >= dozeAfterDur(dozeAfter.kind)) dozeAfter = null;   // fix68: 派生フェーズの終了（睡眠は約5分で自然に明ける）
  // fix68: 脚の開き（長時間の微変化）。立位ポーズでのみ、数分おきに数分だけ片脚が
  // ごく軽く開く。開始条件: 仕草も派生も無く、座り/空中でないこと。
  // 実際の書き込みは applyGesture 側の applyLegOpen が担う（スナップショット方式）。
  if (!legOpen && !gesture && !dozeAfter && currentPose && !sitPoseIds.has(currentPose)
      && !(poseFit[currentPose] && poseFit[currentPose].air) && t > nextLegOpenAt && gesturesEnabled() && freqFactorOf(limbFreq()) > 0) {   // fix75: 仕草 OFF の間は脚の開きも始めない。fix121: 手足の頻度が「なし」の間も始めない
    startLegOpen(false);   // fix69: 開始処理は startLegOpen に一本化（メニューのプレビューと共用）
  }
  // fix69→75: 撫で中の視線の扱い。fix69 では重みを即 0 にしていたが、頭が
  // 動画側を向いている時に撫でると、頭の yaw がその場で基準角へ跳ね戻って
  // 「ガクン」となった（ユーザー実機観察）。fix75 では head 重みだけ
  // gazePatGate で扱う: 撫で開始時点の重みを凍結し（横向きのまま、撫での
  // 頭傾き rz だけが重なる）、撫でが終わったら PAT_RELEASE_S 秒かけて
  // 通常の視線制御へクロスフェードで戻す。重みは連続にしか変化しない。
  // 目（eye）の重みは fix69 どおり撫で中は 0 にする。なお視線イベントの
  // 時計自体は撫で中も進む（gazeWeights を毎フレーム呼ぶため）。
  const liveGz = gazeWeights();
  const gz = { head: gazePatGate(patGateState, patBlock, liveGz.head, t), eye: patBlock ? 0 : liveGz.eye };
  const gestureGazeW = (gesture && gesture.name === 'gaze') ? gestureEnv() : 0;   // 強制プレビュー用の旧 gaze 仕草（抽選からは除外済み）
  let rx = 0, rz = 0, ry = curHeadYaw;                           // 頭の揺れも廃止（静けさ優先）
  if (gesture && gesture.name === 'tilt') { const gDir = gesture.dir; const w = gestureEnv(); rx += 0.07 * w; rz += 0.21 * gDir * w; }   // 仕草: 首を傾げる（約12°・左右ランダム）。fix123: dir は gestureEnv() の前に先取りする（gestureEnv は期限切れのフレームで gesture を null にするので、呼び出し後に gesture.dir を読むと TypeError になる。期限切れ時は w=0 なので数値は従来どおり）
  if (gesture && gesture.name === 'look') { const w = gestureEnv(); ry = ry * (1 - w); }   // 仕草: 頭を正面（ユーザー側）へ
  let dozeEye = null;
  // fix65: 動画への視線・顔向け。正面の佇まいのまま、頭を窓（動画）側の頭角＋少し先まで
  // 向ける。駆動は専用スケジューラ（gz.head）と強制プレビュー用 gaze 仕草の重みの大きい方。
  const gazeHeadW = Math.max(gestureGazeW, gz.head);
  if (gazeHeadW > 0) {
    const target = THREE.MathUtils.degToRad(peekHeadYawDeg()) - 0.10 * sideSign();   // fix137: 「頭角＋少し先」も動画側の符号で
    ry += (target - ry) * gazeHeadW;
    rx += 0.05 * gazeHeadW;
  }
  // fix68: うなずき。「頭を動画に」（long）の最中にだけ、8〜20 秒に1回ランダムで
  // 発生する（動画の内容に頷く感じ）。doze の派生中は発生しない。
  if (!nodState && gazeState && gazeState.kind === 'long' && !dozeAfter && !patBlock && gesturesEnabled() && freqFactorOf(headFreq()) > 0 && t > nextNodAt) {   // fix69: うなずきも視線の一部として撫で中は始めない。fix75: 仕草 OFF の間も始めない。fix121: 頭の頻度が「なし」の間も始めない
    nodState = { t0: t };
    nextNodAt = t + freqIntervalFor(NOD_CFG.intervalMin + Math.random() * (NOD_CFG.intervalMax - NOD_CFG.intervalMin), headFreq());   // fix121: 間隔に頭の頻度倍率を掛ける
  }
  if (nodState) {
    rx += nodRxAt(t - nodState.t0);
    if (t - nodState.t0 >= NOD_CFG.dur) nodState = null;
  }
  if (gesture && gesture.name === 'lean') { const w = gestureEnv(); rx += 0.05 * w; }   // fix59 仕草: 前のめりに頭も少し寄せる
  if (gesture && gesture.name === 'doze') { const p = dozePose(t - gesture.t0, gesture.def.dur, gesture.ending); rx += p.rx; rz += p.rz; dozeEye = p.eye; }   // fix59 仕草: 舟をこぐ（fix68: 終わり方は開始時に抽選した ending で変わる）
  else if (dozeAfter) { const p = dozeAfterPose(dozeAfter.kind, t - dozeAfter.t0); rx += p.rx; dozeEye = p.eye; }   // fix68: doze の派生（ガクンと起きる／そのまま寝る）
  if (react) {                                                  // タッチ時の小さな反応
    react.t += dt;
    // fix70（項目4）: react は rx/rz を「代入」で上書きするため、睡眠中に合図
    // （dollSignal）等で発火すると俯き（dozeAfter の rx）が消えて首がガクンと
    // 正面向く。睡眠中は頭への上書きだけを無視し、タイマー自体は通常どおり
    // 進めて失効させる（寝明けに遅れて発火しないように）。
    if (!sleepActive()) {
      const k = Math.sin(Math.PI * Math.min(react.t / 0.5, 1));
      rx = k * (react.type === 'cheek' ? 0.07 : 0.04); rz = react.type === 'head' ? -k * 0.04 : 0;
    }
    if (react.t > 0.5) react = null;
  }
  // fix66: 撫で続けている間は頭を右に倒したままにする（updatePat が patTiltVal を
  // ease で出し入れする）。符号と量は従来の撫で反応（react 'head' の rz=-0.04）が土台。
  if (patTiltVal > 0.001) rz += -0.04 * patTiltVal;
  head.rotation.set(rx, ry, rz);   // 頭は手続き制御が絶対値で持つ（ポーズの頭トラックは読み込み時に除外済み）
  // fix59: 目ボーンも絶対値で毎フレーム書き直す（視線イベントの時だけ窓側へ。それ以外は 0 に戻るので残留しない）
  // fix65: 目は頭より先行する重み（gz.eye）で駆動する
  const eyeYaw = -0.20 * sideSign() * Math.max(gestureGazeW, gz.eye);   // fix137: 目の向きも動画側の符号で
  if (eyeL) eyeL.rotation.set(0, eyeYaw, 0);
  if (eyeR) eyeR.rotation.set(0, eyeYaw, 0);
  // fix68: 座りポーズの間だけ、カメラを俯瞰側へ 2° 傾ける（ユーザー指示: 男性座りが
  // まだ少し煽りカメラに感じるための補正）。直交カメラなので、カメラ位置を
  // フレーミングの注視点（camBasePos、z=0 の面）の周りに 2° 持ち上げて lookAt
  // し直す方式にする。注視点を中心に回すため錨の写像はほぼ不変で、clip-path の
  // L 字（DOM 側で動画矩形をくり抜く不変条件）には一切影響しない。通常ポーズでは
  // 0° に戻る。出入りはポーズ切替に合わせて ease させる。
  const pitchTarget = (currentPose && sitPoseIds.has(currentPose)) ? THREE.MathUtils.degToRad(SITVIEW_CFG.pitchDeg) : 0;
  sitPitchVal += (pitchTarget - sitPitchVal) * (1 - Math.exp(-dt * 2.5));
  if (cam && camBasePos) {
    cam.position.set(camBasePos.x, camBasePos.y + 3 * Math.sin(sitPitchVal), 3 * Math.cos(sitPitchVal));
    cam.lookAt(camBasePos.x, camBasePos.y, 0);
  }
  // fix85: まばたきは意図値（blinkIntent）として出すだけにし、実際の書き込みは
  // アービター（applyExpressions）が笑顔とのまぶた予算を見て行う（撫で笑顔と
  // まばたきのモーフ加算でまぶたが満閉じを超える問題への根本対策）。
  let blinkNow = 0;
  if (dozeEye !== null) blinkNow = Math.min(1, Math.max(0, dozeEye));   // fix59: 居眠り中はまぶたを仕草側が持つ（通常のまばたきは止める）。fix76: dozeEye は構成上 1 以下（dozePose 最大 0.92、睡眠で最大 1.0）だが、ここでも 0..1 にクランプして二重に保証する
  else {
    blink.next -= dt; if (blink.next <= 0) { blink.t = 0; blink.next = 2 + Math.random() * 4; }
    if (blink.t >= 0) { blink.t += dt; blinkNow = Math.max(0, 1 - Math.abs(blink.t / 0.08 - 1)); if (blink.t > 0.16) blink.t = -1; }
  }
  blinkIntent = blinkNow;
}
// fix82: ポーズごとの root.position.y オフセット（配置の目標値）。
// 全身表示では「頭基準配置」: 読み込み時に実測した頭の高さの差（headDy）を
// 打ち消す方向にドール全体を持ち上げ/下げし、どのポーズでも頭のスクリーン
// 位置が基準ポーズ（normal1）と一致するようにする。座りポーズでは頭が
// 動画の横に揃い、座り1/座り2の間でも頭位置が変わらない（足元はポーズ
// ごとに浮く/沈むが、それは構わないというユーザー決定 2026-12-08）。
// fix122: 全身以外（顔アップ/上半身）も頭基準に統一した。従来は空中ポーズの
// 腰下げ（drop）だけを打ち消していたが、顔アップ/上半身の帯域は基準姿勢の
// 頭ライン（M）で組まれているため、頭が基準より大きく低いポーズ（座りは
// headDy ≈ -0.27m）が切替後も残ると、ドール全体が帯域の下へ落ちて完全に見え
// なくなった（実機報告 2026-12-09: 全身→顔アップで VRM のみ消える。ポーズ
// 固定 ON で座りポーズが残る場合に恒常化し、再現ハーネスでも可視頂点割合
// 0% を計測）。全身以外で足元は帯域の外（顔アップは胸から下、上半身は
// 太ももから下が見えない）なので、接地より頭ラインを優先してよい。
// 体全体が平行移動するだけの空中ポーズでは headDy ≈ dyBot = drop で
// 従来と同値になり、挙動は変わらない。
function poseRootYOffset(name) {
  const f = poseFit[name];
  if (!f) return 0;
  return -(f.headDy || 0);
}
// fix82（項目2b）: 全身表示でポーズごとに目指す窓の高さ(px)。
// 座りポーズの時だけ、そのポーズの描画最下点（頭基準配置後の bbox 下端）の
// すぐ下まで窓の下端を持ち上げる。持ち上げ量はポーズの実測から決める
// （最下点 − 従来と同じ余白 0.03K）。立ちポーズ（座り以外）は fix66 以来の
// union 高さのまま。S と frustum 上端（framingTopW）は一切変えないので、
// 頭のスクリーン位置は高さ変更の影響を受けない（下端だけが動く）。
function poseWinH(name) {
  if (!M || !unionWinH) return WIN_H;
  const f = name && poseFit[name];
  if ((cfg.framing || CFG.framing) !== 'full' || !f || !sitPoseIds.has(name)) return unionWinH;
  const cutPose = M.bottom + (f.dyBot - (f.headDy || 0)) - 0.03 * K;   // 描画最下点 − 余白（全身 union の cut と同じ流儀）
  const h = Math.round((framingTopW - cutPose) * framingS);
  return Math.min(unionWinH, Math.max(frameMinH(), h));   // 広げはしない（union が上限）。左カラムが収まる最低高（frameMinH）も割らない
}
// 窓の高さを実際に反映する: カメラの frustum は上端（framingTopW）を固定し、
// 下端だけを動かす。OS 窓のリサイズは applyCanvas 経由（左上基点）。
function applyWinHSize(h) {
  WIN_H = h;
  if (cam && framingS) {
    cam.top = WIN_H / (2 * framingS); cam.bottom = -WIN_H / (2 * framingS);
    cam.updateProjectionMatrix();
    if (camBasePos) { camBasePos.y = framingTopW - WIN_H / (2 * framingS); cam.position.y = camBasePos.y; }
  }
  applyCanvas(true);
  // fix135: メニューを開いたまま窓の高さが変わったら（全身表示での
  // ポーズ切替等）、開いた位置のまま新しい高さで収まり直す。
  // lastMenuPos / fitMenu はファイル後半の宣言なので、モジュール
  // 初期化の前半から呼ばれた場合は TDZ で例外になる。ここは
  // 「開いていなければ何もしない」が正なので try で受ける。
  try { if (lastMenuPos && menu && !menu.hidden) fitMenu(lastMenuPos.x, lastMenuPos.y); } catch { /* 初期化順序: まだメニューは開かれていない */ }
}
function applyWinH(h) { winHVal = h; if (h !== WIN_H) applyWinHSize(h); }
// [fix117-idle-begin]
// ===== fix117: 待機時だけ描画 fps を下げる（省電力）の純粋ロジック（単体テスト対象） =====
// 常時 CFG.fps（30）で回すのをやめ、「何も起きていない間」だけ
// CFG.idleFps（15）に落とす。ループは dt 駆動（上限 0.1 秒クランプ）
// なので、間引きを強めてもポーズ遷移・仕草・ポモドーロ等の速度は
// 変わらない。fps の切替は「次のフレームまでの待ち時間」が変わる
// だけで、dt の積算には触らないため、切替の瞬間にポーズや髪が
// 跳ねることもない。
// アクティブ条件（idleRawActive の st）は loop 側が実状態から作る:
//   pat      撫で中（patActiveNow）
//   near     対面中（マウス接近から CFG.faceTimeoutMs 以内）
//   gesture  仕草の実行中（gesture !== null。居眠り本体もここ）
//   poseFade ポーズ遷移中（切替から curFadeDur + 0.5 秒）
//   react    反応中（react !== null）
//   blink    瞬き中（blink.t >= 0）
//   loading  読み込み表示中（loadGate !== null）
//   gaze     視線の動作中（gazeState !== null。チラ見・長見を含む）
//   nod      頷き中（nodState !== null。長見中だけに出るが明示する）
//   exprFade ランダム表情のフェード中（exprEvent !== null）
//   startle  居眠り派生の「ガクン」（dozeAfter の startle）の最中。
//            睡眠（sleep）は静止状態なので対象にしない（ここが
//            待機扱いになるのが一番の節約どころ）
//   legTrans 脚開きの開く/戻る遷移中（保持中は静止なので対象外）
// ヒステリシス: 最後にアクティブだった時刻から IDLE_HYSTERESIS_MS
// の間はアクティブ扱いを続ける。髪のスプリングの揺れは仕草等が
// 終わった後もしばらく残るため、収まる前に落とさないための余裕
// （cloudAI 案の 1.5 秒から 3 秒へ延長した補正）。
const IDLE_HYSTERESIS_MS = 3000;
function idleRawActive(st) {
  return !!(st && (st.pat || st.near || st.gesture || st.poseFade || st.react || st.blink ||
    st.loading || st.gaze || st.nod || st.exprFade || st.startle || st.legTransition));
}
// 実際に使う fps: 省電力 OFF なら常に fps。ON なら、ヒステリシス
// 圏内（now - lastActiveAt < IDLE_HYSTERESIS_MS）は fps、それを
// 過ぎたら idleFps。lastActiveAt = -Infinity（未活動）なら idleFps。
function idleFpsValue(enabled, lastActiveAt, now, fps, idleFps) {
  if (!enabled) return fps;
  return (now - lastActiveAt < IDLE_HYSTERESIS_MS) ? fps : idleFps;
}
// [fix117-idle-end]
// fix117: 省電力の効き方（cfg.powerSave、既定 ON。プレイヤーの操作バー
// と同じ「未設定なら ON」流儀）。OFF なら従来どおり常時 CFG.fps。
function powerSaveEnabled() { return cfg.powerSave !== false; }
let lastActiveAt = -Infinity;   // fix117: 最後にアクティブだった時刻（rAF の now と同じ performance.now 系・ms）
// fix117: 実状態からアクティブ条件のスナップショットを作る。
// 時刻系が混在するので注意: pat / poseFade は t（秒系）、
// near だけ lastNear が performance.now（ms系）なので now と比べる。
function idleSnapshot(now) {
  const legAge = legOpen ? t - legOpen.t0 : -1;
  return {
    pat: patActiveNow(t),
    near: now - lastNear < CFG.faceTimeoutMs,
    gesture: gesture !== null,
    poseFade: t - lastPoseSwitch < curFadeDur + 0.5,
    react: react !== null,
    blink: blink.t >= 0,
    loading: loadGate != null,
    gaze: gazeState !== null,
    nod: nodState !== null,
    exprFade: exprEvent !== null,
    startle: !!(dozeAfter && dozeAfter.kind === 'startle'),
    legTransition: legAge >= 0 && legAge < legOpen.dur && (legAge < LEGOPEN_CFG.inS || legAge > legOpen.dur - LEGOPEN_CFG.outS),
  };
}
function loop(now) {
  requestAnimationFrame(loop);
  if (document.hidden || trayStored || autoHidden || !vrm) return;   // fix117: 描画停止の条件が間引きより優先する。fix124: トレイ収納中も止める（win.hide で document.hidden にもなるが、状態変数でも明示する）。fix134: 旧モード3の形の間の停止条件は形の廃止で削除（モード3でも描画は通常どおり）
  // fix117: 待機判定は rAF のたびに行う（間引かれるのは描画だけ）。
  // アクティブなら時刻を更新し、使う fps を決めてから従来の間引きへ。
  if (idleRawActive(idleSnapshot(now))) lastActiveAt = now;
  if (now - last < 1000 / idleFpsValue(powerSaveEnabled(), lastActiveAt, now, CFG.fps, CFG.idleFps)) return;
  const dt = Math.min((now - last) / 1000, 0.1); last = now;
  if (mixer) mixer.update(dt);                                   // まずポーズを適用
  if (handMixer) handMixer.update(dt);                           // 指はその上に重ねる
  // 配置オフセット: アクションの実効ウェイトに追従して root を上下させる
  if (root) {   // 前後ポーズのオフセット（poseRootYOffset）を自前のフェード時計でブレンドし、さらに ease で滑らかにする（fix68 のカメラピッチと同じ作法）。全身表示では頭基準配置、それ以外では空中ポーズの腰下げ（従来動作）
    const w = Math.min(1, (t - lastPoseSwitch) / curFadeDur), sm = w * w * (3 - 2 * w);
    const target = poseRootYOffset(currentPose) * sm + poseRootYOffset(prevPoseName) * (1 - sm);
    rootYVal += (target - rootYVal) * (1 - Math.exp(-dt * 4));
    if (Math.abs(target - rootYVal) < 0.0005) rootYVal = target;
    root.position.y = rootYVal;
    // fix82（項目2b）: 全身表示では窓の高さも同じ時計で追随させる。座り
    // ポーズの時だけ下端が持ち上がり、立ちポーズでは union 高さに戻る。
    // frustum 上端は固定なので、頭の位置と S は一切動かない。
    if (cam && framingS && (cfg.framing || CFG.framing) === 'full') {
      const hTarget = poseWinH(currentPose) * sm + poseWinH(prevPoseName) * (1 - sm);
      winHVal += (hTarget - winHVal) * (1 - Math.exp(-dt * 4));
      if (Math.abs(hTarget - winHVal) < 0.5) winHVal = hTarget;
      const h = Math.round(winHVal);
      if (h !== WIN_H) applyWinHSize(h);
    }
  }
  applyGesture();                                                // 仕草はさらにその上（腕・足先）
  animate(dt); vrm.update(dt);
  updatePat(t, dt);
  updateExpr(t);                                                 // fix65: 表情のランダム変化（微笑みは次フレームの updatePat で max 合成される）
  applyExpressions();                                            // fix85: 表情の最終出力はアービターが一元化する（意図値→チャンネル書き込みはここだけ）
  if (dbg.visible) drawZones();
  renderer.render(scene, cam);
  // fix79: 読み込み中表示の解除（項目6）。読み込み＋計測＋フレーミング確定の後、
  // 実際に数フレーム描画して「落ち着いた」ことを確認してからフェードで出す。
  // fix90: armed になるまでは数えない（数えるのは確定後の描画だけ。起動時と同じ）。
  if (loadGate && loadGate.armed) {
    if (--loadGate.frames <= 0) {
      loadGate = null;
      if (loadingEl) loadingEl.hidden = true;
      canvas.style.opacity = '';   // CSS の transition でフェードインする
    }
  }
}

// ===== 当たり判定（レイキャスト + ボーン近傍の判定球） =====
const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
function pick(cx, cy) {
  if (!root) return null;
  const r = canvas.getBoundingClientRect();
  if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return null;
  ndc.set((cx - r.left) / r.width * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, cam);
  return ray.intersectObject(root, true)[0] || null;
}
// 軽量ホバー判定: モデル全体へのレイキャストは重い（スキニング済みメッシュ総当たり）ので、
// マウス移動中は大きな球2つで近似する。本判定（クリック時）は従来通り pick() を使う
const _hs = new THREE.Sphere(), _hv = new THREE.Vector3();
function hoverDoll(cx, cy) {
  if (!root || !cam || !M) return false;
  const r = canvas.getBoundingClientRect();
  if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom) return false;
  ndc.set((cx - r.left) / r.width * 2 - 1, -((cy - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, cam);
  const p = k => vrm.humanoid.getRawBoneNode(k).getWorldPosition(new THREE.Vector3());
  const hp = p('head'), ip = p('hips');
  _hs.center.copy(hp).add(_hv.set(0, 0.05 * K, 0)); _hs.radius = 0.17 * K;
  if (ray.ray.intersectsSphere(_hs)) return true;
  _hs.center.copy(ip).lerp(hp, 0.45); _hs.radius = (M.hy - M.hipY) * 0.66;
  return ray.ray.intersectsSphere(_hs);
}
// ===== fix135: 当たり判定の余白（パディング） =====
// 実機報告（2026-12-09）: クリックでメニューを開く／摘まんで移動の
// 判定がシビアで、ドールの輪郭の少し外側や細い手足・足元への
// クリックがアプリをすり抜け、下のウィンドウやデスクトップの
// メニューを操作してしまうことが多い。
// 原因の特定: クリックスルー可否（computeIgnore）は hoverDoll の
// 判定球2つ（頭＋胴）だけで決まっており、手足・スカート・髪は
// 対象外だった。イベント配送時の pick() はメッシュ総当たりで
// 正確だが、細い手足や髪の隙間では外れる。
// 対策: 骨の画面投影から作る「カプセル形」（頭と腰の円＋骨同士を
// 結ぶ線分群）への距離で判定する nearDoll を新設し、拾う側の判定
// （computeIgnore / 右クリック / ドラッグ開始 / ハンドカーソル）に
// 余白を持たせる。余白はドールの実寸基準（ワールド単位）で持つ:
// 実モデル（rnn・全身・等倍）での実測では、すねの輪郭が中心線から
// 約 0.035、輪郭の 3px 外側まで拾うには最大 約 0.05 必要だった
// （README-fix135 参照）。px 換算は表示倍率で変わるため、下限
// 12px / 上限 40px でクランプする。枠と壁ゾーンは画面の備品なので
// px 基準の控えめな値（UI_PAD_PX）にする。ドールの反応そのもの
// （対面の lastNear）は従来の hoverDoll のまま変えない。
// プレイヤー矩形の中は動画側の操作領域なので、ドールが重なって
// 見える場合でも常に除外する。
const HIT_PAD_WORLD = 0.05, HIT_PAD_MIN_PX = 12, HIT_PAD_MAX_PX = 40;
const UI_PAD_PX = 10;
// 現在の表示倍率でのドール余白（px）。cam 未確定なら下限値。
function dollPadPx() {
  if (!cam) return HIT_PAD_MIN_PX;
  const r = canvas.getBoundingClientRect();
  if (!(r.height > 0)) return HIT_PAD_MIN_PX;
  const ppw = r.height / Math.max(1e-6, cam.top - cam.bottom);
  return Math.min(HIT_PAD_MAX_PX, Math.max(HIT_PAD_MIN_PX, HIT_PAD_WORLD * ppw));
}
// [fix135-hit-begin] 純粋関数（単体テスト対象）: 点と線分の距離（px）
function segDistPx(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = ax + dx * t - px, ey = ay + dy * t - py;
  return Math.hypot(ex, ey);
}
// [fix135-hit-end]
// ドールの当たり形状を画面 px で組み立てる（nearDoll と計測用）。
// 戻り値: { headC:{x,y}, headR, hipsC:{x,y}, hipsR, segs:[[ax,ay,bx,by],...] } | null
const _hb = new THREE.Vector3();
function dollHitGeom() {
  if (!root || !cam || !M || !vrm || !vrm.humanoid) return null;
  const r = canvas.getBoundingClientRect();
  if (!(r.width > 0) || !(r.height > 0)) return null;
  const ppw = r.height / Math.max(1e-6, cam.top - cam.bottom);   // 画面 px / ワールド単位（正射影なので一様）
  const proj = (v3) => {
    _hb.copy(v3).project(cam);
    return { x: r.left + (_hb.x * 0.5 + 0.5) * r.width, y: r.top + (-_hb.y * 0.5 + 0.5) * r.height };
  };
  const bone = (k) => {
    try { const n = vrm.humanoid.getRawBoneNode(k); return n ? n.getWorldPosition(new THREE.Vector3()) : null; } catch { return null; }
  };
  const head = bone('head'), hips = bone('hips');
  if (!head || !hips) return null;
  const headC = proj(head.clone().add(new THREE.Vector3(0, 0.05 * K, 0)));
  const headR = 0.17 * K * ppw;
  const hipsC = proj(hips.clone().lerp(head, 0.45));
  const hipsR = (M.hy - M.hipY) * 0.66 * ppw;
  const P = {};
  for (const k of ['neck', 'chest', 'spine',
    'leftUpperArm', 'leftLowerArm', 'leftHand', 'rightUpperArm', 'rightLowerArm', 'rightHand',
    'leftUpperLeg', 'leftLowerLeg', 'leftFoot', 'rightUpperLeg', 'rightLowerLeg', 'rightFoot']) {
    const b = bone(k); P[k] = b ? proj(b) : null;
  }
  const top = P.neck || P.chest || P.spine || hipsC;
  const seg = (a, b) => { if (a && b) segs.push([a.x, a.y, b.x, b.y]); };
  const segs = [];
  seg(top, hipsC);   // 背骨（首〜腰）
  seg(hipsC, P.leftUpperLeg); seg(P.leftUpperLeg, P.leftLowerLeg); seg(P.leftLowerLeg, P.leftFoot);
  seg(hipsC, P.rightUpperLeg); seg(P.rightUpperLeg, P.rightLowerLeg); seg(P.rightLowerLeg, P.rightFoot);
  seg(P.leftUpperArm, P.leftLowerArm); seg(P.leftLowerArm, P.leftHand);
  seg(P.rightUpperArm, P.rightLowerArm); seg(P.rightLowerArm, P.rightHand);
  return { headC, headR, hipsC, hipsR, segs, rect: r, ppw };
}
// プレイヤー矩形（窓内座標）。この中は動画側の領域なので、ドールの
// 当たり判定からは常に除外する（applyCanvas の L 字と同じ幾何）。
// fix137: ブロック配置から取る（右配置では従来値と一致）。
function playerRectWin() {
  return playerRectFor137(dollSide(), { fx: FX, skinML, fb: FB, ft: FT, videoW, videoH, dollWCur });
}
// 点 (cx, cy) がドールの当たり形状＋余白の内側か。
// padPx を省略すると実寸基準の余白（HIT_PAD_WORLD を現在の倍率で
// px 化し 12〜40px にクランプ）を使う。明示指定は計測・検証用。
// hoverDoll（反応用）とは別に、拾う側の判定専用。
function nearDoll(cx, cy, padPx) {
  const g = dollHitGeom();
  if (!g) return false;
  const r = g.rect;
  const pad = (padPx == null)
    ? Math.min(HIT_PAD_MAX_PX, Math.max(HIT_PAD_MIN_PX, HIT_PAD_WORLD * g.ppw))
    : padPx;
  if (cx < r.left - pad || cx > r.right + pad || cy < r.top - pad || cy > r.bottom + pad) return false;
  const pr = playerRectWin();
  if (cx >= pr.x0 && cx < pr.x1 && cy >= pr.y0 && cy < pr.y1) return false;   // 動画の上は常に動画側
  if (Math.hypot(cx - g.headC.x, cy - g.headC.y) <= g.headR + pad) return true;
  if (Math.hypot(cx - g.hipsC.x, cy - g.hipsC.y) <= g.hipsR + pad) return true;
  for (const s of g.segs) if (segDistPx(cx, cy, s[0], s[1], s[2], s[3]) <= pad) return true;
  return false;
}
// #frame の矩形を padPx ぶん広げた点判定（枠の縁の少し外側も拾う）。
function frameHitPad(cx, cy, padPx) {
  const el = $('#frame'); if (!el) return false;
  const r = el.getBoundingClientRect(), pad = padPx || 0;
  return cx >= r.left - pad && cx <= r.right + pad && cy >= r.top - pad && cy <= r.bottom + pad;
}
function zones() {
  const p = k => vrm.humanoid.getRawBoneNode(k).getWorldPosition(new THREE.Vector3());
  const c = p('head').add(new THREE.Vector3(0, 0.09 * K, 0));
  const dir = new THREE.Vector3(0, 0, 1).applyAxisAngle(new THREE.Vector3(0, 1, 0), curYaw);
  return [  // 優先順: 頬 > 手 > 頭
    { n: 'cheek', c: c.clone().addScaledVector(dir, 0.05 * K).add(new THREE.Vector3(0, -0.06 * K, 0)), r: 0.05 * K, col: 0xff4080 },
    { n: 'hand', c: p('leftHand'), r: 0.07 * K, col: 0x40c0ff },
    { n: 'hand', c: p('rightHand'), r: 0.07 * K, col: 0x40c0ff },
    { n: 'head', c: c.clone().add(new THREE.Vector3(0, 0.06 * K, 0)).addScaledVector(dir, -0.03 * K), r: 0.07 * K, col: 0x80ff40 }
  ];
}
function drawZones() {
  dbg.clear();
  for (const z of zones()) {
    const m = new THREE.Mesh(new THREE.SphereGeometry(z.r, 12, 8), new THREE.MeshBasicMaterial({ color: z.col, transparent: true, opacity: .35, depthTest: false }));
    m.position.copy(z.c); dbg.add(m);
  }
}

// ===== メニュー =====
const items = [
  ['動画URLを追加', () => { if (ydIsIOS()) { ydOpenIosPanel(); return; } urlboxMode = 'url'; urlInput.placeholder = 'YouTubeのURLを貼ってEnter'; urlbox.hidden = false; urlInput.value = ''; urlInput.focus(); }],
  // fix66: 表示範囲は循環式の1項目をやめ、「表示」サブメニュー内の3択（全身／
  // 上半身／顔アップ、✓付き）でワンクリックで選ぶ形にした。切替ロジックは
  // setFraming() に一本化し、二段階メニューの構築部（二段階メニューの節）で使う。
  // fix75: 以下をメニューから外した（ユーザー指示 2026-12-08）:
  //   - 再生系（再生/一時停止・次の動画・前の動画）: 宝石ボタン／タッセル／
  //     コントロールバー／プレイヤークリックで操作できるため（項目11）
  //   - 音量（25ずつ切替）: ↑/↓ キー操作へ移行したため（項目4）
  //   - 仕草のテスト用プレビュー（順番再生）: 項目8 で全て削除
  // toggle / nextV / prevV の関数自体は装飾ボタン等が使うので残してある。
  ['動画プレイヤーを再読み込み', reloadPlayer],   // fix59: プレイヤーが立ち上がらなかった時の逃げ道（B）
  // fix79: 文言を「ドールVRMを選ぶ」から「VRMを読み込む」に変更（項目4）。
  // fix95: その下にあった「VRMAを読み込む」は削除した（追加はフォルダ配置のみ）。
  // fix120: ダイアログ経由でも、成功したら表示中モデルの由来を同期する
  // （メニューの ✓／「フォルダ外」表示のため。キャンセル時は setVrm が
  // false を返すので同期しない）
  ['VRMを読み込む', async () => {
    const buf138 = await api.pickVrm();
    if (await setVrm(buf138)) {   // キャンセル時は従来どおり setVrm(null) の案内トースト
      // fix138: 保存の確定は setVrm 成功後にだけ行う（pick-vrm は選択時点
      // では書かない。フォルダ経路の model-commit と対の設計）。確定した
      // パスで手元の cfg.vrmPath も同期し、後続の save() が巻き戻さない
      // ようにする（main の cfg-set 側にも保護がある）。
      if (api.commitPicked) {
        try { const p138 = await api.commitPicked(); if (typeof p138 === 'string') cfg.vrmPath = p138; }
        catch (e) { plog('fix138 pick commit failed: ' + String((e && e.message) || e).slice(0, 120)); }
      }
      await syncModelSource();
    }
  }],
  // fix126: 自分の BOOTH ショップへの導線。配置は「設定・その他」の
  // トレイ収納／終了ペアの上（振り分けは二段階メニューの構築部）。
  ['水浸堂BOOTHを開く', () => { openBoothFromMenu(); }],
  // fix124: 終了の隣に「タスクトレイに収納」。窓とアイコンの実処理は
  // main 側で、再生の停止/再開は 'tray-state' 通知を受けた側（fix124
  // の節）が覆い停止と同じ入口で行う。
  ['タスクトレイに収納', () => { if (api.storeToTray) api.storeToTray(); }],
  ['終了', () => api.quit()]
];
const leafEls = {};   // fix66: 二段階メニューへの振り分け用に、items の葉要素をラベルで引けるよう記録しておく
for (const [label, fn] of items) {
  const d = document.createElement('div'); d.textContent = label;
  d.onclick = () => { menu.hidden = true; fn(); }; menu.appendChild(d);
  leafEls[label] = d;
}
// fix48: ドールサイズの選択肢（「終了」の上に差し込む）。ラベルは現在値のチェック付きで
// refreshDollScaleMenu() が書き換える。Ctrl+ホイールで入った 0.05 刻みの値が現在値のときは
// 選択肢のどれにもチェックが付かない（その場合はトースト表示で現在値を知らせる）。
// fix78: 「特大（1.5）」を追加して4択にした（顔アップ時に小さい、というユーザーの要望）。
const sizeMenuEls = [];
for (const [label, val] of [['小（0.85）', 0.85], ['標準（1.0）', 1.0], ['大（1.15）', 1.15], ['特大（1.5）', 1.5]]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setDollScale(val); };
  menu.insertBefore(d, menu.lastChild);
  sizeMenuEls.push({ el: d, label, val });
}
function refreshDollScaleMenu() {
  const cur = dollScaleSetting();
  for (const s of sizeMenuEls) s.el.textContent = (Math.abs(cur - s.val) < 0.001 ? '✓ ' : '　') + 'ドールサイズ: ' + s.label;
}
// fix54: 表示モードの2択（窓枠／シンプル）。cfg.viewMode に保存し、切替は即時反映する。
// 幾何の切替自体は applyFrameSkin() のシンプル分岐が担う（ドールの錨は動画右端＋従来オフセットで不変）。
// fix107: 項目名を「窓枠：ビクトリアン」「窓枠：枠なし」に書き換えた
// （ユーザー指示 2026-12-08「窓枠も分かりやすく」）。項目名自体が表示名
// になったため、従来の「表示モード: 」前置きは付けない。切替トーストも
// 同じ表示名に統一した。内部値（'frame'/'simple'）と配置・✓ の挙動は不変。
const viewModeEls = [];
for (const [label, val] of [['窓枠：ビクトリアン', 'frame'], ['窓枠：枠なし', 'simple']]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setViewMode(val); };
  menu.insertBefore(d, menu.lastChild);
  viewModeEls.push({ el: d, label, val });
}
function refreshViewModeMenu() {
  const cur = viewMode();
  for (const v of viewModeEls) v.el.textContent = (cur === v.val ? '✓ ' : '　') + v.label;
}
function setViewMode(v) {
  if (viewMode() === v) { refreshViewModeMenu(); return; }
  cfg.viewMode = v; save();
  applyFrameSkin();
  refreshViewModeMenu();
  say(v === 'simple' ? '窓枠：枠なし' : '窓枠：ビクトリアン');   // fix107: トーストも項目の表示名に統一
}
refreshViewModeMenu();
// fix108: 全体の大きさ（UIスケール）の4択。cfg.uiScale に保存し、切替は
// 即時反映する（再起動不要）。実効倍率の解決と OS 境界への反映は
// refreshFullH / applyUiScale が担い、ここは選択肢と ✓ の表示だけを持つ。
// 「自動」は現在の実効倍率を添えて出す（環境で結果が違うため）。
const uiScaleEls = [];
for (const [label, val] of [['自動', 'auto'], ['×1', 1], ['×1.5', 1.5], ['×2', 2]]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setUiScale(val); };
  menu.insertBefore(d, menu.lastChild);
  uiScaleEls.push({ el: d, label, val });
}
function refreshUiScaleMenu() {
  const cur = uiScaleSettingFor(cfg);
  for (const u of uiScaleEls) u.el.textContent = (cur === u.val ? '✓ ' : '　') + '全体の大きさ: ' + u.label + (u.val === 'auto' ? '（現在 ×' + uiScale + '）' : '');
}
async function setUiScale(v) {
  if (uiScaleSettingFor(cfg) === v) { refreshUiScaleMenu(); return; }
  cfg.uiScale = v; save();
  await refreshFullH();   // 実効倍率を再解決する（変われば applyUiScale がズームと窓サイズへ反映する）
  try { applyFraming(); } catch { /* モデル未読込時は次回のフレーミングで効く */ }
  refreshUiScaleMenu();
  say('全体の大きさ: ' + (v === 'auto' ? '自動' : '×' + v) + '（×' + uiScale + ' で表示中）');
}
refreshUiScaleMenu();
// fix75: モデル種別（箱入り）の手動上書きメニューは廃止した（ユーザー指示
// 2026-12-08）。fix92: 自動判定と専用モード自体も削除した（上の fix92 注記）。
// fix64→79: モデル全高の表示行は fix79（項目2）でメニューから削除した
// （ユーザー指示 2026-12-08）。切り分け用の実測記録は setVrm 末尾の
// plog('model info: ...') として pointer.log に残してある。
// fix116: ポーズのグループ選択。poses/ のサブフォルダがそのまま項目に
// なる（フォルダ名＝表示名、✓ 単一選択）。フォルダ構成はアプリ外
// （エクスプローラ）で変わるため、項目は走査のたびに動的に組み直す
// （fix94 のリスト項目と同じ流儀）。空フォルダは「（ポーズなし）」の
// グレーアウトで出す（fix104 のカテゴリと同じ扱い）。選択中グループが
// 消えた/空になった/改名された場合は、中身のある最初のグループへ
// 自動で戻し、表示中ポーズがそのグループのものなら選び直す。
// これは fix82〜115 の「スタイル選択（カテゴリ4項目＋リスト項目）」の
// 置き換え。切替時の流儀は引き継ぐ:
//   (a) 明示的なグループ切替はポーズ固定を解除して即時反映する（fix79）
//   (b) 現在の表示範囲でそのグループのポーズが使えず、全身でなら
//       使える場合は、表示範囲ごと全身へ切り替える（fix79/94）
const poseGroupEls = [];
function refreshPoseGroupMenu() {
  const cur = poseGroup();
  for (const e of poseGroupEls) {
    if (e.empty) {
      e.el.classList.add('menu-disabled');   // ポーズが無いグループ: 表示だけして選べない
      e.el.textContent = '　' + e.name + '（ポーズなし）';
    } else {
      e.el.classList.remove('menu-disabled');
      e.el.textContent = (cur === e.name ? '✓ ' : '　') + e.name;
    }
  }
}
// poses/ の走査し直し（起動時とメニューを開くたび）。選択の検証と
// 項目の組み直しをここに一元化した（fix94 の refreshPoseListMenu と
// fix104 の refreshBuiltinCatMenu の統合）。
async function refreshPoseGroupScan() {
  if (!window.api || !api.listPoses) return;
  let scan = null;
  try { scan = normalizeGroupScan(await api.listPoses()); } catch { return; }
  poseScan = scan;
  const cur = poseGroup();
  if (!groupAvailableFrom(scan, cur)) {
    const fallback = firstAvailableGroup(scan);
    if (fallback && fallback !== cur) {
      cfg.poseGroup = fallback; save();
      plog('pose group selection cleared (folder gone/empty/renamed): ' + cur + ' -> ' + fallback);
      if (vrm && currentPose && poseGroupOf[currentPose] === cur) {
        const p = pickInitialPose();
        if (p && p !== currentPose) playPose(p, 0.6);
      }
    }
  }
  for (const e of poseGroupEls) e.el.remove();
  poseGroupEls.length = 0;
  for (const g of scan.groups) {
    const d = document.createElement('div');
    const name = g.name, empty = !g.files.length;
    d.onclick = () => { if (d.classList.contains('menu-disabled')) return; menu.hidden = true; setPoseGroup(name); };
    subPose.insertBefore(d, poseLockEl);
    poseGroupEls.push({ el: d, name, empty });
  }
  refreshPoseGroupMenu();
}
function setPoseGroup(name) {
  if (poseGroup() === name) { refreshPoseGroupMenu(); return; }
  cfg.poseGroup = name; save();
  refreshPoseGroupMenu();
  const label = '「' + name + '」';
  const wasLocked = poseLock;
  if (poseLock) { poseLock = false; refreshPoseLockMenu(); }
  plog('pose group -> ' + name + ' framing=' + (cfg.framing || CFG.framing) + ' wasLock=' + wasLocked + ' sits=' + sitPoseIds.size + ' current=' + (currentPose || '-'));
  const lockNote = wasLocked ? '（ポーズ固定は解除しました）' : '';
  if (!vrm) { say('ポーズ: ' + label + lockNote); return; }
  const full = (cfg.framing || CFG.framing) === 'full';
  // 現在の表示範囲のプールにそのグループのポーズが無く、全身でなら
  // ある場合（座りだけのグループ×顔アップ等）は、全身へ切り替えて
  // から選ぶ（fix79 の「選んでも無言で何も起きない」経路の排除）。
  const here = filterPoolByGroup(posePools[full ? 'full' : poolName(false)] || [], poseGroupOf, name);
  if (!here.length && !full && filterPoolByGroup(posePools.full, poseGroupOf, name).length) {
    say('ポーズ: ' + label + '（全身表示に切り替えてグループのポーズにします）' + lockNote, 4000);
    setFraming('full');
    return;
  }
  say('ポーズ: ' + label + lockNote);
  if (full && ensureGroupSit(0.6)) return;   // 座りだけのグループ＋全身なら即座に座りへ
  if (!(currentPose && poseGroupOf[currentPose] === name)) {
    const p = pickPoseSmart(full ? 'full' : poolName(false));   // 選択中グループのポーズでなければ選び直す（候補には直下プールも含まれる）
    if (p && p !== currentPose) playPose(p, 0.6);
  }
}
refreshPoseGroupMenu();
// fix75: ポーズ固定のトグル（項目12）。セッション内のみ（poseLock は cfg に
// 保存しない）。モデルを切り替えると setVrm が解除する。
const poseLockEl = document.createElement('div');
poseLockEl.onclick = () => { menu.hidden = true; setPoseLock(!poseLock); };
menu.insertBefore(poseLockEl, menu.lastChild);
function refreshPoseLockMenu() { poseLockEl.textContent = (poseLock ? '✓ ' : '　') + 'ポーズを固定'; }
function setPoseLock(v) {
  poseLock = !!v;
  refreshPoseLockMenu();
  say('ポーズ固定: ' + (poseLock ? 'ON（今のポーズのままにします）' : 'OFF'));
}
refreshPoseLockMenu();
// fix49→fix113: 常駐の実用項目（「設定・その他」へ後段で差し込む）。
// - 前面モード: fix113 で3択化（従来の「自動で隠れる」ON/OFF トグルを置き換え）。
// - ログイン時に起動: 実状態は main (app.getLoginItemSettings) が正本。起動時に読み直してチェックへ反映。
// fix113: 前面モードの3択（✓ 単一選択、cfg.frontMode に保存）。
//   front  = 常に最前面（沈まない）
//   behind = 全画面では裏に沈む（沈んで3分で動画が止まる。モード2）
//   video  = 普通のウィンドウ（他のアプリが前面の間は最前面を手放す。
//            fix134 で「動画だけの形」から作り替えた。モード3）
// 旧 cfg.autoHide は移行判定（frontModeFor）と main の起動時読み取り用に
// setFrontMode が同期して持ち続ける（autoHide = frontMode !== 'front'）。
const frontModeEls = [];
for (const [label, val] of [['常に最前面', 'front'], ['全画面では裏に沈む', 'behind'], ['普通のウィンドウ', 'video']]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setFrontMode(val); };
  menu.insertBefore(d, menu.lastChild);
  frontModeEls.push({ el: d, label, val });
}
// fix109→fix113: 赤字の注記行（情報行・クリック不可）。モードごとに
// 「このアプリがどう振る舞うか」を一行で明示する。モード2では「隠れて
// いる間は動画が止まる」ことがここで分かるようにする（ユーザー指示
// 2026-12-08）。fix125: モード1の文言は「強制前面」に短縮した
// （「アプリです」は意味合いが違うというユーザー指摘 2026-12-09）。
const frontNoteEl = document.createElement('div');
frontNoteEl.className = 'menu-note';
menu.insertBefore(frontNoteEl, menu.lastChild);
const FRONT_MODE_NOTES = {
  front: '強制前面',
  behind: '裏に沈んで3分たつと動画は一時停止します（戻ると自動で再開）',
  video: '他のアプリが前面の間は最前面を手放します（重なった部分だけ隠れます）'
};
const FRONT_MODE_TOASTS = {
  front: '前面モード: 常に最前面（隠れません）',
  behind: '前面モード: 全画面では裏に沈みます（3分で動画が止まります）',
  video: '前面モード: 普通のウィンドウ（他のアプリが前面の間は最前面を手放します）'
};
function frontMode() { return frontModeFor(cfg); }
// fix50: 監視状態を main と共有する。監視が要るモードなのに「部品が無い/
// エラーで無効」なら、注記に状態を足し、トーストでも一度知らせる
// （選んでも何も起きない、を防ぐ）。
let ahStatus = null, ahWarned = false;
function refreshFrontModeMenu() {
  const cur = frontMode();
  for (const it of frontModeEls) it.el.textContent = (cur === it.val ? '✓ ' : '　') + it.label;
  let note = FRONT_MODE_NOTES[cur];
  // fix109: ユーザー指示で「（監視中）」の状態表示は置かない。無効な
  // 場合の注意表示だけは注記の末尾に足す。
  if (cur !== 'front' && ahStatus) {
    if (ahStatus.state === 'missing') note += '（監視部品が無いため無効）';
    else if (ahStatus.state === 'error') note += '（監視エラーで無効）';
  }
  frontNoteEl.textContent = note;
}
function setFrontMode(v) {
  if (frontMode() === v) { refreshFrontModeMenu(); return; }
  cfg.frontMode = v;
  cfg.autoHide = v !== 'front';   // 旧フィールドの同期（移行判定と main の起動時読み取り用）
  if (v !== 'front') ahWarned = false;   // fix50: 有効化し直したら、無効な場合はもう一度知らせる
  save(); refreshFrontModeMenu();
  if (api.setFrontMode) api.setFrontMode(v);
  if (v !== 'front' && api.getAutoHideStatus) api.getAutoHideStatus().then(applyAhStatus).catch(() => {});
  say(FRONT_MODE_TOASTS[v]);
}
function applyAhStatus(s) {
  if (!s) return;
  ahStatus = s; refreshFrontModeMenu();
  const bad = s.state === 'missing' || s.state === 'error';
  if (frontMode() !== 'front' && bad && !ahWarned) {
    ahWarned = true;
    if (s.state === 'missing') say('前面モードの監視は無効です: 監視部品 koffi を読み込めませんでした。C:\\madobe で npm install を一度実行してください', 12000);
    else say('前面モードの監視はエラーで無効です: ' + (s.detail || '監視に失敗しました') + '（詳細は autohide.log）', 12000);
  }
  if (s.state === 'watching') ahWarned = false;   // 回復したら、次に壊れた時にまた知らせる
}
refreshFrontModeMenu();
let loginItem = false;
const loginEl = document.createElement('div');
loginEl.onclick = () => {
  menu.hidden = true;
  loginItem = !loginItem;
  if (api.setLoginItem) api.setLoginItem(loginItem);
  refreshLoginMenu();
  say('ログイン時に起動: ' + (loginItem ? 'ON' : 'OFF'));
};
menu.insertBefore(loginEl, menu.lastChild);
function refreshLoginMenu() { loginEl.textContent = (loginItem ? '✓ ' : '　') + 'ログイン時に起動'; }
refreshLoginMenu();

// [fix53-pure-begin]
// ===== fix53: 時計まわりの純粋ロジック（時刻は引数で受ける。DOM/プレイヤーには触らない。単体テスト対象） =====
const POMO_WORK_MS = 25 * 60 * 1000, POMO_BREAK_MS = 5 * 60 * 1000;   // 作業25分→休憩5分（固定。分数変更UIは作らない）
function pomoCreate(now) { return { phase: 'work', until: now + POMO_WORK_MS }; }
function pomoTick(st, now) {   // 期限を過ぎていたら1段階だけ遷移させる（長く放置しても一気に進めない）
  if (!st || now < st.until) return { st, event: null };
  return st.phase === 'work'
    ? { st: { phase: 'break', until: now + POMO_BREAK_MS }, event: 'toBreak' }
    : { st: { phase: 'work', until: now + POMO_WORK_MS }, event: 'toWork' };
}
function pomoRemainLabel(st, now) {
  if (!st) return '';
  const s = Math.max(0, Math.ceil((st.until - now) / 1000));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
function chimeKey(d) { return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate() + ' ' + d.getHours(); }
function chimeTick(lastKey, d) { return (d.getMinutes() === 0 && chimeKey(d) !== lastKey) ? chimeKey(d) : null; }   // 正時ちょうど（その時になった最初の判定）だけ・同じ時には二度鳴らさない
// fix75: HH:MM アラーム（alarmTick / normalizeAlarmTime）は相対タイマーへの
// 置き換え（項目9）に伴い削除した。タイマーの純粋関数は [fix75-pure] 側にある。
// [fix53-pure-end]

// ===== fix53→75: ポモドーロ / 時報 / タイマー（本体。静けさ原則: 合図はドールの仕草＋任意の小さい音＋発火時の小さいトーストだけ。OS通知は使わない） =====
// fix75: アラーム（HH:MM の時刻指定）は「3分後」のような相対タイマーに置き換えた。
let pomoState = null, chimeLastKey = null, urlboxMode = 'url';
let timerState = null;   // fix75: 相対タイマー { until, minutes }。ポモドーロと同じくセッション内のみ（cfg には保存しない）
function dollSignal() {   // 小さな合図: 笑顔＋頭の小さな反応（頭なでで笑う仕組みをそのまま流用する）
  if (vrm && vrm.expressionManager && !smileName) smileName = ['happy', 'joy', 'fun'].find(n => vrm.expressionManager.getExpression(n)) || null;
  smileUntil = t + 2.5;
  react = { type: 'head', t: 0 };
}
let audioCtx = null;
function playChime() {   // 合図音（cfg.signalSound が ON の時だけ）: WebAudio のオルゴール風2音。音声ファイルは持たない
  if (!cfg.signalSound) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    const t0 = audioCtx.currentTime + 0.03;
    const note = (freq, at, dur, vol) => {
      const g = audioCtx.createGain();
      g.gain.setValueAtTime(0, at);
      g.gain.linearRampToValueAtTime(vol, at + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
      g.connect(audioCtx.destination);
      for (const [mul, v] of [[1, 1], [3, 0.22]]) {   // 倍音を薄く重ねてオルゴールらしく
        const o = audioCtx.createOscillator(), og = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = freq * mul; og.gain.value = v;
        o.connect(og); og.connect(g); o.start(at); o.stop(at + dur + 0.05);
      }
    };
    note(1318.51, t0, 1.1, 0.05);          // E6
    note(1046.50, t0 + 0.22, 1.3, 0.036);  // C6
  } catch { /* 音が出せなくても仕草の合図は行う */ }
}
function onPomoEvent(ev) {   // ポモドーロの遷移時に一度だけ操作する。それ以外はユーザーの手動操作に干渉しない
  // 前提（ユーザー訂正 2026-12-08）: このアプリは作業BGMを流すためのもの。作業中は動画を再生し続け、
  // 休憩に入った時だけ一時停止して、静けさで休憩を分からせる。
  if (ev === 'toBreak') { clearCoverResumePending('pomo break'); if (player && player.pauseVideo) player.pauseVideo(); }      // 休憩: 動画を止めて合図。fix114: 休憩の停止が優先するので覆い再開ペンディングも解く
  else if (ev === 'toWork') { if (player && player.playVideo) player.playVideo(); }      // 作業に戻る: BGM の再生を再開して合図
  dollSignal(); playChime(); refreshPomoMenu(); updatePomoVisual();
}
// fix75: ポモドーロの視覚タイマー。動作中だけ、枠の下（動画の右下端
// 寄せ）にプログレスバー＋残り時刻を出す。位置は layout() が決める。
// 止まっている時は要素ごと隠す。プレイヤー矩形には重ならない
// （DOM の配置で枠の外）。
// fix79（項目1）: 実機で「バーが小さく、ビクトリアンでは枠（金/セージ）と
// 同化して見えない」との報告を受け、数値は CSS で約2倍（22px）、バーは
// 8px に太くし、色は枠と同化しない蛍光ピンク（作業）／明るい水色（休憩）に
// 変えた。点滅はしない。
const pomoTimerEl = $('#pomotimer'), pomoFillEl = $('#pomofill'), pomoTextEl = $('#pomotext');
const POMO_COLORS = { work: '#ff4fd8', break: '#2fd8ff' };   // fix79: 蛍光ピンク（作業）／明るい水色（休憩）
function updatePomoVisual() {
  if (!pomoTimerEl) return;
  if (!pomoState) { pomoTimerEl.hidden = true; return; }
  const now = Date.now();
  const total = pomoState.phase === 'work' ? POMO_WORK_MS : POMO_BREAK_MS;
  const remain = Math.max(0, pomoState.until - now);
  pomoTimerEl.hidden = false;
  pomoTextEl.textContent = (pomoState.phase === 'work' ? '作業 ' : '休憩 ') + pomoRemainLabel(pomoState, now);
  pomoFillEl.style.width = Math.min(100, remain / total * 100) + '%';
  pomoFillEl.style.background = pomoState.phase === 'work' ? POMO_COLORS.work : POMO_COLORS.break;
}
setInterval(() => {   // 時計の見張り（0.5秒間隔。描画ループが止まっている間も時刻判定は進める）
  const now = Date.now(), d = new Date(now);
  if (pomoState) { const r = pomoTick(pomoState, now); if (r.event) { pomoState = r.st; onPomoEvent(r.event); } }
  updatePomoVisual();   // fix75: 視覚タイマーの残り表示を追随させる（ポモドーロが無ければ隠れたまま）
  if (cfg.chime) { const k = chimeTick(chimeLastKey, d); if (k) { chimeLastKey = k; dollSignal(); playChime(); } }
  if (timerState) {   // fix75: 相対タイマー。発火したら合図して自動で止める（繰り返しは作らない）
    if (timerFired(timerState, now)) {
      const min = timerState.minutes;
      timerState = null; refreshTimerMenu();
      dollSignal(); playChime(); say('タイマー: ' + min + '分が経ちました', 6000);
    } else refreshTimerMenu();   // メニューの残り時間表示を追随させる
  }
}, 500);
// --- メニュー項目（「終了」の上に差し込む） ---
const pomoEl = document.createElement('div');
pomoEl.onclick = () => {
  menu.hidden = true;
  if (pomoState) {   // 停止したら通常状態に戻す（休憩に伴う一時停止中なら再生を再開する）
    const wasBreak = pomoState.phase === 'break'; pomoState = null;
    if (wasBreak && player && player.playVideo) player.playVideo();
    say('ポモドーロを停止しました');
  } else {   // 作業＝BGM を流す時間。止まっていたら再生を始める。ドールは通常どおり静かに佇む
    pomoState = pomoCreate(Date.now());
    if (player && player.playVideo) player.playVideo();
    say('ポモドーロ開始（作業25分／休憩5分）');
  }
  refreshPomoMenu(); updatePomoVisual();
};
menu.insertBefore(pomoEl, menu.lastChild);
function refreshPomoMenu() {
  pomoEl.textContent = pomoState
    ? 'ポモドーロ停止（' + (pomoState.phase === 'work' ? '作業' : '休憩') + ' ' + pomoRemainLabel(pomoState, Date.now()) + '）'
    : 'ポモドーロ開始（作業25分／休憩5分）';
}
refreshPomoMenu();
const chimeEl = document.createElement('div');
chimeEl.onclick = () => { menu.hidden = true; cfg.chime = !cfg.chime; save(); refreshChimeMenu(); say('時報: ' + (cfg.chime ? 'ON' : 'OFF')); };
menu.insertBefore(chimeEl, menu.lastChild);
function refreshChimeMenu() { chimeEl.textContent = (cfg.chime ? '✓ ' : '　') + '時報（毎正時に小さく合図）'; }
refreshChimeMenu();
// fix75: 相対タイマー（旧アラームの置き換え）。1項目で「設定」と「停止」を
// 兼ねる（ポモドーロと同じ流儀）。未設定なら入力ボックスで分数を受けて開始し、
// 動作中は残り時間を表示して、クリックでキャンセルできる。発火時の合図は
// 旧アラームと同じ（ドールの合図＋任意の合図音＋トースト）で、発火後は
// 自動で止まる。旧来の cfg.alarmTime / cfg.alarmOn はもう使わない（移行不要）。
const timerEl = document.createElement('div');
timerEl.onclick = () => {
  menu.hidden = true;
  if (timerState) {   // 動作中ならキャンセル
    timerState = null; refreshTimerMenu();
    say('タイマーを止めました');
    return;
  }
  urlboxMode = 'timer';   // 入力は URL 用ボックスを流用する（urlboxMode で Enter の行き先を切り替える）
  urlInput.placeholder = '何分後に知らせますか？（分。例: 3）';
  urlbox.hidden = false; urlInput.value = ''; urlInput.focus();
};
menu.insertBefore(timerEl, menu.lastChild);
function refreshTimerMenu() {
  timerEl.textContent = timerState
    ? 'タイマー停止（残り ' + pomoRemainLabel(timerState, Date.now()) + '）'
    : 'タイマーを設定（分）';
}
refreshTimerMenu();
function setTimerMinutes(v) {   // 分を受け付けたら、そのまま開始する
  const min = parseTimerMinutes(v);
  if (min == null) return say('分は数字で入力してください（例: 3、0.5）', 5000);
  timerState = timerCreate(Date.now(), min);
  refreshTimerMenu();
  say('タイマー: ' + min + '分後に知らせます', 4000);
}
const sigSoundEl = document.createElement('div');
sigSoundEl.onclick = () => { menu.hidden = true; cfg.signalSound = !cfg.signalSound; save(); refreshSigSoundMenu(); say('合図音: ' + (cfg.signalSound ? 'ON' : 'OFF')); if (cfg.signalSound) playChime(); };
menu.insertBefore(sigSoundEl, menu.lastChild);
function refreshSigSoundMenu() { sigSoundEl.textContent = (cfg.signalSound ? '✓ ' : '　') + '合図音（ポモドーロ/時報/タイマー）'; }
refreshSigSoundMenu();
// ドールサイズの単一の変更経路（メニュー・ホイール共用）。値は 0.70〜1.50 を 0.05 刻みに丸めて
// cfg.dollScale に集約し、保存して即 applyFraming し直す。モード/ポーズ切替では触らないので倍率は保持される。
function setDollScale(v) {
  const nv = Math.round(Math.min(DOLL_SCALE_MAX, Math.max(DOLL_SCALE_MIN, v)) * 20) / 20;
  cfg.dollScale = nv; save();
  refreshDollScaleMenu();
  applyFraming();   // モデル未読込時は M が無く早期 return するだけ
  const eff = effectiveDollScale(cfg.framing || CFG.framing);
  say('ドールサイズ ' + nv.toFixed(2) + (eff < nv - 0.001 ? '（画面に収まるよう ' + eff.toFixed(2) + ' で表示中）' : ''));
}
refreshDollScaleMenu();
// ===== fix66: 二段階メニュー（サブメニュー化） =====
// 右クリックメニューが長くなってきたため、カテゴリごとの二段階にした
// （ユーザー指示 2026-12-08）。トップレベルに残すのは再生まわりの素通し項目と
// カテゴリ親（▸）だけ。親にホバー（またはクリック）で横にサブメニューが開き、
// 葉項目は従来どおりクリックで実行してメニューごと閉じる。
// 既存の葉要素（この節より前に作られた全項目）は、ここで appendChild で
// カテゴリのサブメニューへ引っ越すだけ（onclick や refresh 系は要素に紐付いて
// いるので、そのまま追随する）。漏れ・重複が無いことは静的検証で確認する。
function setFraming(mode) {   // 表示範囲の単一の変更経路（旧「表示範囲を切り替え」の中身）
  if ((cfg.framing || CFG.framing) === mode) { refreshFramingMenu(); return; }
  cfg.framing = mode; save();
  const done = () => { applyFraming(); if (!poseLock && !ensureGroupSit(0.6)) playPose(pickPoseSmart(poolName(false)), 0.6); const eff = effectiveDollScale(cfg.framing); say('表示範囲: ' + ({ face: '顔アップ', upper: '上半身', full: '全身' })[cfg.framing] + (eff < dollScaleSetting() * modelScaleSetting() - 0.001 ? '（画面に収まるよう ' + eff.toFixed(2) + ' で表示中）' : '')); };   // fix62: プールは非対面側で固定（接近で体は回らない）。fix64: 全身に切り替えた時は座りデフォルトを優先。fix75: ポーズ固定中は表示範囲を変えてもポーズは変えない（固定が優先）。fix87: 実効倍率がクランプされている時は setDollScale と同じ文言で注記する
  if (mode === 'full') refreshFullH().then(done); else done();
  refreshFramingMenu();
}
let openSubEl = null;
function closeSubs() { for (const s of menu.querySelectorAll('.sub')) s.hidden = true; openSubEl = null; hideModelFly(); }   // fix125: サブメニューが閉じる時はモデル情報フライアウトも閉じる（hideModelFly は後段の宣言。呼ばれるのは実行時だけ）
function closeSub(parent) {   // fix101: その親のサブ（と内側のサブ）だけを閉じる
  const sub = parent.querySelector(':scope > .sub');
  if (!sub) return;
  sub.hidden = true;
  for (const s of sub.querySelectorAll('.sub')) s.hidden = true;
  if (openSubEl === sub || sub.contains(openSubEl)) openSubEl = null;
}
function openSub(parent) {
  const sub = parent.querySelector(':scope > .sub');
  if (!sub || openSubEl === sub) return;
  // fix101: 開く対象の祖先にあたる .sub は閉じない（当時の3階層対応）。
  // fix102 で最大2階層に戻ったため祖先は存在しないが、この判定は
  // 2階層でも従来どおりの動きになるので仕組みはそのまま残す。
  for (const s of menu.querySelectorAll('.sub')) {
    if (s !== sub && !s.contains(parent)) s.hidden = true;
  }
  sub.hidden = false; openSubEl = sub;
  // fix114: 高さのキャップ。窓より高いサブメニューは、ずらし切れずに
  // 下端で見切れて下の項目に届かなかった（顔アップ等の低い窓で顕著。
  // 実機報告 2026-12-09）。窓内に capped して内スクロール（CSS の
  // overflow-y: auto）にし、下のクランプは capped 後の実高で効かせる。
  // 開くたびにスクロール位置は先頭へ戻す。
  sub.style.maxHeight = Math.max(80, WIN_H - 8) + 'px';
  sub.scrollTop = 0;
  // 縦位置のクランプ: サブメニューが窓の下端からはみ出す場合は上へずらす
  // （仕草サブメニューのように長いもの用）。窓の上端より上にも出さない。
  // fix101: 親の縦位置は階層に依らず実測（getBoundingClientRect）で取る
  // （従来の menu.offsetTop + parent.offsetTop は2階層目までしか正しくない）。
  const base = parent.getBoundingClientRect().top;
  let top = -5;
  if (base + top + sub.offsetHeight > WIN_H - 4) top = Math.max(4 - base, WIN_H - 4 - sub.offsetHeight - base);
  sub.style.top = top + 'px';
}
function makeSubmenu(label, container) {   // fix101: container を渡すと、その .sub の中にもう1階層の親を作れる
  const parent = document.createElement('div');
  parent.className = 'has-sub';
  parent.textContent = label;
  const sub = document.createElement('section');
  sub.className = 'sub'; sub.hidden = true;
  parent.appendChild(sub);
  parent.addEventListener('mouseenter', () => openSub(parent));
  parent.addEventListener('click', e => { if (e.target === parent) { sub.hidden ? openSub(parent) : closeSub(parent); } });   // 葉のクリックは対象外（target が葉になる）
  (container || menu).appendChild(parent);
  return sub;
}
// fix75: メニュー全体からポインターが外れたら、一般的なメニューの挙動に
// 合わせてメニューごと閉じる（従来はサブメニューを閉じるだけだった）。
// サブメニュー（.sub）は #menu の子要素なので、親→サブへの移動では
// mouseleave は発火せず、メニュー全体が1つのホバー領域として扱える。
// fix115: 離脱して即閉じると、長いサブメニュー（fix114 で窓内 capped＋
// 内スクロール化）をホイールで送っている最中に、ポインターが少しでも
// 枠外へ滑っただけで消えてしまいスクロールしにくかった（実機感想
// 2026-12-09）。離脱から MENU_CLOSE_GRACE_MS の猶予を置き、猶予内に
// ポインターが戻れば（mouseenter）閉じない。猶予が過ぎれば従来どおり
// 必ず閉じる（開きっぱなしにはしない）。スクロール可能なサブの上に
// ポインターがある間は子要素扱いで mouseleave 自体が発火しないので、
// ホバー中は閉じない。メニュー外クリックや葉クリックでの閉じ方は不変。
const MENU_CLOSE_GRACE_MS = 800;
let menuHover = false, menuCloseTimer = null;
function cancelMenuClose() { if (menuCloseTimer) { clearTimeout(menuCloseTimer); menuCloseTimer = null; } }
menu.addEventListener('mouseenter', () => { menuHover = true; cancelMenuClose(); });
menu.addEventListener('mouseleave', () => {
  menuHover = false;
  cancelMenuClose();
  menuCloseTimer = setTimeout(() => {
    menuCloseTimer = null;
    if (!menuHover && !menu.hidden) { closeSubs(); menu.hidden = true; }
  }, MENU_CLOSE_GRACE_MS);
});
const subVideo = makeSubmenu('動画');   // fix71→fix98: 再生操作系（URL追加／ループ／操作バー／クリップボード検知／プールを空にする／プレイヤー再読み込み）をここへ集める
// fix102: お気に入りは「⭐プレイリスト」「⭐動画」の2カテゴリをトップ
// レベル（「動画」の次）に置く（ユーザー指示 2026-12-08「三層は良くない。
// メニュー一層目に作りたい」）。fix98 の「お気に入り」集約と fix101 の
// 3階層化（お気に入り→プレイリスト／動画リスト）は廃止し、最大2階層に
// 戻した。葉要素はプレイリスト側が fix71 の節、動画側が fix102 の節で
// 各々の .sub へ appendChild される。
const subFavPlaylists = makeSubmenu('⭐プレイリスト');
const subFavVideos = makeSubmenu('⭐動画');
const subDisplay = makeSubmenu('表示');
const subPose = makeSubmenu('ポーズ');
const subModel = makeSubmenu('モデル');   // fix120: VRM のフォルダ一覧（中身は refreshModelScan が組み直す）
const subGesture = makeSubmenu('仕草');
const subClock = makeSubmenu('時計');
const subSettings = makeSubmenu('設定・その他');
// fix98: 再生操作系の葉「動画URLを追加」（従来はトップレベル直置き）を
// 「動画」の先頭へ寄せる。appendChild は既存要素の移動になる。
subVideo.appendChild(leafEls['動画URLを追加']);
// --- 動画（fix71）: ループモード／プレイヤーの操作バー／クリップボード検知 ---
// （名前付きプレイリスト枠は fix98 で「お気に入り」カテゴリへ移動した）
// ループの3択（✓付き、cfg.loopMode に保存）。反映は setLoopMode → applySetLoop と
// onVideoEnded が担う（プレイリストループはプレイヤーの setLoop、1曲は終了時に
// 先頭へ戻す、手動リストのリストループは go() の循環）。
const loopEls = [];
for (const [label, val] of [['なし', 'off'], ['1曲ループ', 'one'], ['プレイリストループ', 'list']]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setLoopMode(val); };
  subVideo.appendChild(d);
  loopEls.push({ el: d, label, val });
}
function refreshLoopMenu() {
  const cur = loopMode();
  for (const l of loopEls) l.el.textContent = (cur === l.val ? '✓ ' : '　') + 'ループ: ' + l.label;
}
function setLoopMode(v) {
  if (loopMode() === v) { refreshLoopMenu(); return; }
  cfg.loopMode = v; save();
  refreshLoopMenu();
  applySetLoop();
  say('ループ: ' + ({ off: 'なし', one: '1曲ループ', list: 'プレイリストループ' })[v]);
}
refreshLoopMenu();
// fix72: プレイヤーの操作バー（YouTube 標準のシークバー・再生ボタン等）の
// 表示／非表示（cfg.playerControls に保存、既定は表示）。
// playerVars.controls はプレイヤー生成時にしか効かないため、切替時は
// reloadPlayer() で作り直す。復帰は onReady 側の既存経路が担う
// （プレイリストは startPlaylist() がレジューム位置から、単独動画は
// 生成時 videoId = cfg.videos[cfg.index] から再開する）。
// fix101: 当初は「表示／非表示」の2項目（✓付き）だったが、二択を2項目に
// 分けるのは冗長というユーザー指示（2026-12-08）で、✓の有無で状態が
// 分かる単一のトグル項目に統一した。cfg の持ち方は従来どおり。
const pcEl = document.createElement('div');
pcEl.onclick = () => { menu.hidden = true; setPlayerControls(!(playerControlsValue(cfg) === 1)); };
subVideo.appendChild(pcEl);
function refreshPlayerControlsMenu() {
  pcEl.textContent = (playerControlsValue(cfg) === 1 ? '✓ ' : '　') + 'プレイヤーの操作バー';
}
function setPlayerControls(v) {
  if ((playerControlsValue(cfg) === 1) === v) { refreshPlayerControlsMenu(); return; }
  cfg.playerControls = v; save();
  refreshPlayerControlsMenu();
  reloadPlayer();   // 作り直しの告知トーストは reloadPlayer 側が出す
}
refreshPlayerControlsMenu();
// fix106: 単発動画の続きから再生（cfg.videoResumeEnabled に保存、既定は
// ON）。プレイヤーの操作バーと同じ単一 ✓ トグルの流儀。OFF の間は位置の
// 保存も復元もしない（fix106 純粋ブロック／実行時節を参照）。プレイヤーの
// 作り直しは不要なので、トグルは即座に効く。
const vrEl = document.createElement('div');
vrEl.onclick = () => { menu.hidden = true; setVideoResumeEnabled(!videoResumeEnabledValue(cfg)); };
subVideo.appendChild(vrEl);
function refreshVideoResumeMenu() {
  vrEl.textContent = (videoResumeEnabledValue(cfg) ? '✓ ' : '　') + '続きから再生';
}
function setVideoResumeEnabled(v) {
  if (videoResumeEnabledValue(cfg) === v) { refreshVideoResumeMenu(); return; }
  cfg.videoResumeEnabled = v; save();
  refreshVideoResumeMenu();
  if (!v) pendingResume = null;   // OFF にしたら復元待ちも取り消す
  say('続きから再生: ' + (v ? 'ON' : 'OFF'));
}
refreshVideoResumeMenu();
// fix102: お気に入り行（ラベル＋右端の ✕）の共通構築。ラベル部分の
// クリックは行の onclick（再生・読み込み）になり、✕ のクリックは
// stopPropagation で行側へは伝わらない。✕ は2段階（1回目で「削除？」
// 表示に変わり、2回目で実行）で、確認状態は呼び出し側が armedIndex で
// 持ち、refresh のたびに組み直す（fix96 のプール空と同じ作法。
// メニューを開き直すと showMenu 側で確認状態は解除される）。
function favRow(labelText, onPlay, onDelete, armed) {
  const d = document.createElement('div');
  const label = document.createElement('span');
  label.textContent = labelText;
  d.appendChild(label);
  d.onclick = () => { menu.hidden = true; onPlay(); };
  if (onDelete) {
    const x = document.createElement('span');
    x.textContent = armed ? '削除？' : '✕';
    x.style.float = 'right';
    x.style.marginLeft = '14px';
    x.style.padding = '0 2px';
    if (armed) x.style.color = '#ff9a8a';
    x.onclick = e => { e.stopPropagation(); onDelete(); };
    d.appendChild(x);
  }
  return d;
}
// 名前付きプレイリスト枠（最大8枠、cfg.playlistSlots = [{name, list} | null]）。
// 空き枠はクリックで登録フロー（URL → 名前の2段入力、urlbox を流用）、
// 埋まった枠はラベルクリックで読み込み、削除は行右端の ✕（2段階）。
// fix98: 枠数は 5 → 8 に拡張（ユーザー要望 2026-12-08）。playlistSlots()
// が SLOT_MAX 個に正規化して読むため、旧データ（5枠分）はそのまま
// 読み込め、6〜8枠目は空き枠として現れる。保存形式は従来どおり。
// fix102: 配置はトップレベルの「⭐プレイリスト」。従来の「枠を空ける」
// 専用行は廃止し、⭐動画と同じ ✕ 方式に統一した。先頭には
// 「今のプレイリストをお気に入りに追加」も置く（読み込み中のプレイ
// リストを、名前入力だけで最初の空き枠へ保存できる）。
const SLOT_MAX = 8;
function playlistSlots() {
  const a = Array.isArray(cfg.playlistSlots) ? cfg.playlistSlots : [];
  const out = [];
  for (let i = 0; i < SLOT_MAX; i++) {
    const s = a[i];
    out.push(s && classifyListId(s.list) === 'playlist' ? { name: String(s.name || ''), list: s.list } : null);   // fix139: 壊れた ID の枠は空き枠として読む（書き戻しの際にファイルからも掃除される）。fix140: 登録しても開けない mix / account の枠も空き枠として読む
  }
  return out;
}
let slotDelArmed = -1;
// fix105: 名前入力欄へのプレイリスト名の初期値差し込み。main に
// タイトル取得を依頼し、届いた時点で「まだその名前入力が開いていて、
// ユーザーが何も入力していない」場合にだけ初期値として入れる（入力を
// ブロックしない・入力済みの内容は邪魔しない）。そのまま Enter すれば
// その名前で登録される。取得失敗時は null が返るので何も起きず、
// 従来動作（空欄→自動名）のままになる。
let namePrefillToken = 0;
function prefillPlaylistName(listId, mode) {
  if (!isValidListId(listId) || !api.getPlaylistTitle) return;   // fix139: 壊れた ID ではタイトル取得自体をしない
  const token = ++namePrefillToken;
  api.getPlaylistTitle(listId).then(title => {
    if (!title) return;
    if (token !== namePrefillToken) return;            // その後、別の名前入力が始まっている
    if (urlbox.hidden || urlboxMode !== mode) return;  // 既に閉じた／別の入力に移った
    if (urlInput.value !== '') return;                 // ユーザーが入力済みなら邪魔しない
    urlInput.value = title;
    if (document.activeElement === urlInput) urlInput.select();   // そのまま Enter で確定でき、打ち直す時も全選択から置き換えられる
  }).catch(() => { /* 取得失敗時は空欄のまま（従来動作） */ });
}
const favPlAddEl = document.createElement('div');
favPlAddEl.onclick = () => {
  if (!cfg.playlist) return;   // グレーアウト表示の時はクリックされても何もしない
  const slots = playlistSlots();
  if (slots.some(s => s && s.list === cfg.playlist)) return;   // 登録済みも同様
  if (slots.every(s => s)) return;   // 満杯も同様
  menu.hidden = true;
  urlboxMode = 'favplname';
  urlInput.placeholder = 'お気に入りプレイリストの名前を入力してEnter（空でも可）';
  urlbox.hidden = false; urlInput.value = ''; urlInput.focus();
  prefillPlaylistName(cfg.playlist, 'favplname');   // fix105: YouTube 側の名前が取れれば初期値に入る
};
function refreshFavPlAdd() {
  const slots = playlistSlots();
  if (!cfg.playlist) { favPlAddEl.className = 'menu-disabled'; favPlAddEl.textContent = '　今のプレイリストをお気に入りに追加（読み込み中なし）'; }
  else if (slots.some(s => s && s.list === cfg.playlist)) { favPlAddEl.className = 'menu-disabled'; favPlAddEl.textContent = '　今のプレイリストをお気に入りに追加（登録済み）'; }
  else if (slots.every(s => s)) { favPlAddEl.className = 'menu-disabled'; favPlAddEl.textContent = '　今のプレイリストをお気に入りに追加（枠が満杯）'; }
  else { favPlAddEl.className = ''; favPlAddEl.textContent = '　今のプレイリストをお気に入りに追加'; }
}
function refreshSlotMenu() {
  // 行は毎回組み直す（追加行＋枠8行）。✕ の確認状態も slotDelArmed に
  // 追随する。
  while (subFavPlaylists.firstChild) subFavPlaylists.firstChild.remove();
  subFavPlaylists.appendChild(favPlAddEl);
  refreshFavPlAdd();
  const slots = playlistSlots();
  for (let i = 0; i < SLOT_MAX; i++) {
    const s = slots[i];
    if (s) {
      subFavPlaylists.appendChild(favRow('　プレイリスト枠' + (i + 1) + ': ' + s.name,
        () => slotClicked(i),
        () => {
          if (slotDelArmed !== i) { slotDelArmed = i; refreshSlotMenu(); return; }   // 1段目: ✕ が「削除？」へ（閉じない）
          menu.hidden = true;   // 2段目: 葉項目の流儀どおり閉じてから実行する
          clearSlot(i);
        },
        slotDelArmed === i));
    } else {
      const d = document.createElement('div');
      d.textContent = '　プレイリスト枠' + (i + 1) + ': （空）URLを登録';
      d.onclick = () => { menu.hidden = true; slotClicked(i); };
      subFavPlaylists.appendChild(d);
    }
  }
}
function clearSlot(i) {
  const slots = playlistSlots();
  if (!slots[i]) return;
  const name = slots[i].name;
  cfg.playlistSlots = slots; cfg.playlistSlots[i] = null; save();
  slotDelArmed = -1;
  refreshSlotMenu();
  say('プレイリスト枠' + (i + 1) + '（' + name + '）を削除しました');
}
// fix105: 「list を最初の空き枠へ名前付きで保存する」共通処理。
// setFavPlaylistName（読み込み中プレイリスト）と setChipSlotName
// （チップで検知したプレイリスト）が共用する。登録済み・満杯は
// トーストで知らせて false、保存できたら true を返す。
function savePlaylistToFreeSlot(list, v) {
  // fix139: 壊れた ID は理由を表示して登録しない（従来は検証が無く、
  // 'undefined' のような値がそのまま枠に入り続けていた）。
  if (!isValidListId(list)) { say('プレイリストのIDが取得できなかったため、登録できませんでした', 6000); return false; }
  if (classifyListId(list) !== 'playlist') { say('この種類のプレイリストは登録しても連続再生できないため、枠には登録できません。通常のプレイリストのURLをお使いください', 8000); return false; }   // fix140: mix / account を黙って登録して「開けない枠」を作らない
  const slots = playlistSlots();
  if (slots.some(s => s && s.list === list)) { say('このプレイリストは既にお気に入りに登録されています', 4000); return false; }
  const i = slots.findIndex(s => !s);
  if (i < 0) { say('プレイリスト枠は' + SLOT_MAX + '枠までです。不要な枠を削除してください', 6000); return false; }
  slots[i] = { name: (v || '').trim() || ('プレイリスト' + (i + 1)), list };
  cfg.playlistSlots = slots; save();
  refreshSlotMenu();
  say('プレイリスト枠' + (i + 1) + 'に「' + slots[i].name + '」を保存しました', 4000);
  return true;
}
function setFavPlaylistName(v) {   // 「今のプレイリストをお気に入りに追加」の名前入力を受けて、最初の空き枠へ保存する
  if (!cfg.playlist) return;
  if (!isValidListId(cfg.playlist)) { say('プレイリストのIDが取得できなかったため、登録できませんでした', 6000); return; }   // fix139: 壊れた ID は登録せず理由を出す（savePlaylistToFreeSlot 側にも同じ関門がある）
  savePlaylistToFreeSlot(cfg.playlist, v);
}
function setChipSlotName(v) {   // fix105: チップの「⭐登録」から開いた名前入力の受け口
  if (!pendingChipList) return;
  const list = pendingChipList; pendingChipList = null;
  savePlaylistToFreeSlot(list, v);
}
function slotClicked(i) {
  const s = playlistSlots()[i];
  if (s) {   // 埋まった枠: そのプレイリストを読み込む（レジュームがあれば続きから）
    captureResumePos();   // fix106: プレイリストへ切り替える前に、今のプール動画の位置を保存する
    cfg.playlist = s.list; save();
    pending = null;   // fix136: addUrl と同じく、単発動画の保留が残っていると次の onReady でそちらが優先されてしまう
    if (ready) startPlaylist('slot');
    say('プレイリスト「' + s.name + '」を読み込みます', 4000);
    return;
  }
  // 空き枠: 登録フロー開始（1段目 = URL 入力）
  pendingSlot = i;
  urlboxMode = 'sloturl';
  urlInput.placeholder = '枠' + (i + 1) + 'に登録するプレイリストのURLを貼ってEnter';
  urlbox.hidden = false; urlInput.value = ''; urlInput.focus();
}
let pendingSlot = -1, pendingSlotList = null;
function setSlotUrl(v) {   // 登録フロー1段目: URL から list を抜く。取れなければ理由を案内して中断
  const info = parseYouTubeUrl(v);
  // fix140: 登録しても開けない種類は、名前入力へ進む前に理由を出して弾く
  if (info && info.list && info.listKind === 'mix') { pendingSlot = -1; return say('ミックスは枠に登録できません。通常のプレイリストのURLを貼ってください', 8000); }
  if (info && info.list && info.listKind === 'account') { pendingSlot = -1; return say('「後で見る／高評価」は持ち主のアカウントでないと読み込めないため、枠に登録できません。通常のプレイリストのURLを貼ってください', 9000); }
  if (!info || !info.list) {
    pendingSlot = -1;
    // fix97: 黙って弾かず、入力の種類に応じた案内を出す。共有リンク
    // （youtu.be 形式 / si 付き）にはプレイリスト情報が原理的に含まれて
    // いない（si は共有追跡用トークンで、復元はできない）ため、その旨と
    // 正しいコピー元（プレイリストの一覧ページのアドレスバー）を案内する。
    if (info && info.videoId && info.share) return say('これは動画の共有リンクで、プレイリスト情報が含まれていません。プレイリストの一覧ページを開いて、アドレスバーのURLをコピーしてください', 8000);
    if (info && info.videoId) return say('このURLは動画のもので、プレイリスト情報が含まれていません。プレイリストの一覧ページを開いて、アドレスバーのURLをコピーしてください', 8000);
    return say('YouTubeのURLを読み取れませんでした。プレイリストの一覧ページを開いて、アドレスバーのURLをコピーしてください', 8000);
  }
  pendingSlotList = info.list;
  urlboxMode = 'slotname';   // 2段目 = 名前入力（同じボックスを開き直す）
  urlInput.placeholder = '枠の名前を入力してEnter（空でも可）';
  urlbox.hidden = false; urlInput.value = ''; urlInput.focus();
  prefillPlaylistName(info.list, 'slotname');   // fix105: YouTube 側の名前が取れれば初期値に入る
}
function setSlotName(v) {   // 登録フロー2段目: 名前を付けて保存する
  if (pendingSlot < 0 || !pendingSlotList) { pendingSlot = -1; pendingSlotList = null; return; }
  if (!isValidListId(pendingSlotList)) { pendingSlot = -1; pendingSlotList = null; return say('プレイリストのIDが取得できなかったため、登録できませんでした', 6000); }   // fix139: 壊れた ID は登録せず理由を出す
  const slots = playlistSlots();
  slots[pendingSlot] = { name: v.trim() || ('プレイリスト' + (pendingSlot + 1)), list: pendingSlotList };
  cfg.playlistSlots = slots; save();
  say('プレイリスト枠' + (pendingSlot + 1) + 'に「' + slots[pendingSlot].name + '」を保存しました', 4000);
  pendingSlot = -1; pendingSlotList = null;
  refreshSlotMenu();
}
refreshSlotMenu();
// クリップボード検知の ON/OFF（必須の切替。cfg.clipWatch、既定 OFF）と、
// 確認なし即読み込みのオプトイン（cfg.clipInstant、既定 OFF）。
const clipWatchEl = document.createElement('div');
clipWatchEl.onclick = () => {
  menu.hidden = true;
  cfg.clipWatch = !cfg.clipWatch; save();
  refreshClipMenu();
  if (api.setClipWatch) api.setClipWatch(!!cfg.clipWatch);
  say('クリップボード検知: ' + (cfg.clipWatch ? 'ON（YouTube URLをコピーすると確認が出ます）' : 'OFF'), 4000);
};
subVideo.appendChild(clipWatchEl);
const clipInstantEl = document.createElement('div');
clipInstantEl.onclick = () => {
  menu.hidden = true;
  cfg.clipInstant = !cfg.clipInstant; save();
  refreshClipMenu();
  say('クリップボード即読み込み: ' + (cfg.clipInstant ? 'ON（確認なしで読み込みます）' : 'OFF（確認チップを出します）'), 4000);
};
subVideo.appendChild(clipInstantEl);
function refreshClipMenu() {
  clipWatchEl.textContent = (cfg.clipWatch ? '✓ ' : '　') + 'クリップボード検知（YouTube URL）';
  clipInstantEl.textContent = (cfg.clipInstant ? '✓ ' : '　') + 'クリップボード: 確認なしで即読み込み';
}
refreshClipMenu();
// fix96: 追加した動画のプール（cfg.videos）を空にする（ユーザー要望
// 2026-12-08）。プールの実体は「動画URLを追加」やクリップボード検知で
// cfg.videos に push された動画IDの配列で、cfg.index が現在位置。
// save() で userData/config.json に保存されるため、空にすれば再起動
// しても復活しない。登録プレイリスト（cfg.playlist は単一登録でプール
// ではない）と名前付き枠（cfg.playlistSlots）は対象外（枠には枠ごとの
// 削除手段がある。fix102 からは行右端の ✕）。
// 誤操作防止は同一メニュー内の2段階: 1回目のクリックではメニューを
// 閉じずに確認文言へ変わり、2回目のクリックで実行する。メニューを
// 開き直すと showMenu 側で確認状態は解除される。プールが空の時は
// グレーアウトする（.menu-disabled、ポーズの「おしとやか」と同じ表現）。
// 再生中の動画は止めない（プレイヤーには触らない）。空にした後は
// 次/前・リストループ・自動スキップが「動画が未登録です」側に倒れる
// のが自然な帰結（各関数の既存ガードがそのまま効く）。
let poolClearArmed = false;
const poolClearEl = document.createElement('div');
poolClearEl.onclick = () => {
  if (!cfg.videos.length) return;   // 空の時はグレーアウト表示で、クリックされても何もしない
  if (!poolClearArmed) { poolClearArmed = true; refreshPoolMenu(); return; }   // 1段目: 確認文言へ（閉じない）
  menu.hidden = true;   // 2段目: 葉項目の流儀どおり閉じてから実行する
  clearVideoPool();
};
subVideo.appendChild(poolClearEl);
function refreshPoolMenu() {
  const n = cfg.videos.length;
  if (!n) {
    poolClearArmed = false;
    poolClearEl.className = 'menu-disabled';
    poolClearEl.textContent = '　追加した動画を空にする（登録なし）';
  } else if (poolClearArmed) {
    poolClearEl.className = '';
    poolClearEl.textContent = '　本当に空にする？（' + n + '本すべて削除）';
  } else {
    poolClearEl.className = '';
    poolClearEl.textContent = '　追加した動画を空にする（' + n + '本）';
  }
}
function clearVideoPool() {
  const n = cfg.videos.length;
  cfg.videos = []; cfg.index = 0; pending = null; save();   // pending はプレイヤー未準備時に控えた追加分（メモリ上のみ）
  poolClearArmed = false;
  refreshPoolMenu();
  reportPlayState133();   // fix133: プールが空になったらトレイメニューの再生系も無効になるよう報告する
  say('追加した動画（' + n + '本）を空にしました', 4000);
}
refreshPoolMenu();
// fix102: ⭐動画（単品動画のお気に入り）。ユーザー指示 2026-12-08:
// fix98 の「今のプールをリストとして保存／呼び出し」（cfg.videoLists）
// は「ややこしいのでやらない」となり、シンプルに「今の動画を
// お気に入りに追加」でよい、となったため機能ごと廃止した（cfg に
// videoLists データが残っていても読み込みでは無視する）。
// 保存先は cfg.favVideos = [{id, title}]。タイトルはプレイヤーの
// getVideoData から取れる範囲で保存し、取れない場合は動画IDで表示する。
// 上限は30件: 単品のお気に入りはプレイリスト枠（8）と違い「1動画=
// 1行」で増えやすく、日常の BGM 用途では数十件あれば十分な一方、
// メニューの縦幅にも上限が要るため。満杯時はトーストで知らせる。
//   追加 … 先頭の「今の動画をお気に入りに追加」。再生中の動画が対象で、
//          再生していない時・追加済みの時・満杯の時はグレーアウトする
//          （.menu-disabled、プールを空にする行と同じ表現）。
//   再生 … 行のラベルクリック。プール再生へ切り替え（cfg.playlist は
//          解除）、プールに無い動画は末尾へ足してから再生する
//          （addUrl と同じ流儀。重複は作らない）。プレイヤー未準備なら
//          pending に控える。
//   削除 … 行右端の ✕（⭐プレイリストと同じ方式）。2段階で、1回目は
//          ✕ が「削除？」に変わり、2回目で実行する。メニューを
//          開き直すと確認状態は解除される。
// 行は件数で数が変わるため、メニューを開くたびに組み直す（追加行だけ
// 常設し、状態を refresh で追随させる）。
const FAV_VIDEO_MAX = 30;
function favVideos() {   // cfg.favVideos を検証済みの形で返す（壊れた要素・重複は落とす）
  const a = Array.isArray(cfg.favVideos) ? cfg.favVideos : [];
  const out = [];
  for (const e of a) {
    if (out.length >= FAV_VIDEO_MAX) break;
    if (!e || typeof e.id !== 'string' || !/^[\w-]{11}$/.test(e.id)) continue;   // fix139: 動画 ID の形（11文字）を満たさない壊れた要素は落とす（'undefined' 等）
    if (out.some(f => f.id === e.id)) continue;
    out.push({ id: e.id, title: typeof e.title === 'string' ? e.title : '' });
  }
  return out;
}
function currentVideoInfo() {   // 再生中の動画 {id, title}。プレイヤーから取れない時はプールの現在位置で代用し、それも無ければ null
  try {
    if (player && player.getVideoData) {
      const vd = player.getVideoData();
      if (vd && vd.video_id) return { id: vd.video_id, title: vd.title || '' };
    }
  } catch { /* 取得できない時は下の代用へ */ }
  if (!cfg.playlist && cfg.videos.length) {
    const id = cfg.videos[cfg.index];
    if (id) return { id, title: '' };
  }
  return null;
}
const favVideoAddEl = document.createElement('div');
favVideoAddEl.onclick = () => {
  const cur = currentVideoInfo();
  if (!cur) return;   // グレーアウト表示の時はクリックされても何もしない
  if (favVideos().some(f => f.id === cur.id)) return;   // 追加済みも同様
  if (favVideos().length >= FAV_VIDEO_MAX) return;   // 満杯も同様
  menu.hidden = true;
  addFavVideo(cur);
};
subFavVideos.appendChild(favVideoAddEl);
let favEls = [], favDelArmed = -1;
function refreshFavVideoMenu() {
  // 追加行: 再生中が無い時・追加済みの時・満杯の時はグレーアウト
  const favs = favVideos();
  const cur = currentVideoInfo();
  if (!cur) { favVideoAddEl.className = 'menu-disabled'; favVideoAddEl.textContent = '　今の動画をお気に入りに追加（再生中の動画なし）'; }
  else if (favs.some(f => f.id === cur.id)) { favVideoAddEl.className = 'menu-disabled'; favVideoAddEl.textContent = '　今の動画をお気に入りに追加（追加済み）'; }
  else if (favs.length >= FAV_VIDEO_MAX) { favVideoAddEl.className = 'menu-disabled'; favVideoAddEl.textContent = '　今の動画をお気に入りに追加（' + FAV_VIDEO_MAX + '件まで）'; }
  else { favVideoAddEl.className = ''; favVideoAddEl.textContent = '　今の動画をお気に入りに追加'; }
  // お気に入り行を組み直す（ラベルは長いタイトルを途中で切る。削除の
  // トーストにはフルで出す）
  for (const e of favEls) e.remove();
  favEls = [];
  favs.forEach((f, i) => {
    const shown = f.title || f.id;
    const row = favRow('　' + (shown.length > 48 ? shown.slice(0, 48) + '…' : shown),
      () => playFavVideo(i),
      () => {
        if (favDelArmed !== i) { favDelArmed = i; refreshFavVideoMenu(); return; }   // 1段目: ✕ が「削除？」へ（閉じない）
        menu.hidden = true;   // 2段目: 葉項目の流儀どおり閉じてから実行する
        deleteFavVideo(i);
      },
      favDelArmed === i);
    subFavVideos.appendChild(row);
    favEls.push(row);
  });
}
function addFavVideo(cur) {   // 「今の動画をお気に入りに追加」の実行部
  const favs = favVideos();
  if (favs.some(f => f.id === cur.id)) return say('この動画は既にお気に入りに追加されています', 4000);
  if (favs.length >= FAV_VIDEO_MAX) return say('お気に入り動画は' + FAV_VIDEO_MAX + '件までです。不要な動画を削除してください', 6000);
  favs.push({ id: cur.id, title: cur.title || '' });
  cfg.favVideos = favs; save();
  favDelArmed = -1;
  refreshFavVideoMenu();
  say('お気に入りに追加しました' + (cur.title ? ': ' + cur.title : ''), 4000);
}
function playFavVideo(i) {   // お気に入り行のクリック: その動画を再生する
  const f = favVideos()[i];
  if (!f) return;
  captureResumePos();   // fix106: 切り替える前に今の動画の位置を保存する（capture は cfg.playlist を解除する前に呼ぶ）
  cfg.playlist = null;   // プール再生に切り替える（プレイリスト登録は解除。枠・お気に入りの登録は残る）
  let ix = cfg.videos.indexOf(f.id);
  if (ix < 0) { cfg.videos.push(f.id); ix = cfg.videos.length - 1; }   // プールに無い動画は末尾へ足してから再生する（addUrl と同じ流儀。重複は作らない）
  cfg.index = ix; save();
  refreshPoolMenu();
  clearPlaylistLoadWatch();   // fix136: 単発動画へ切り替わったらプレイリストの見張りは解く
  if (!ready) { pending = f.id; return say('プレーヤーの準備ができ次第、再生します', 8000); }   // addUrl と同じ未準備時の控え方
  clearCoverResumePending('video change');   // fix114
  armResume(f.id);
  player.loadVideoById(f.id);
  say('再生を開始します');
}
function deleteFavVideo(i) {
  const favs = favVideos();
  const f = favs[i];
  if (!f) return;
  favs.splice(i, 1);
  cfg.favVideos = favs; save();
  favDelArmed = -1;
  refreshFavVideoMenu();
  say('お気に入りから削除しました' + (f.title ? ': ' + f.title : ''));
}
refreshFavVideoMenu();
// --- 表示: サイズ／表示範囲（いずれもサブメニュー内で1クリック切替） ---
// fix115: 窓枠の2択（viewModeEls）は「設定・その他」へ移した（ユーザー指示
// 2026-12-09）。組み立ては下の「設定・その他」の節で行う。
for (const s of sizeMenuEls) s.el.remove();   // Web版: ドールサイズの4択は取り除く（×1 固定。作成時に「終了」の上へ差し込まれているため）
const framingEls = [];
for (const [label, val] of [['全身', 'full'], ['上半身', 'upper'], ['顔アップ', 'face']]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setFraming(val); };
  subDisplay.appendChild(d);
  framingEls.push({ el: d, label, val });
}
function refreshFramingMenu() {
  const cur = cfg.framing || CFG.framing;
  for (const f of framingEls) f.el.textContent = (cur === f.val ? '✓ ' : '　') + '表示範囲: ' + f.label;
}
refreshFramingMenu();
// fix137: ドールの位置（左右入れ替え）の2択。cfg.dollSide に保存し、
// 既定は 'right'（従来の並び＝動画が左・ドールが右）。切替は
// applyFrameSkin（layout＋applyFraming の組み直し）で即時反映する。
// 実体はブロック入れ替え（fix137 純粋ブロックのコメント参照）:
// 鏡像は使わず、実測セットの差し替え＋ヨー符号の反転で追随する。
const dollSideEls = [];
for (const [label, val] of [['左', 'left'], ['右', 'right']]) {
  const d = document.createElement('div');
  d.onclick = () => { menu.hidden = true; setDollSide(val); };
  subDisplay.appendChild(d);
  dollSideEls.push({ el: d, label, val });
}
function refreshDollSideMenu() {
  const cur = dollSide();
  for (const s of dollSideEls) s.el.textContent = (cur === s.val ? '✓ ' : '　') + 'ドールの位置: ' + s.label;
}
function setDollSide(v) {
  if (dollSide() === v) { refreshDollSideMenu(); return; }
  cfg.dollSide = v; save();
  refreshDollSideMenu();
  activateFits137();   // fix137: 実測セットを表示側のものへ差し替える（フレーミング組み直しの前に）
  // fix137: 適用中の向きバリエーションも新しい側の符号へ付け替える
  // （0 = 正面はそのまま。次ポーズの抽選は playPose が新側の符号で行う）
  if (sitYawVar) sitYawVar = SITVIEW_CFG.yawDeg * sideSign();
  if (standYawVar) standYawVar = STANDVIEW_CFG.yawDeg * sideSign();
  applyFrameSkin();
  say('ドールの位置: ' + (v === 'left' ? '左' : '右'));
}
refreshDollSideMenu();
for (const u of uiScaleEls) u.el.remove();   // Web版: 全体の大きさの4択も取り除く（×1 固定）
// fix117: 省電力（待機時15fps）の単一 ✓ トグル（cfg.powerSave に保存、
// 既定は ON）。プレイヤーの操作バー・続きから再生と同じ流儀。
// fps の選択は loop が毎フレーム cfg を見るので、切替は即座に効く
// （プレイヤーの作り直し等は不要）。
const psEl = document.createElement('div');
psEl.onclick = () => { menu.hidden = true; setPowerSave(!powerSaveEnabled()); };
subDisplay.appendChild(psEl);
function refreshPowerSaveMenu() {
  psEl.textContent = (powerSaveEnabled() ? '✓ ' : '　') + '省電力（待機時15fps）';
}
function setPowerSave(v) {
  if (powerSaveEnabled() === v) { refreshPowerSaveMenu(); return; }
  cfg.powerSave = v; save();
  refreshPowerSaveMenu();
  say('省電力（待機時15fps）: ' + (v ? 'ON' : 'OFF'));
}
refreshPowerSaveMenu();
// --- ポーズ: グループ選択（fix116: poses/ のサブフォルダがそのまま項目に
// なる。組み直しは refreshPoseGroupScan）＋ポーズ固定（fix75） ---
subPose.appendChild(poseLockEl);
// fix107→fix116: ポーズフォルダをエクスプローラーで開く項目（ポーズ固定
// の下）。fix95 でアプリ内取り込みは廃止し、追加はフォルダへ .vrma を
// 置く方式になったため、その置き場所へメニューから直接飛べるように
// する。開く対象の実パスは main 側のホワイトリストが決める（renderer
// は key だけを渡す）。fix116 で置き場が poses/ の1本になったため、
// 項目も「ポーズフォルダを開く」の1つだけになった。
// 反映タイミングの注意（置いたポーズは再起動/モデル読み直しで登録
// される。走査・登録の仕組みは変更しない）は、開けた初回だけトースト
// で知らせる（毎回出すと煩いため）。
let poseFolderNoteShown = false;
async function openPoseFolderFromMenu(kind) {
  if (!window.api || !api.openPoseFolder) { say('この環境では追加できません'); return; }
  let r = null;
  try { r = await api.openPoseFolder(kind); } catch { r = null; }
  if (!r || !r.ok) { say('追加できませんでした', 5000); return; }
  if (!poseFolderNoteShown) {
    poseFolderNoteShown = true;
    say('追加したポーズは再起動／モデル読み直しで反映されます', 6000);
  }
}
for (const [folderLabel, folderKind] of [['VRMAを追加…（ファイルを選ぶ）', 'poses']]) {
  const d = document.createElement('div');
  d.textContent = folderLabel;
  d.onclick = () => { menu.hidden = true; openPoseFolderFromMenu(folderKind); };
  subPose.appendChild(d);
}
// --- 仕草: ON／OFF のみ ---
// fix75: 仕草のテスト用プレビューは全てメニューから削除した（順番再生・
// 個別プレビュー・脚を少し開く・視線3種プレビュー。ユーザー指示
// 2026-12-08）。代わりに自動の仕草全体の ON／OFF を置く。OFF の間の
// 停止範囲は gesturesEnabled() 側のコメントを参照（撫で・ホバーの反応は
// 仕草ではないので従来どおり効く）。
// なお startGazePreview / startLegOpen(preview) / gestureQueue の仕組み
// 自体は内部に残してあるが、メニューからの発動経路はもう無い。
// fix101: 当初は「仕草: ON／OFF」の2項目だったが、プレイヤーの操作バーと
// 同じ理由（ユーザー指示 2026-12-08）で、✓の有無で状態が分かる単一の
// トグル項目に統一した。cfg.gestureEnabled の持ち方は従来どおり。
const gestureEl = document.createElement('div');
gestureEl.onclick = () => { menu.hidden = true; setGestureEnabled(!gesturesEnabled()); };
subGesture.appendChild(gestureEl);
function refreshGestureMenu() {
  gestureEl.textContent = (gesturesEnabled() ? '✓ ' : '　') + '仕草';
}
function setGestureEnabled(v) {
  if (gesturesEnabled() === v) { refreshGestureMenu(); return; }
  cfg.gestureEnabled = v; save();
  refreshGestureMenu();
  if (!v && gesture && gesture.name === 'doze') gesture.ending = 'none';   // OFF にした直後、doze の派生で眠り込むのを防ぐ
  say('仕草: ' + (v ? 'ON' : 'OFF（自動の仕草を止めます）'));
}
refreshGestureMenu();
// --- fix121: 頻度の ✓ 単一選択グループ（仕草の手足／頭＋ポーズ） ---
// 仕草の対象は手足（腕ぶらぶら・脚ぶらぶら・足タップ系・脚の開き）と頭
// （首かしげ・頷き）だけ（ユーザー決定 2026-12-09）。段階は共通で
// ×2／×1（＝現行）／×0.5／×0。見出し行（menu-info-head・クリック不可）
// の下に4行ずつ並べる。保存は cfg.limbFreq / cfg.headFreq / cfg.poseFreq。
// 仕草の2グループは「仕草」メニュー内（マスター ON/OFF の下。マスターが
// 最上位）、ポーズのグループは「ポーズ」メニューの末尾に置く。
const FREQ_MOVE_LEVELS = [['often', 'よく動く'], ['normal', '普通'], ['rare', 'たまに'], ['off', 'なし']];
const FREQ_POSE_LEVELS = [['often', 'よく変わる'], ['normal', '普通'], ['rare', 'たまに'], ['off', '変わらない']];
const freqLabelOf = (levels, v) => (levels.find(([val]) => val === v) || levels[1])[1];
function makeFreqGroup(parent, headLabel, levels, getLevel, setLevel) {
  const head = document.createElement('div');
  head.className = 'menu-info-head';
  head.textContent = headLabel;
  parent.appendChild(head);
  const els = [];
  for (const [val, label] of levels) {
    const d = document.createElement('div');
    d.onclick = () => { menu.hidden = true; setLevel(val); };
    parent.appendChild(d);
    els.push({ el: d, label, val });
  }
  return () => { const cur = getLevel(); for (const e of els) e.el.textContent = (cur === e.val ? '✓ ' : '　') + e.label; };
}
const refreshLimbFreqMenu = makeFreqGroup(subGesture, '手足の動きの頻度', FREQ_MOVE_LEVELS, limbFreq, setLimbFreq);
const refreshHeadFreqMenu = makeFreqGroup(subGesture, '頭の動きの頻度', FREQ_MOVE_LEVELS, headFreq, setHeadFreq);
const refreshPoseFreqMenu = makeFreqGroup(subPose, 'ポーズの変わる頻度', FREQ_POSE_LEVELS, poseFreq, setPoseFreq);
function setLimbFreq(v) {
  v = freqLevelFor(v);
  if (limbFreq() === v) { refreshLimbFreqMenu(); return; }
  cfg.limbFreq = v; save();
  refreshLimbFreqMenu();
  // 「なし」の間に予約された次回（Infinity）を持ち越さない: 頻度を戻した
  // ら改めて間隔を引き直す（脚の開き。発動中なら、その終了時点から数える）。
  if (nextLegOpenAt === Infinity) nextLegOpenAt = (legOpen ? legOpen.t0 + legOpen.dur : t) + freqIntervalFor(LEGOPEN_CFG.intervalMin + Math.random() * (LEGOPEN_CFG.intervalMax - LEGOPEN_CFG.intervalMin), v);
  say('手足の動きの頻度: ' + freqLabelOf(FREQ_MOVE_LEVELS, v));
}
function setHeadFreq(v) {
  v = freqLevelFor(v);
  if (headFreq() === v) { refreshHeadFreqMenu(); return; }
  cfg.headFreq = v; save();
  refreshHeadFreqMenu();
  // 同上（頷き）。長見の最中に頻度を戻しても、その長見の中で頷きが
  // 再開できるようにする。
  if (nextNodAt === Infinity) nextNodAt = t + freqIntervalFor(NOD_CFG.intervalMin + Math.random() * (NOD_CFG.intervalMax - NOD_CFG.intervalMin), v);
  say('頭の動きの頻度: ' + freqLabelOf(FREQ_MOVE_LEVELS, v));
}
function setPoseFreq(v) {
  v = freqLevelFor(v);
  if (poseFreq() === v) { refreshPoseFreqMenu(); return; }
  cfg.poseFreq = v; save();
  refreshPoseFreqMenu();
  // 定期切替は lastPoseSwitch からの経過で毎フレーム判定するので、
  // 予約の持ち越し問題はない（変更はそのまま次フレームから効く）。
  say('ポーズの変わる頻度: ' + freqLabelOf(FREQ_POSE_LEVELS, v));
}
refreshLimbFreqMenu(); refreshHeadFreqMenu(); refreshPoseFreqMenu();
// --- 時計: ポモドーロ／時報／タイマー／合図音 ---
for (const el of [pomoEl, chimeEl, timerEl, sigSoundEl]) subClock.appendChild(el);
// --- 窓枠の絵（fix129）: ビクトリアン枠の絵の差し替え ---
// 設定・その他内の窓枠2択（viewModeEls）の直下に、[既定のビクトリアン]
// → [frames/ 内のユーザー枠（名前順）] → [窓枠フォルダを開く] の ✓
// 単一選択を置く。一覧はモデル/ポーズと同じく、起動時とメニューを
// 開くたびに走査し直す（フォルダ構成はアプリ外で変わるため）。
// シンプルモード（枠なし）の間も選択だけは変更でき、枠モードへ
// 戻した時に効く（applyFrameSkin のシンプル分岐は絵を出さない）。
const frameDefaultEl129 = document.createElement('div');
frameDefaultEl129.onclick = () => { menu.hidden = true; setFrameImage129(null); };
const frameFolderOpenEl129 = document.createElement('div');
frameFolderOpenEl129.textContent = '窓枠を追加…（PNGを選ぶ）';
frameFolderOpenEl129.onclick = () => { menu.hidden = true; openFrameFolderFromMenu129(); };
let frameMenuRowEls129 = [];
let frameFolderNoteShown129 = false;
function refreshFrameMenu129() {
  const cur = frameImageSettingFor129(cfg);
  frameDefaultEl129.textContent = (cur == null ? '✓ ' : '　') + '枠の絵: ' + frameLabelOf129(null);
  for (const r of frameMenuRowEls129) r.el.textContent = (cur === r.name ? '✓ ' : '　') + '枠の絵: ' + frameLabelOf129(r.name);
}
async function openFrameFolderFromMenu129() {
  if (!window.api || !api.openFrameFolder) { say('この環境では追加できません'); return; }
  let r = null;
  try { r = await api.openFrameFolder(); } catch { r = null; }
  if (!r || !r.ok) { say('追加できませんでした', 5000); return; }
  if (!frameFolderNoteShown129) {
    frameFolderNoteShown129 = true;
    say('追加した窓枠は、次にメニューを開いた時に選べます（819×437のPNG。同梱の frames/_template.png が下絵です）', 7000);
  }
}
async function refreshFrameScan129() {
  if (!window.api || !api.listFrames) return;
  let files = [];
  try { const r = await api.listFrames(); files = (r && Array.isArray(r.files)) ? r.files : []; } catch { return; }
  for (const row of frameMenuRowEls129) row.el.remove();
  frameMenuRowEls129 = [];
  for (const name of files) {
    const d = document.createElement('div');
    d.onclick = () => { menu.hidden = true; setFrameImage129(name); };
    subSettings.insertBefore(d, frameFolderOpenEl129);
    frameMenuRowEls129.push({ el: d, name });
  }
  refreshFrameMenu129();
}
// --- 設定・その他 ---
// fix115: 窓枠の2択（viewModeEls）を「表示」からここへ移した（ユーザー指示
// 2026-12-09）。置き場所は前面モードの注記の下・ログイン項目の上（窓まわり
// の設定をひとまとめにする）。✓ の追随・内部値（'frame'/'simple'）は不変で、
// 要素に紐付いた onclick / refreshViewModeMenu がそのまま追随する。
for (const el of [...frontModeEls.map(x => x.el), frontNoteEl, ...viewModeEls.map(v => v.el), loginEl]) subSettings.appendChild(el);   // fix113: 前面モード3択＋注記をログイン項目の上へ
// fix129: 枠の絵の選択（既定行とフォルダを開く行）を、窓枠2択の直下
// （ログイン項目の上）へ差し込む。ユーザー枠の行は refreshFrameScan129
// がフォルダを開く行の前へ動的に差し込む。
subSettings.insertBefore(frameDefaultEl129, loginEl);
subSettings.insertBefore(frameFolderOpenEl129, loginEl);
refreshFrameMenu129();
// fix79: モデル全高の表示行は項目2で削除した（appendChild していた modelInfoEl は廃止）
// fix98: 「動画プレイヤーを再読み込み」は再生操作系として「動画」の末尾へ
// 移動した（従来はここ「設定・その他」にあった）。この時点で「動画」の
// 項目はすべて入り終えているため、appendChild で末尾に付く。
subVideo.appendChild(leafEls['動画プレイヤーを再読み込み']);
leafEls['VRMを読み込む'].remove();   // モデルの「モデルを追加…」と重複するため、メニューから外す（設定・その他には置かない）
subSettings.appendChild(leafEls['水浸堂BOOTHを開く']);   // fix126: トレイ収納／終了ペアの上に置く
subSettings.appendChild(leafEls['タスクトレイに収納']);   // fix124: 終了の上に置く
subSettings.appendChild(leafEls['終了']);
// fix79→fix116→fix125: 追加ポーズの削除行（「タスクトレイに収納」の
// 前に動的に差し込む。fix125 で「終了」の前から移した: 理由は
// refreshUserPoseMenu 内のコメント参照）。
// 保存済みファイルの一覧（main の poses/）から作るので、モデル未読み込み
// でも削除だけはできる。showMenu のたびと削除の後に組み直す。
// fix95: かつて削除行の上にあった「VRMAを読み込む」は削除済み。
// 削除行は従来どおり直下のポーズだけ（グループ内のポーズの削除は
// エクスプローラで行う運用）。走査の戻り値は { files, groups }。
let userPoseDelEls = [];
async function refreshUserPoseMenu() {
  for (const el of userPoseDelEls) el.remove();
  userPoseDelEls = [];
  if (!window.api || !api.listPoses) return;
  let names = [];
  try { const scan = normalizeGroupScan(await api.listPoses()); poseScan = scan; names = scan.files; } catch { return; }
  // fix125: 差し込み先は「タスクトレイに収納」の前にした。「終了」の前
  // だと、収納と終了のペアの間にこの行が割り込んで離れてしまうため
  // （ユーザー指摘 2026-12-09: 終了とトレイ収納をくっつける）。
  const trayEl = leafEls['タスクトレイに収納'] || leafEls['終了'];
  for (const name of names || []) {
    const d = document.createElement('div');
    d.textContent = '　　└ 追加ポーズを削除: ' + poseLabel(filePoseId(name));
    d.onclick = () => { menu.hidden = true; deleteFilePose(filePoseId(name)); };
    subSettings.insertBefore(d, trayEl);
    userPoseDelEls.push(d);
  }
}
refreshUserPoseMenu();
// --- モデル: フォルダ内モデルの一覧（fix120） ---
// userData/models/ の走査結果から組み直す（起動時とメニューを開く
// たび。フォルダ構成はアプリ外で変わるため）。行の並びは
// [由来の情報行（フォルダ外の時だけ）] → モデル行（名前順） →
// 「モデルフォルダを開く」（常設行）。✓ は表示中モデルがフォルダ
// 由来の時だけ、そのファイルに付く。フォルダ外から読み込んだ
// モデル（ダイアログ経由・同梱 doll.vrm）は ✓ を付けず、情報行で
// 「現在のモデル: 名前（フォルダ外）」と出す（切り替え先を選ぶ場所で
// 今の由来が分かるように）。
const modelFolderOpenEl = document.createElement('div');
modelFolderOpenEl.textContent = 'モデルを追加…（VRMを選ぶ）';
modelFolderOpenEl.onclick = () => { menu.hidden = true; openModelFolderFromMenu(); };
modelFolderOpenEl.addEventListener('mouseenter', () => hideModelFly());   // fix125: 情報フライアウトの無い行では閉じる
subModel.appendChild(modelFolderOpenEl);
subModel.addEventListener('scroll', () => hideModelFly());   // fix125: 一覧がスクロールしたらフライアウトは行から外れるので閉じる
let modelMenuRowEls = [];
let modelFolderNoteShown = false;
// fix126: BOOTH ショップ「水浸堂01」への導線。URL は main 側に固定
// （open-booth IPC）で、ここでは成否だけを見て、開けなかった時だけ
// トーストで知らせる（開けた時はブラウザ側にフォーカスが移る）。
async function openBoothFromMenu() {
  if (!window.api || !api.openBooth) { say('この環境ではBOOTHを開けません'); return; }
  let r = null;
  try { r = await api.openBooth(); } catch { r = null; }
  if (!r || !r.ok) say('BOOTHを開けませんでした', 5000);
}
async function openModelFolderFromMenu() {
  if (!window.api || !api.openModelFolder) { say('この環境では追加できません'); return; }
  let r = null;
  try { r = await api.openModelFolder(); } catch { r = null; }
  if (!r || !r.ok) { say('追加できませんでした', 5000); return; }
  if (!modelFolderNoteShown) {
    modelFolderNoteShown = true;
    say('追加したモデルは、次にメニューを開いた時に一覧に出ます', 6000);
  }
}
async function refreshModelScan() {
  if (!window.api || !api.listModels) return;
  let files = [];
  try { const r = await api.listModels(); files = (r && Array.isArray(r.files)) ? r.files : []; } catch { return; }
  for (const el of modelMenuRowEls) el.remove();
  modelMenuRowEls = [];
  modelFlyCache.clear();   // fix125: フライアウトのキャッシュはこのメニューを開いている間だけ（行も組み直されるので閉じる）
  hideModelFly();
  const addRow = d => { subModel.insertBefore(d, modelFolderOpenEl); modelMenuRowEls.push(d); return d; };
  if (!curModelFolder) {
    const d = document.createElement('div');
    d.className = 'menu-info-head';
    d.textContent = curModelName ? '現在のモデル: ' + curModelName + '（フォルダ外）' : 'モデル: 未読み込み';
    // fix127: フォルダ外でも、表示中モデルの情報は読み込み時集計
    // （fix119）が持っているので、この行にもフライアウトを出す
    // （showModelFlyLocal）。未読み込みの時だけ従来どおり閉じる。
    if (curModelName) d.addEventListener('mouseenter', () => showModelFlyLocal(d));
    else d.addEventListener('mouseenter', () => hideModelFly());   // fix125: フライアウトの無い行では閉じる
    addRow(d);
  }
  if (!files.length) {
    const d = document.createElement('div');
    d.className = 'menu-disabled';
    d.textContent = '　（モデルがありません）';
    d.addEventListener('mouseenter', () => hideModelFly());
    addRow(d);
  }
  for (const name of files) {
    const d = document.createElement('div');
    d.textContent = (curModelFolder === name ? '✓ ' : '　') + name;
    d.onclick = () => { menu.hidden = true; loadFolderModel(name); };
    d.addEventListener('mouseenter', () => showModelFly(d, name));   // fix125: 3段階目フライアウトでそのモデルの情報を出す
    addRow(d);
  }
}
// ===== fix125: モデル情報フライアウト（モデルメニューの3段階目） =====
// fix119 で設定・その他に出していたモデル情報は、あまり使わない割に
// 設定を散らかしていたため、モデル一覧の行にカーソルを重ねた時だけ
// 横に出るフライアウトへ移した（ユーザー提案 2026-12-09）。項目立て
// は fix119 と同じ（容量／メッシュ／マテリアル／テクスチャと最大
// 解像度／SpringBone 関節数）。情報は main がファイル単体パースで
// 返す（api.getModelInfo。現在読み込み中以外のモデルも対象で、
// main 側に mtime/size 検証つきキャッシュがある）。
// フライアウトは行ごとの子要素ではなく #menu 直下の共有要素1つ:
// サブメニュー（.sub）は fix114 以降 overflow で内スクロールする
// ため、その中に入れた要素ははみ出し分がクリップされてしまう。
// 位置はホバーした行に合わせてその都度決める（開く向きはメニュー
// 全体の subs-left に従う）。開閉は既存サブメニューの流儀（ホバーで
// 開く）に合わせ、フライアウトの無い行への移動・サブメニューが
// 閉じる時（closeSubs 経由）・一覧のスクロールで閉じる。
const modelFlyEl = document.createElement('section');
modelFlyEl.className = 'modelfly';
modelFlyEl.hidden = true;
menu.appendChild(modelFlyEl);
let modelFlyTarget = null;          // 表示中/取得中のモデル名
let modelFlyRow = null;             // 位置合わせの基準にした行
const modelFlyCache = new Map();    // name -> info（このメニューを開いている間だけ有効）
const modelFlyPending = new Set();  // 取得中の名前（二重リクエスト防止）
function hideModelFly() { modelFlyEl.hidden = true; modelFlyTarget = null; modelFlyRow = null; }
function modelFlyAddLine(text, head) {
  const d = document.createElement('div');
  d.className = head ? 'menu-info-head' : 'menu-info';
  d.textContent = text;
  modelFlyEl.appendChild(d);
}
function fillModelFly(name, info, localNote) {
  modelFlyEl.replaceChildren();
  modelFlyAddLine(name, true);
  if (localNote) modelFlyAddLine('　フォルダ外のモデル（表示中の実測）', false);   // fix127: 読み込み時集計であることを示す注記
  if (!info) { modelFlyAddLine('　情報を取得できませんでした', false); return; }
  modelFlyAddLine('　ファイル容量: ' + fmtModelSize119(info.size), false);
  modelFlyAddLine('　メッシュ: ' + info.meshes + '　マテリアル: ' + info.materials, false);
  modelFlyAddLine(info.textures ? '　テクスチャ: ' + info.textures + '（最大 ' + info.texW + '×' + info.texH + '）' : '　テクスチャ: 0', false);
  modelFlyAddLine('　SpringBone関節: ' + info.joints, false);
}
function positionModelFly(row) {
  const menuR = menu.getBoundingClientRect();
  const subR = subModel.getBoundingClientRect();
  const rowR = row.getBoundingClientRect();
  modelFlyEl.style.maxHeight = Math.max(80, WIN_H - 8) + 'px';   // fix114 のサブメニューと同じ窓内キャップ
  if (menu.classList.contains('subs-left')) {
    modelFlyEl.style.left = 'auto';
    modelFlyEl.style.right = Math.max(0, Math.round(menuR.right - subR.left)) + 'px';
  } else {
    modelFlyEl.style.right = 'auto';
    modelFlyEl.style.left = Math.max(0, Math.round(subR.right - menuR.left)) + 'px';
  }
  let top = Math.round(rowR.top - menuR.top) - 5;
  const maxTop = Math.max(0, WIN_H - 4 - modelFlyEl.offsetHeight - Math.round(menuR.top));
  modelFlyEl.style.top = Math.max(0, Math.min(top, maxTop)) + 'px';
}
async function showModelFly(row, name) {
  modelFlyTarget = name; modelFlyRow = row;
  const cached = modelFlyCache.get(name);
  if (cached) {
    fillModelFly(name, cached);
    modelFlyEl.hidden = false;
    positionModelFly(row);
    return;
  }
  modelFlyEl.replaceChildren();
  modelFlyAddLine(name, true);
  modelFlyAddLine('　読み込み中…', false);
  modelFlyEl.hidden = false;
  positionModelFly(row);
  if (!window.api || !api.getModelInfo) { fillModelFly(name, null); positionModelFly(row); return; }
  if (modelFlyPending.has(name)) return;
  modelFlyPending.add(name);
  let info = null;
  try { info = await api.getModelInfo(name); } catch { info = null; }
  modelFlyPending.delete(name);
  if (info) modelFlyCache.set(name, info);
  if (modelFlyTarget !== name || modelFlyEl.hidden) return;   // 別の行へ移った/閉じた後の到着は捨てる
  fillModelFly(name, info);
  if (modelFlyRow && modelFlyRow.isConnected) positionModelFly(modelFlyRow);
}
// ===== fix127: フォルダ外の現在モデル用フライアウト =====
// fix125 のフライアウトはフォルダ内の一覧行にしか付いておらず、
// フォルダ外から読み込んだ現在のモデル（ダイアログ経由・同梱
// doll.vrm 等）は情報行にホバーしても何も出なかった（ユーザー報告
// 2026-12-09）。そのモデルの情報はファイル単体パースでは引けない
// （フォルダ外のパスは main の走査対象外）が、fix119 の読み込み時
// 集計（modelInfo119）が表示中モデルの実測として保持しているので、
// それをそのまま出す。再パースしない分、表示中の実物と必ず一致
// する。集計が無い（読み込み未完了等）場合は取得失敗の表示になる。
// modelFlyTarget にはファイル名と一致しない番兵を入れ、フォルダ行の
// 取得（showModelFly）が遅れて届いても上書きしないようにする。
const MODELFLY_LOCAL = {};
function showModelFlyLocal(row) {
  modelFlyTarget = MODELFLY_LOCAL; modelFlyRow = row;
  fillModelFly(curModelName, modelInfo119, true);
  modelFlyEl.hidden = false;
  positionModelFly(row);
}
// ===== fix135: ルートメニューの収まり補正 =====
// 実機報告（2026-12-09）: 上半身/顔アップ等の低い窓で低い位置を
// 右クリックすると、メニューが下向きに開いて窓の下端からはみ出し、
// 下の項目に届かなかった。従来の showMenu のクランプは「窓の高さ
// （WIN_H）− 測定したメニューの高さ」で上へ寄せるだけだったが、
// ・メニュー実高が窓より高い場合は寄せ切れずにはみ出す
// ・横は幅 170px 決め打ちで、実幅より小さい前提だった
// という隙間があった。対策: 開くたびに実寸（offsetWidth/Height）を
// 測り、純粋関数 menuFitFor135 で「下に収まればクリック位置／
// 収まらなければ上向き（底辺＝クリック位置）／それも無理なら
// 上へずらして底辺を窓の下端に合わせる」を決める。窓より高い
// 場合は fix114 のサブメニューと同じく max-height で窓内に
// capped し、内スクロール（.menu-capped）で全項目に届かせる
// （現行の行数では窓の最低高より低いため通常は発動しない安全弁）。
// 基準の縦横は WIN_H/WIN_W と実ビューポート（innerWidth/Height）の
// 小さい方を使い、両者が食い違う状態でもはみ出さない側に倒す。
// [fix135-menu-begin] 純粋関数（単体テスト対象）
function menuFitFor135(x, y, mw, mh, viewW, viewH) {
  const capH = Math.max(80, viewH - 8);
  const capped = mh > capH;
  const h = capped ? capH : mh;
  let left = x;
  if (left + mw > viewW - 4) left = Math.max(0, viewW - 4 - mw);   // 右にはみ出す場合は左へ寄せる
  let top;
  if (y + h <= viewH - 4) top = y;                                  // 下に収まるならクリック位置
  else if (y - h >= 0 && y <= viewH - 4) top = y - h;               // 上向きに開く（底辺をクリック位置に合わせる）
  else top = Math.max(0, viewH - 4 - h);                            // 上へずらして底辺を窓の下端に合わせる
  return { left, top, subsLeft: left + mw + 200 > viewW, capped, capH };
}
// [fix135-menu-end]
let lastMenuPos = null;   // fix135: 開いた位置の記録（窓の高さが開いたまま変わった時の再フィット用）
function fitMenu(x, y) {
  const viewW = Math.min(WIN_W, window.innerWidth || WIN_W);
  const viewH = Math.min(WIN_H, window.innerHeight || WIN_H);
  menu.style.maxHeight = '';            // 前回の cap を外して自然高を測る
  menu.classList.remove('menu-capped');
  const fit = menuFitFor135(x, y, menu.offsetWidth, menu.offsetHeight, viewW, viewH);
  if (fit.capped) { menu.style.maxHeight = fit.capH + 'px'; menu.classList.add('menu-capped'); }
  menu.style.left = fit.left + 'px';
  menu.classList.toggle('subs-left', fit.subsLeft);
  menu.style.top = fit.top + 'px';
}
function showMenu(x, y) {
  setDollCursor(false);   // fix120: メニューが開いている間はハンドカーソルを戻す（メニュー側の項目カーソルが優先）
  refreshPomoMenu(); refreshTimerMenu(); refreshPoseGroupMenu(); refreshPoseLockMenu(); refreshGestureMenu(); refreshFramingMenu(); refreshUiScaleMenu();   // fix108: 「自動」の現在倍率も開くたびに最新化する。fix116: グループの ✓ は現在の選択で揃える（項目の組み直しは下の走査）
  refreshUserPoseMenu();   // fix79: 追加ポーズの削除行も開くたびに最新化する（非同期で差し込む）
  refreshPoseGroupScan();   // fix116: ポーズグループ項目も開くたびに走査し直す（フォルダ構成はアプリ外で変わるため）
  refreshModelScan();   // fix120: モデル一覧も開くたびに走査し直す（同じ理由）
  refreshFrameScan129();   // fix129: 枠の絵の一覧も開くたびに走査し直す（同じ理由）
  refreshLoopMenu(); slotDelArmed = -1; refreshSlotMenu(); refreshClipMenu();   // fix71: 動画カテゴリの項目も開くたびに最新化する。fix102: 枠の ✕ 確認状態も開き直しで解除する（refresh より前に戻す）
  poolClearArmed = false; refreshPoolMenu();   // fix96: プールを空にする確認状態は、メニューを開き直したら解除する
  favDelArmed = -1; refreshFavVideoMenu();   // fix102: ⭐動画の ✕ 確認状態も開き直しで解除し、行と追加行の状態を最新化する
  closeSubs();
  cancelMenuClose();   // fix115: 前回の離脱で保留中の「閉じる」が、開き直したメニューを閉じてしまわないようにする
  menu.hidden = false;
  lastMenuPos = { x, y };
  fitMenu(x, y);   // fix135: 実寸で測って窓内に収める（旧: 左は WIN_W-170 決め打ち＋ top の単純クランプ）
  // サブメニューを開く向き（右に開くと窓からはみ出す位置なら左開き）は
  // fitMenu 内で実幅から判定する。fix102: お気に入りをトップレベルへ
  // 戻して最大2階層になったため、必要な横幅は fix101 以前の1段分
  // （200）のまま。
  setTimeout(() => { if (!menu.hidden && lastMenuPos) fitMenu(lastMenuPos.x, lastMenuPos.y); }, 0);   // fix135: フォント等で開いた直後に実高が変わっても追随する（rAF ではなくタイマーで受ける: 描画ループの rAF 登録と競合させない）
}
urlInput.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) {
    const v = urlInput.value; urlbox.hidden = true;
    try {
      if (urlboxMode === 'timer') setTimerMinutes(v);        // fix75: 相対タイマー（分）
      else if (urlboxMode === 'sloturl') setSlotUrl(v);      // fix71: プレイリスト枠の登録（URL → 名前の2段入力）
      else if (urlboxMode === 'slotname') setSlotName(v);
      else if (urlboxMode === 'favplname') setFavPlaylistName(v);   // fix102: 「今のプレイリストをお気に入りに追加」の名前付け
      else if (urlboxMode === 'chipslotname') setChipSlotName(v);   // fix105: チップの「⭐登録」から開いた名前付け
      else addUrl(v, 'input');   // fix136: 経路ラベル（ログ用）
    } catch (err) { say('エラー: ' + err.message, 10000); }
  }
  if (e.key === 'Escape') urlbox.hidden = true;
});
addEventListener('keydown', e => { if (e.key === 'd' && document.activeElement !== urlInput) dbg.visible = !dbg.visible; });

// ===== ポインタ処理（透過窓のクリックスルー切替・ドラッグ・ホイール） =====
let lastIgnore = null, down = null, lastMove = 0;
let lastBreak = null;   // fix56: 直近の computeIgnore の内訳（setIgnore 変化時のログ用）
const setIgnore = b => {
  if (b === lastIgnore) return;
  lastIgnore = b;
  // fix56: ignore の計算結果が変化した時に、内訳つきで pointer.log に残す
  plog('setIgnore -> ' + b + (lastBreak ? ' [onUi=' + lastBreak.ui + ' onFrame=' + lastBreak.fr + ' hoverDoll=' + lastBreak.doll + ' wall=' + !!lastBreak.wall + ']' : ''));
  api.ignore(b);
};
const onUi = e => e.target.closest && e.target.closest('#menu,#urlbox,#ctlbar,#clipchip');   // fix54: バーの上ではクリックスルーにしない。fix71: 確認チップの上も同様
const onFrame = e => (e.target.closest && e.target.closest('#frame')) || (() => { const r = $('#frame').getBoundingClientRect(); return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom; })();

// fix55: ignore の要否を「座標＋その地点の要素」から決める共通関数
// （mousemove とウォッチドッグで共用する）。el はイベントの target、
// または document.elementFromPoint の結果。null の時は body で代用する。
function computeIgnore(x, y, el) {
  const ev = { target: el || document.body, clientX: x, clientY: y };
  const ui = !!onUi(ev);
  // fix135: 拾う側の判定には余白を持たせる。枠は矩形を UI_PAD_PX
  // 広げた範囲、ドールは hoverDoll（頭＋胴の球）に nearDoll（手足・
  // スカート等を含むカプセル形＋余白）を加えた範囲、壁ゾーンは
  // 上下に UI_PAD_PX 広げた範囲（プレイヤー側の横方向には広げない）。
  const fr = !!onFrame(ev) || frameHitPad(x, y, UI_PAD_PX);
  const doll = !!hoverDoll(x, y) || nearDoll(x, y);
  const wr = wallZoneRect();
  const wall = wallZoneFor137(x, y, wr) || (wr && wr.bottom > wr.top
    ? wallZoneFor137(x, y, { ...wr, top: wr.top - UI_PAD_PX, bottom: wr.bottom + UI_PAD_PX })
    : false);   // fix106: 壁側の早戻しゾーンの上ではクリックを受けられるよう透過しない。fix137: 判定は区間版（ブロック配置対応）
  lastBreak = { ui, fr, doll, wall };   // fix56: setIgnore のログに内訳を添えるための記録（判定自体は従来どおり）
  return !(ui || fr || doll || wall);
}
// fix106: 壁側の早戻しゾーンの矩形（ウィンドウ内座標）。プレイヤー左端
// より左の帯 × 枠の縦範囲。幾何の正本は layout() が決める FX / skinML /
// FB / FT / FH なので、ここでは現在の値を読むだけ（layout 前は FH=0 で
// ゾーンは空になる）。
// fix137: 左配置では帯が右の壁へ移る。区間の組み立ては
// wallZoneRect137（fix137 純粋ブロック）に一元化し、判定は
// wallZoneFor137 を使う（fix106 の wallZoneFor は旧形のまま残す）。
function wallZoneRect() {
  return wallZoneRect137(dollSide(), { fx: FX, skinML, fb: FB, ft: FT, fh: FH, videoW, winW: WIN_W });
}

// ===== fix120: ドール上のハンドカーソル =====
// ポインターがドールに乗っている間はカーソルをハンド型（CSS の
// pointer）にして「触れる」ことが見て分かるようにする（ユーザー要望
// 2026-12-09）。判定は既存のホバー判定（hoverDoll: 頭と体の判定球）を
// そのまま使い、新しい当たり判定は作らない。適用先は canvas（ドールの
// 描画要素）。プレイヤーや枠・メニューの上では、それぞれの要素が手前に
// いるため canvas のカーソルは出ない（従来どおり変えない）。
// 戻す条件: ドールから外れる／ドラッグ中／メニュー・URL入力の表示中／
// 読み込み中（ドールが見えていない）／動画だけモード（ドール非表示）。
let dollCursorOn = false;
function setDollCursor(on) {
  if (on === dollCursorOn) return;
  dollCursorOn = on;
  canvas.style.cursor = on ? 'pointer' : '';
}
function dollCursorWanted(x, y) {   // ウォッチドッグ用（mousemove 側は hitDoll を使い回す）
  if (loadGate || !menu.hidden || !urlbox.hidden) return false;
  return !!hoverDoll(x, y) || nearDoll(x, y);   // fix135: ハンドカーソルの範囲も余白つきに揃える（対面の lastNear は従来の hoverDoll のまま）
}

addEventListener('mousemove', e => {
  pointerPos = { x: e.clientX, y: e.clientY };
  try {   // fix55: ハンドラ内の例外で以降の mousemove 処理が止まらないように守る
    if (down) {
      setDollCursor(false);   // fix120: ドラッグ中はハンドカーソルを戻す
      if (!down.moved && Math.hypot(e.screenX - down.sx, e.screenY - down.sy) > 5) down.moved = true;
      if (down.moved) api.move(e.screenX - down.x, e.screenY - down.y);
      down.x = e.screenX; down.y = e.screenY; return;
    }
    const now = performance.now(); if (now - lastMove < 33) return; lastMove = now;
    const hitDoll = hoverDoll(e.clientX, e.clientY);
    if (hitDoll) lastNear = now;   // ドールに触れている間は対面姿勢を保つ
    setIgnore(computeIgnore(e.clientX, e.clientY, e.target));
    setDollCursor((hitDoll || nearDoll(e.clientX, e.clientY)) && !loadGate && menu.hidden && urlbox.hidden);   // fix120（fix134: 形の条件は廃止で削除）。fix135: カーソル範囲は拾い判定と同じ余白つきに（lastNear は hitDoll のまま）
  } catch (err) { console.error('mousemove:', err); }
});
// fix55: ウォッチドッグ。何らかの経路で ignore が実態とズレたまま固着しても、
// 最後に分かっているポインタ座標から要否を再計算して流し直し、最大0.5秒で自己回復する。
// ドラッグ中とメニュー/URL入力の表示中は、操作の邪魔にならないよう切り替えない。
setInterval(() => {
  try {
    if (down || !menu.hidden || !urlbox.hidden || !pointerPos) return;
    setIgnore(computeIgnore(pointerPos.x, pointerPos.y, document.elementFromPoint(pointerPos.x, pointerPos.y)));
    setDollCursor(dollCursorWanted(pointerPos.x, pointerPos.y));   // fix120: カーソルも最後に分かっている座標で同期し直す（メニューを閉じた直後など、マウスが動かなくても追随する）
  } catch (err) { console.error('ignore watchdog:', err); }
}, 500);
// fix56: 診断。クリック系イベントが renderer に届いているか自体を pointer.log に
// 残す。capture 段階で観測だけを行い、既存ハンドラの挙動には一切触れない
// （stopPropagation / preventDefault はしない）。mousemove は量が多すぎるので対象外。
for (const type of ['mousedown', 'mouseup', 'click', 'contextmenu']) {
  addEventListener(type, e => {
    plog('event ' + type + ' target=' + tgtName(e) + ' at ' + Math.round(e.clientX) + ',' + Math.round(e.clientY) + ' button=' + e.button);
  }, true);
}
plog('pointer instrumentation active (fix66)');
addEventListener('mousedown', e => {
  if (e.button !== 0 || onUi(e)) return;
  menu.hidden = true;
  const onDoll = !!pick(e.clientX, e.clientY) || nearDoll(e.clientX, e.clientY);   // fix135: 摘まむ開始も余白つき判定（pick が外れる細い手足・輪郭際でも掴める）
  if (!onDoll && !onFrame(e) && !frameHitPad(e.clientX, e.clientY, UI_PAD_PX)) return;   // 窓枠の範囲内 or ドールだけドラッグ可
  down = { x: e.screenX, y: e.screenY, sx: e.screenX, sy: e.screenY, moved: false, cx: e.clientX, cy: e.clientY, onDoll };
});
// ===== fix106: 壁側の早戻しゾーンのクリック =====
// 【ユーザー訂正 2026-12-08】ゾーンはプレイヤー上ではなく、プレイヤーの
// 左側の壁エリア（左マージンの帯）。プレイヤー上のクリックは従来どおり
// 再生/一時停止のみで、ここでは一切触らない。
// fix137: 左配置では「プレイヤーの外側の壁」という意味のまま、
// 帯は右側の壁エリアへ移る（幾何は wallZoneRect137 が一元管理）。
// 既存操作との競合の整理:
//   - 窓ドラッグ: ゾーンのうち枠帯の部分は従来どおり down（ドラッグ）も
//     立つ。こちらは移動量（PRESS_CLICK_PX = fix73 の isClickMove）で
//     クリックと区別し、ドラッグだったら何もしないので、窓移動は従来
//     どおりできる。帯のうち枠の外（マージン）では従来ドラッグ自体が
//     立たない（上のハンドラが早期 return する）ため競合しない。
//   - ドール: 座りポーズなどでドールが左下帯へ重なる地点は pick() で
//     除外し、従来のドール操作（ドラッグ）を優先する。ホバー/なで反応は
//     mousemove 側の処理で、クリック判定とは無関係にそのまま働く。
//   - クリックスルー: ゾーンの上では computeIgnore が透過を止める
//     （クリックを受けるため）。それ以外の場所の透過は従来どおり。
// ライブ/長さ不明の動画では矢印キーと同じガードで何もしない（壁には
// 再生/停止トグルのような代替動作が無いので、無反応が一貫した挙動）。
// ゾーンの視覚表示は置かない（矢印キーシークと同様、常時表示は家賃
// 原則に反する。操作結果はトーストで分かる）。
let wallPress = null;   // { sx, sy } 壁ゾーンでの押下（クリック判定用）
let lastWallClickAt = -1e9;
function wallRewindClick() {
  if (!player || !player.getDuration || !player.getCurrentTime) return;
  let dur = 0, cur = 0;
  try { dur = player.getDuration() || 0; cur = player.getCurrentTime() || 0; } catch { return; }
  if (!Number.isFinite(dur) || dur <= 0) return;   // ライブ等: 何もしない
  const now = performance.now();
  if (rewindClickActionFor(now, lastWallClickAt) === 'head') {   // ダブルクリック: 頭出し
    lastWallClickAt = -1e9;   // 3連打目は新しいシングルとして扱う
    apiSeek(0);
    plog('fix106 wall dblclick -> head');
    say('▶ ' + fmtSeekTime(0) + ' / ' + fmtSeekTime(dur), 1200);
    return;
  }
  lastWallClickAt = now;
  const target = keySeekTargetFor(cur, -KEY_SEEK_STEP, dur);   // シングル: −5秒（矢印キー ← と同量）
  if (target == null) return;
  apiSeek(target);
  plog('fix106 wall click -> ' + target.toFixed(1) + 's');
  say('▶ ' + fmtSeekTime(target) + ' / ' + fmtSeekTime(dur), 1200);
}
function endWallPress(e) {
  if (!wallPress) return;
  const p = wallPress;
  wallPress = null;
  if (!isClickMove(e.screenX - p.sx, e.screenY - p.sy)) return;   // ドラッグだった: 何もしない
  wallRewindClick();
}
addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  wallPress = null;
  if (onUi(e)) return;
  if (!wallZoneFor137(e.clientX, e.clientY, wallZoneRect())) return;   // fix137: 区間版の判定（帯は左配置で右壁へ移る）
  if (pick(e.clientX, e.clientY)) return;   // ドールに重なる地点は従来のドール操作を優先
  wallPress = { sx: e.screenX, sy: e.screenY };
});
addEventListener('mousemove', e => {
  if (!wallPress) return;
  if (!(e.buttons & 1)) endWallPress(e);   // mouseup を取りこぼしたら（窓外で離した等）ここで終了処理をして残留を防ぐ（fix73 の press と同じ保険）
});
addEventListener('mouseup', e => {
  if (e.button !== 0) return;
  endWallPress(e);
});
addEventListener('blur', () => { wallPress = null; });   // フォーカスを失ったら押下は打ち切る
// fix57: shield クリックの注入は「shield を一時的にすり抜けさせてから」行う。
// 従来は main が注入した合成クリックが最前面の #shield 自身にヒットし、
// shield の mousedown が down{shield:true} を再セット → 合成 mouseup が
// 再び injectClick を呼ぶ、という無限ループになっていた（fix56 の
// pointer.log で同一座標の mousedown/mouseup/click が約1ms間隔で
// 120回以上連なる形で実証済み）。合成イベントが renderer/IPC を埋め尽くし、
// 実クリックが一切効かなくなっていたのが「再生後にクリックが死ぬ」の正体。
// 対策: pointerEvents='none' で shield をすり抜けさせ、合成クリックを
// iframe（YouTube プレイヤー）まで届ける。注入後に shield を復元する。
// すり抜け中は実クリックも iframe に直接届くが、それは本来の目的
// （再生/一時停止トグル）と同じ結果なので許容する。
const shieldEl = $('#shield');
let lastInjectReqAt = -1e9, injectTimer = null, shieldRestoreTimer = null;
function requestInject(cx, cy) {
  lastInjectReqAt = performance.now();
  shieldEl.style.pointerEvents = 'none';
  clearTimeout(injectTimer);
  injectTimer = setTimeout(() => { if (api.injectClick) api.injectClick(Math.round(cx * uiScale), Math.round(cy * uiScale)); }, 60);   // shield が抜けてから注入する。fix108: 注入先（sendInputEvent）は物理px なので内部座標から掛け直す
  clearTimeout(shieldRestoreTimer);   // 連続クリック時は復元タイマーを張り直す
  shieldRestoreTimer = setTimeout(() => { shieldEl.style.pointerEvents = ''; }, 400);
}
addEventListener('mouseup', () => {
  if (down && !down.moved && down.shield) requestInject(down.cx, down.cy);   // 動画へのクリックとして注入
  down = null;
});
// 窓枠の装飾ボタン: 宝石=再生/一時停止、左右のタッセル=前/次の動画
$('#btnGem').addEventListener('click', () => toggle());
$('#btnPrev').addEventListener('click', () => { prevV(); say('前の動画'); });
$('#btnNext').addEventListener('click', () => { nextV(); say('次の動画'); });
// fix54: シンプルモードのコントロールバー。バーは動画の下・プレイヤー矩形の外にだけ置く。
// fix55: 再生/一時停止ボタン（ctlPlay）は廃止した。再生/一時停止は動画プレイヤー
// 自体のクリックでできるため（ユーザー決定）。バーに残るのは前へ/次へのみで、
// 接続先はタッセルと完全に同じ（prevV / nextV）。
// fix81: ユーザー希望でシンプルモードに限って ctlPlay を復活させた（並びは
// 前へ／再生・一時停止／次へ）。動作は fix73 の API トグル（apiTogglePlay）
// そのもので、表示（⏸/▶）は refreshCtlPlay がプレイヤー状態に同期させる
// （onStateChange／onReady／バー表示時に呼ぶ）。ビクトリアンモードは従来
// どおり宝石ボタンが担い、バー自体が出ないので影響しない。
// fix55: ネイティブ <button> はクリックでキーボードフォーカスを奪い、表示され
// 続ける限り保持する。この窓は「forward される mousemove で ignore を切り替える」
// クリックスルー運用で、フォーカス保持要素の出現後にイベントフローが変わり、
// ignore=true に固着して全面無反応になるのが fix54 の不具合の第一候補。そのため
// mousedown で preventDefault してフォーカス移動自体を防ぐ（click は発火する）。
// 念のため click 後にも blur し、フォーカスが残っていたら外す。
// fix81: 再生/一時停止ボタンの表示同期。状態を渡されればそれで、無ければ
// プレイヤーへ問い合わせて ⏸/▶ を決める（未準備なら ▶）。
function refreshCtlPlay(state) {
  const el = $('#ctlPlay');
  if (!el) return;
  let s = state;
  if (s === undefined) { try { s = player && player.getPlayerState ? player.getPlayerState() : -1; } catch { s = -1; } }
  el.textContent = ctlPlayLabelFor(s);
}
for (const [id, fn] of [
  ['#ctlPrev', () => { prevV(); say('前の動画'); }],
  ['#ctlPlay', () => {
    // 未準備・未登録の時だけ宝石ボタンと同じ説明トーストを出す toggle() に倒し、
    // それ以外は fix73 の API トグルそのものを使う。
    if (!player || !player.getPlayerState || (!cfg.videos.length && !cfg.playlist)) { toggle(); return; }
    apiTogglePlay();
    setTimeout(() => refreshCtlPlay(), 350);   // 状態通知が来ない場合の保険（通常は onStateChange が同期する）
  }],
  ['#ctlNext', () => { nextV(); say('次の動画'); }]
]) {
  const el = $(id);
  el.addEventListener('mousedown', e => e.preventDefault());
  el.addEventListener('click', e => { e.currentTarget.blur(); fn(); });
}
// ===== fix73: プレイヤー上の押下は API 方式で処理する =====
// 動画の上の透明シールド: iframeはイベントを親に渡さないため、ここで受ける。
// fix72 までは「単なるクリックは実イベントとして動画へ注入」していたが、
// 注入は iframe の活性化に1回分食われ（実質ダブルクリック）、ドラッグは
// 窓移動になってしまう問題が実機で確認された。fix73 では押下を press として
// 記録し（窓ドラッグ用の down には入れない＝プレイヤー上から窓は動かない）、
// ゾーンに応じて振り分ける:
//   body    … mouseup（移動が小さい時）に API で再生/停止（1回で効く）
//   buttons … 従来どおり mouseup で注入（音量/設定/全画面などの YouTube 内 UI）
// プレイヤー未準備の時だけ従来経路（down.shield → mouseup で注入）に倒す。
// fix74: 当初 body と buttons の間にあったシーク帯（seek）は廃止した
// （実機で機能せず、シークは矢印キー方式へ移行。下記の fix74 節を参照）。
let press = null;   // { zone, sx, sy, cx, cy }
function apiTogglePlay() {
  if (!player || !player.getPlayerState) return;
  try {
    const act = toggleActionFor(player.getPlayerState());
    plog('fix73 toggle -> ' + act);
    if (act === 'pause') { clearCoverResumePending('manual pause'); player.pauseVideo(); }   // fix114: ユーザーの明示停止でペンディングを解く
    else player.playVideo();
  } catch (err) { console.error('apiTogglePlay:', err); }
}
function apiSeek(sec) {
  try { if (player && player.seekTo) player.seekTo(sec, true); } catch (err) { console.error('apiSeek:', err); }
}
// press の終了処理（mouseup と、ボタン解放の取りこぼし検出で共用）
function endPress(e) {
  if (!press) return;
  const p = press;
  press = null;
  if (!isClickMove(e.screenX - p.sx, e.screenY - p.sy)) return;   // ドラッグだった: 何もしない（窓も動かない）
  if (p.zone === 'buttons') requestInject(p.cx, p.cy);             // ボタン行は従来の注入（fix57 の保険はそのまま）
  else apiTogglePlay();                                            // 本体クリックは API で再生/停止
}
$('#shield').addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  // fix57: 再入ガード（保険）。注入リクエスト直後 300ms 以内の mousedown は
  // 合成イベントの残響の可能性があるので press/down をセットせず無視する
  // （万一合成クリックが shield に当たってもループが点火しないように）。
  if (performance.now() - lastInjectReqAt < 300) return;
  e.stopPropagation();
  menu.hidden = true;
  if (!player || !player.getPlayerState) {   // プレイヤー未準備: 従来経路（注入）に倒す
    down = { x: e.screenX, y: e.screenY, sx: e.screenX, sy: e.screenY, moved: false, cx: e.clientX, cy: e.clientY, onDoll: false, shield: true };
    return;
  }
  const r = shieldEl.getBoundingClientRect();
  const zone = pressZoneFor(e.clientY - r.top, r.height, playerControlsValue(cfg) === 1);
  press = { zone, sx: e.screenX, sy: e.screenY, cx: e.clientX, cy: e.clientY };
  plog('fix73 press zone=' + zone + ' at ' + Math.round(e.clientX - r.left) + ',' + Math.round(e.clientY - r.top));
});
addEventListener('mousemove', e => {
  if (!press) return;
  if (!(e.buttons & 1)) { endPress(e); return; }   // mouseup を取りこぼしたら（窓外で離した等）ここで終了処理をして press の残留を防ぐ
});
addEventListener('mouseup', e => {
  if (e.button !== 0) return;
  endPress(e);
});
addEventListener('blur', () => { press = null; });   // フォーカスを失ったら押下は打ち切る
// ===== fix74→75: 矢印キー操作（シーク＋音量） =====
// ポインターがプレイヤー矩形の上に乗っていて、かつこのウィンドウに
// フォーカスがある時だけ、← で −5 秒 / → で +5 秒シークし（fix74）、
// ↑ で音量+5 / ↓ で音量−5 する（fix75。メニューの音量項目は廃止した）。
// ウィンドウがフォーカスされていなければ keydown 自体が原則届かない
// が、判定は keySeekAllowed / keyVolumeAllowed 側に集約して二重に安全に
// している（グローバルショートカット登録は使わない＝他アプリの矢印を
// 奪わない）。テキスト入力欄（URL/タイマー/枠の入力ボックス）に
// フォーカスがある時は文字編集が優先。条件を満たした時だけ
// preventDefault する。長押しは keydown リピートで連続して効く。
function pointerOverPlayer() {
  if (!pointerPos || !shieldEl) return false;
  const r = shieldEl.getBoundingClientRect();
  return pointerPos.x >= r.left && pointerPos.x <= r.right && pointerPos.y >= r.top && pointerPos.y <= r.bottom;
}
addEventListener('keydown', e => {
  const editing = editingTargetFor(document.activeElement);
  const hovering = pointerOverPlayer();
  const focused = document.hasFocus();
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {   // fix75: 音量（総時間は不要なのでプレイヤー未準備でも cfg だけは更新する）
    if (!keyVolumeAllowed({ key: e.key, focused, hovering, editing })) return;   // 条件を満たさない時は素通し
    e.preventDefault();
    const nv = keyVolumeApply(cfg.volume, keyVolumeDeltaFor(e.key));
    cfg.volume = nv; save();
    if (player && player.setVolume) { try { player.setVolume(nv); } catch { /* 未準備なら onReady で cfg から反映される */ } }
    plog('fix75 keyvol -> ' + nv);
    say('音量 ' + nv, 1200);
    return;
  }
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  if (!player || !player.getDuration) return;   // プレイヤー未準備なら何もしない
  let dur = 0;
  try { dur = player.getDuration() || 0; } catch { dur = 0; }
  const ok = keySeekAllowed({
    key: e.key,
    focused,
    hovering,
    editing,
    duration: dur,
  });
  if (!ok) return;   // 条件を満たさない時は素通し（既定動作も妨げない）
  e.preventDefault();
  let cur = 0;
  try { cur = player.getCurrentTime() || 0; } catch { cur = 0; }
  const target = keySeekTargetFor(cur, keySeekDeltaFor(e.key), dur);
  if (target == null) return;
  plog('fix74 keyseek -> ' + target.toFixed(1) + 's');
  apiSeek(target);
  say('▶ ' + fmtSeekTime(target) + ' / ' + fmtSeekTime(dur), 1200);
});
addEventListener('contextmenu', e => { e.preventDefault(); if (pick(e.clientX, e.clientY) || nearDoll(e.clientX, e.clientY) || onFrame(e) || frameHitPad(e.clientX, e.clientY, UI_PAD_PX)) showMenu(e.clientX, e.clientY); });   // fix134: 旧モード3の形の間の「全形に戻す」分岐は形の廃止で削除（常に通常のメニュー）。fix135: pick が外れる細部や枠の縁でもメニューが開くよう余白つき判定を加えた
// fix48: Ctrl+ホイールでドールサイズを 0.05 刻みで微調整（上げる=大きく、下げる=小さく）。
// Ctrl なしのホイールは何もしない。動画（iframe）の上のホイールは親に届かないので対象外。
// Web版: Ctrl+ホイールでのドールサイズ調整は無し（×1 固定）
if (api.onCtxMenu) api.onCtxMenu((x, y) => { showMenu(x / uiScale, y / uiScale); });   // iframe上の右クリック（main.jsで横取り）。fix108: main からは物理px で届くので内部座標（CSS px）へ割ってから渡す
// 隠れている間は再生を止める（家賃原則）。フルスクリーン検知は試作2で対応
// fix114: 背後（覆い）状態の間、「止める」判断は覆いロジック（モード2の
// 3分）だけが行うよう一元化した。フルスクリーンの裏に沈むと Chromium の
// occlusion 判定で document.hidden が true になり、この経路が猶予を
// 迂回して即停止していた（実機報告 2026-12-09:「全画面で一瞬で再生停止
// する場合もある」）。'autohide' 通知はポーリング経由で occlusion より
// 遅れて届くことがあるため、hidden になっても即止めず
// HIDDEN_PAUSE_DELAY_MS 待ってから判定し、覆い状態（autoHidden）なら
// 止めない。覆い以外の hidden（最小化など）は従来どおり止める（遅延の
// 分だけ後ろ倒しになる）。他の即停止経路の扱い: ポモドーロ休憩の停止は
// ユーザー自身のタイマーによる意図した停止なので対象外（覆い再開側も
// 休憩中は再開を見送る）。エラー時の自動スキップは「停止」ではなく次へ
// 進める経路なので対象外。
const HIDDEN_PAUSE_DELAY_MS = 2000;
let hiddenPauseTimer = null;
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    if (hiddenPauseTimer) { clearTimeout(hiddenPauseTimer); hiddenPauseTimer = null; }
    return;
  }
  if (hiddenPauseTimer) clearTimeout(hiddenPauseTimer);
  hiddenPauseTimer = setTimeout(() => {
    hiddenPauseTimer = null;
    if (!document.hidden) return;
    if (trayStored) { plog('fix124 hidden-pause skipped (tray stored: tray logic owns pausing)'); return; }
    if (autoHidden) { plog('fix114 hidden-pause skipped (behind cover: cover logic owns pausing)'); return; }
    // fix134: モード3「普通のウィンドウ」では、最前面を手放した結果として
    // 別アプリに完全には覆われても（occlusion で hidden になっても）
    // 止めない。モード3の仕様は「動画は再生継続」で、覆われ方は
    // Windows の自然な重なりそのものだからである（最小化されても
    // 通常のウィンドウと同じく再生は続く。止めたければモード2を使う）。
    if (frontMode() === 'video') { plog('fix134 hidden-pause skipped (normal-window mode: playback continues)'); return; }
    if (player && player.pauseVideo) { player.pauseVideo(); plog('fix114 hidden-pause applied (not behind)'); }
  }, HIDDEN_PAUSE_DELAY_MS);
});
// fix49→fix84: main が最大化/フルスクリーンを検知して後ろに回ったら、描画だけを
// 止める（loop 側で autoHidden を見て止める）。動画（音声）は止めない: 主用途は
// 作業 BGM で、作業ウィンドウを最大化するたびに音楽が止まるのは本末転倒だという
// ユーザー指摘（2026-12-08）を受け、fix84 で再生継続に変更した（旧仕様は fix49
// 以来、覆われたら player.pauseVideo() も呼んでいた。その結線だけを切った）。
// 覆われている間に動画が終わる/次へ進んでも、レジューム記録・ループ・再生
// ボタン表示などの状態管理はプレイヤーのイベント駆動でそのまま進むため、
// 描画再開時に不整合は起きない。なお本当に非表示になる場合の停止は、上の
// visibilitychange（document.hidden）側が担うが、fix114 で覆い中の
// hidden は覆いロジックの管轄になった（上の fix114 注記を参照）。
let autoHidden = false;
let trayStored = false;   // fix124: トレイ収納中か（main の 'tray-state' 通知で同期する。収納中の停止/再開は fix124 の節が担う）
if (api.onAutoHide) api.onAutoHide(h => { autoHidden = h; if (!h) resumeAfterCover(); });   // fix113: 前面へ戻ったら覆い停止ぶんの再開を試みる
if (api.onAutoHideStatus) api.onAutoHideStatus(applyAhStatus);   // fix50: 監視状態の変更通知

// ===== fix113→fix114: モード2の覆い停止と、再開ペンディング =====
// 沈んで3分を超えると main から 'cover-pause' が届く。ここで実際に
// 止めた場合だけ coverPaused を立て、前面へ戻った時に再開する。
// ユーザーが自分で止めていた動画・終了した動画は再開しない。
// fix114: 再開の設計を fix113 の「最大4回・約3秒の再送バースト」から
// 「再開ペンディングの保持」に改めた（実機で効かない時があったため）。
// ペンディングは復帰後も再生状態になるまで tickMs ごとに状態を確認し、
// 未再生なら play を送り直す。上限は pendingMs（背後にいる間は数え
// ない＝期限は見えている間の累計）。成功（再生中1/バッファリング中3）/
// 上限到達/終了(0)/ユーザーの明示操作（手動一時停止・動画切替・
// プレイヤー再読み込み）でペンディングを解く。プレイヤー未準備の間は
// 失敗に数えず待ち続ける。診断は pointer.log の fix114 cover-resume 行。
const coverResumeCfg = { tickMs: 1000, pendingMs: 30 * 1000 };
let coverPaused = false;
let coverResumePending = null;   // { deadline, sends, timer }
// fix124: 「アプリが止めた」記録はトレイ収納と共用する（止める条件・
// coverPaused の立て方・ログの形を揃え、再開側は resumeAfterCover に
// 一本化する）。覆い経由のログ文言は fix113 のまま変えない。
function pauseAsCover(source) {   // source: 'cover'（モード2の覆い停止）| 'tray'（トレイ収納）
  const tag = source === 'tray' ? 'fix124 tray-pause' : 'fix113 cover-pause';
  if (!player || !player.getPlayerState || !player.pauseVideo) { plog(tag + ': player not ready'); return; }
  let st;
  try { st = player.getPlayerState(); } catch { return; }
  if (coverPauseApplies(st)) {
    try { player.pauseVideo(); } catch { return; }
    coverPaused = true;
    plog(tag + ' applied (state was ' + st + ')');
  } else {
    plog(tag + ' skipped (state=' + st + ': not playing)');
  }
}
if (api.onCoverPause) api.onCoverPause(() => pauseAsCover('cover'));
function clearCoverResumePending(reason) {
  if (!coverResumePending) return;
  if (coverResumePending.timer) clearTimeout(coverResumePending.timer);
  coverResumePending = null;
  plog('fix114 cover-resume pending cleared (' + reason + ')');
}
function coverResumeTick() {
  const p = coverResumePending;
  if (!p) return;
  p.timer = null;
  if (autoHidden || trayStored) {   // 再び背後にいる間／トレイ収納中は送らない・期限も数えない（fix124: 収納中も「見えていない間」として同じ扱い）
    p.deadline += coverResumeCfg.tickMs;
    p.timer = setTimeout(coverResumeTick, coverResumeCfg.tickMs);
    return;
  }
  if (Date.now() > p.deadline) {
    coverResumePending = null;
    plog('fix114 cover-resume gave up (deadline ' + (coverResumeCfg.pendingMs / 1000) + 's, sends=' + p.sends + ')');
    return;
  }
  if (!player || !player.playVideo || !player.getPlayerState) {   // プレイヤー未準備は失敗に数えず待つ
    p.timer = setTimeout(coverResumeTick, coverResumeCfg.tickMs);
    return;
  }
  let st;
  try { st = player.getPlayerState(); } catch { p.timer = setTimeout(coverResumeTick, coverResumeCfg.tickMs); return; }
  if (st === 1 || st === 3) {   // 再生中/バッファリング中 = 再開できた
    coverResumePending = null;
    plog('fix114 cover-resume ok (state=' + st + ', sends=' + p.sends + ')');
    return;
  }
  if (coverResumeSkips(st)) {   // 終了した動画は再開しない
    coverResumePending = null;
    plog('fix114 cover-resume aborted (ended)');
    return;
  }
  p.sends++;
  try { player.playVideo(); } catch { /* 次の確認で拾う */ }
  p.timer = setTimeout(coverResumeTick, coverResumeCfg.tickMs);
}
function resumeAfterCover() {
  if (!coverPaused) return;
  coverPaused = false;   // 控えはここで消費する（再開しなかった場合も立て直さない）
  if (pomoState && pomoState.phase === 'break') { plog('fix114 cover-resume skipped (pomo break)'); return; }   // 休憩の一時停止（fix53）を邪魔しない。再開は休憩明けの toWork が担う
  if (player && player.getPlayerState) {   // 終了した動画はその場で見送る（未準備なら判定できないのでペンディング側に委ねる）
    let st;
    try { st = player.getPlayerState(); } catch { st = undefined; }
    if (st !== undefined && coverResumeSkips(st)) { plog('fix114 cover-resume skipped (ended)'); return; }
  }
  const now = Date.now();
  if (coverResumePending) {   // 既にペンディングがある場合は期限と送信数を立て直す
    coverResumePending.deadline = now + coverResumeCfg.pendingMs;
    coverResumePending.sends = 0;
  } else {
    coverResumePending = { deadline: now + coverResumeCfg.pendingMs, sends: 0, timer: null };
    plog('fix114 cover-resume pending (up to ' + (coverResumeCfg.pendingMs / 1000) + 's)');
  }
  if (!coverResumePending.timer) coverResumePending.timer = setTimeout(coverResumeTick, coverResumeCfg.tickMs);
}

// ===== fix124: タスクトレイ収納（renderer 側） =====
// 収納の実処理（窓を隠す・トレイアイコンの管理）は main 側。renderer
// は 'tray-state' 通知に合わせて再生だけを扱う: 収納されたら覆い
// 停止と同じ入口（pauseAsCover）で止めて coverPaused を立て、復帰
// したら resumeAfterCover（fix114 の cover-resume ペンディング）で
// 戻す。そのため「手動で一時停止していた動画・終了した動画・
// ポモドーロ休憩中は再開しない」という除外条件も、覆い復帰と
// 完全に同じになる。収納中の描画停止は loop 側の trayStored 条件
// （win.hide による document.hidden でも止まる）で担保し、
// visibilitychange の hidden-pause は trayStored の間は見送る
// （二重に止めない。止める主体は収納側に一本化する）。
if (api.onTrayState) api.onTrayState(stored => {
  trayStored = stored;
  plog('fix124 tray ' + (stored ? 'stored (pause as cover)' : 'restored (resume after cover)'));
  if (stored) pauseAsCover('tray');
  else resumeAfterCover();
});

// ===== fix133: トレイメニューからの操作と、再生状態の報告（renderer 側） =====
// トレイアイコンの常駐化（main 側）に伴い、トレイの右クリックメニュー
// から届く 'tray-cmd' を、アプリ内のボタン/メニューと全く同じ入口で
// 処理する（新しい再生ロジックは作らない）:
//   toggle-play → toggle()（宝石ボタンと同じ）
//   next / prev → nextV() / prevV()（タッセル・コントロールバーと同じ。
//     トレイ経由ではトーストは出さない）
//   frontmode   → setFrontMode()（設定・その他の3択と同じ。cfg 保存と
//     main への同期もその経路が担う）
// トレイからの明示的な一時停止は、復帰時の自動再開（cover-resume）より
// 優先する: toggle() は coverPaused を畳まないため、停止側に倒れる時
// だけ先に coverPaused を下ろしておく（fix114 の「手動一時停止は再開
// しない」を、収納中にトレイから止めた場合でも守る）。再生側に倒れる
// 時は従来どおりで、復帰時の resumeAfterCover は再生中を見て即完了する。
// 再生状態（playing / canPlay）は onReady・onStateChange・プール消去の
// たびに main へ報告し、トレイメニューのラベルと有効無効に使う。
function reportPlayState133() {
  if (!api.setPlayState) return;
  let st = -1;
  try { st = player && player.getPlayerState ? player.getPlayerState() : -1; } catch { st = -1; }
  const canPlay = !!(player && player.getPlayerState) && (cfg.videos.length > 0 || !!cfg.playlist);
  try { api.setPlayState({ playing: st === 1 || st === 3, canPlay }); } catch { /* 報告の失敗で本体を落とさない */ }
}
if (api.onTrayCmd) api.onTrayCmd((cmd, arg) => {
  plog('fix133 tray cmd: ' + cmd + (arg ? ' ' + arg : ''));
  if (cmd === 'toggle-play') {
    let st = -1;
    try { st = player && player.getPlayerState ? player.getPlayerState() : -1; } catch { st = -1; }
    if (st === 1) coverPaused = false;   // トレイからの明示停止: 復帰時に自動再開しない
    toggle();
  }
  else if (cmd === 'next') nextV();
  else if (cmd === 'prev') prevV();
  else if (cmd === 'frontmode' && ['front', 'behind', 'video'].includes(arg)) setFrontMode(arg);
  reportPlayState133();
});

// ===== fix134: モード3「普通のウィンドウ」のコンテンツ側 =====
// 旧「動画だけの形」（fix113〜fix133）は作り替えで廃止した。モード3は
// main が最前面の保持/解放を切り替えるだけで、renderer 側に形の状態は
// 一切無い（'frontshape' 通知・setVideoShape・プレイヤー矩形の通知は
// 全て削除）。描画・再生・メニューは全モード共通の通常動作のまま。

// ===== 起動 =====
// fix99: プレイヤー生成の入口（YouTube API スクリプトの追加）を、初期化の
// 他の手順から切り離す。従来は長い初期化の最後尾でスクリプトを追加して
// いたため、前段のどこか1か所で例外が出るとプレイヤーが永久に生成され
// ず、あらゆる再生操作が「プレーヤーが未準備です」になっていた（実機報告
// 2026-12-08。機序はハーネスで再現済み: getCfg の失敗や、壊れた保存値
// 〈例: videos が null〉で初期化が止まるとプレイヤー生成まで到達しない）。
// cfg を読んだ直後に API の読み込みを開始し、残りの初期化は try で守って、
// 一部が失敗してもプレイヤーとドールは出すようにする。
let ytApiRequested = false;
function ensureYouTubeApi() {
  if (ytApiRequested) return;
  ytApiRequested = true;
  p119LoadApiScript();   // fix119: 読み込み失敗は onerror→復旧試行→上限到達時トーストの経路に一本化（従来の即トーストは置換）
}
(async () => {
  try { cfg = await api.getCfg(); }
  catch (e) {   // 設定が読めなくても既定値で起動する（プレイヤーもドールも出す）
    plog('init getCfg error: ' + ((e && (e.stack || e.message)) || e));
    say('設定の読み込みに失敗しました。既定値で起動します', 8000);
    cfg = { videos: [], index: 0, volume: 50 };
  }
  // fix99: 保存値の形が壊れていても初期化が落ちないよう、入口で最低限の
  // 正規化をする（videos が配列でないと refreshPoolMenu 等が落ちる）。
  if (!Array.isArray(cfg.videos)) cfg.videos = [];
  if (!Number.isFinite(cfg.index) || cfg.index < 0 || cfg.index >= cfg.videos.length) cfg.index = 0;
  ensureYouTubeApi();   // ★ プレイヤー経路はここで確保する（以降の手順の成否に依存しない）
  // fix118: 起動時に config.json が壊れていて main がバックアップから
  // 復旧した場合は、その旨をログとトーストで知らせる（復旧が無ければ無言）。
  if (api.getCfgRecovery) {
    try {
      const rec118 = await api.getCfgRecovery();
      if (rec118) { plog('fix118: config recovered from ' + rec118.from); say('設定ファイルが壊れていたため、バックアップから復旧しました', 8000); }
    } catch { /* 取れなければ無言でよい（本体のログには main 側で残っている） */ }
  }
  try {
  await refreshFullH();   // 全身表示の高さ＝作業領域の高さを先に取る
  if (cfg.dollScale == null || cfg.modelScale == null) {   // fix48: 倍率フィールドの初期値を保存しておく（modelScale は改善5番用の保存のみ・常時1.0）
    if (cfg.dollScale == null) cfg.dollScale = 1.0;
    if (cfg.modelScale == null) cfg.modelScale = 1.0;
    save();
  }
  refreshDollScaleMenu();   // 保存済みの全体倍率をメニューのチェックに反映
  if (cfg.viewMode == null) { cfg.viewMode = 'frame'; save(); }   // fix54: 表示モードの初期値（従来の窓枠）
  refreshViewModeMenu();
  if (cfg.uiScale == null) { cfg.uiScale = 'auto'; save(); }   // fix108: 全体の大きさの初期値（自動。実効倍率は上の refreshFullH で解決済み）
  refreshUiScaleMenu();
  {   // fix116: ポーズグループの移行（cfg.poseGroup が正本。旧 cfg.poseStyle
      // のカテゴリ key / 'list:<名前>' と、さらに旧い cfg.poseMode から
      // poseGroupNormalize で移行する）と初期値。
    const migrated = poseGroupNormalize(cfg.poseGroup, cfg.poseStyle, cfg.poseMode);
    if (cfg.poseGroup !== migrated) { cfg.poseGroup = migrated; save(); }
  }
  refreshPoseGroupMenu(); refreshPoseLockMenu();
  // fix116: poses/ の初回走査（main 側のシード作成と旧 user-poses/ からの
  // 移行を含む）と、選択中グループの存在検証、グループ項目の生成を
  // モデル読み込み前に済ませておく。
  try { await refreshPoseGroupScan(); } catch { /* 取れなければメニューを開いた時に組み直す */ }
  if (cfg.gestureEnabled == null) { cfg.gestureEnabled = true; save(); }   // fix75: 仕草 ON/OFF の初期値（ON）
  refreshGestureMenu();
  // fix121: 頻度（手足／頭／ポーズ）の初期値。未設定・不正値は「普通」
  // （＝現行と等価）に直して保存する。
  if (cfg.limbFreq !== limbFreq() || cfg.headFreq !== headFreq() || cfg.poseFreq !== poseFreq()) { cfg.limbFreq = limbFreq(); cfg.headFreq = headFreq(); cfg.poseFreq = poseFreq(); save(); }
  refreshLimbFreqMenu(); refreshHeadFreqMenu(); refreshPoseFreqMenu();
  // fix113: 前面モードの初期値。旧 autoHide しか無い保存では移行規則
  // （frontModeFor: true→behind / false→front）で決め、どちらも無ければ
  // 'front'（常に最前面＝fix113 の既定）。autoHide は main の起動時
  // 読み取り用に同期しておく。
  if (cfg.frontMode == null) { cfg.frontMode = frontModeFor(cfg); save(); }
  cfg.autoHide = frontMode() !== 'front';
  refreshFrontModeMenu();
  // fix53→75: 時報/合図音の保存フィールド（いずれも既定 OFF の opt-in）。
  // 旧アラームの alarmOn / alarmTime は fix75 で使わなくなった（タイマーは
  // セッション内のみで、保存フィールドは持たない）。残っていても無害。
  if (cfg.chime == null || cfg.signalSound == null) {
    cfg.chime = !!cfg.chime; cfg.signalSound = !!cfg.signalSound;
    save();
  }
  refreshChimeMenu(); refreshTimerMenu(); refreshSigSoundMenu(); refreshPomoMenu();
  // fix139: 壊れたプレイリスト ID（'undefined' 等）の掃除。過去の流入で
  // cfg.playlist / 登録枠 / レジューム / ⭐動画に壊れた値が残っていると、
  // 読み込み失敗と「今のプレイリスト」登録での再コピーを繰り返して
  // 永遠に治らないため、起動時に一度だけ検証し、壊れた要素だけを
  // 落として保存し直す（正常なエントリには触れない）。検証自体は
  // isValidListId / playlistSlots() / favVideos() の読み出し側でも
  // 常時効いているので、ここはファイル側の実データを綺麗にする役目。
  {
    let dirty139 = false;
    if (cfg.playlist != null && !isValidListId(cfg.playlist)) { plog('fix139: cleared invalid cfg.playlist'); cfg.playlist = null; dirty139 = true; }
    if (cfg.playlistResume && !isValidListId(cfg.playlistResume.list)) { cfg.playlistResume = null; dirty139 = true; }
    if (Array.isArray(cfg.playlistSlots) && cfg.playlistSlots.some(s => s && !isValidListId(s.list))) { cfg.playlistSlots = playlistSlots(); dirty139 = true; }
    // fix140: 連続再生できない種類（mix / account）が保存に残っていると、
    // 起動のたびに自動で読み込み直して同じ無言失敗を繰り返すため掃除する
    // （fix139 以前に RD 等が cfg.playlist へ保存された実機が対象）。
    if (cfg.playlist != null && classifyListId(cfg.playlist) !== 'playlist') { plog('fix140: cleared unplayable cfg.playlist kind=' + classifyListId(cfg.playlist)); cfg.playlist = null; dirty139 = true; }
    if (cfg.playlistResume && classifyListId(cfg.playlistResume.list) !== 'playlist') { cfg.playlistResume = null; dirty139 = true; }
    if (Array.isArray(cfg.playlistSlots) && cfg.playlistSlots.some(s => s && classifyListId(s.list) !== 'playlist')) { cfg.playlistSlots = playlistSlots(); dirty139 = true; }
    if (Array.isArray(cfg.favVideos) && cfg.favVideos.some(e => !(e && typeof e.id === 'string' && /^[\w-]{11}$/.test(e.id)))) { cfg.favVideos = favVideos(); dirty139 = true; }
    if (dirty139) { save(); plog('fix139: cleaned broken playlist/favorite entries from config'); }
  }
  // fix71: 動画まわりの保存フィールド（ループは既定オフ、クリップボード検知は
  // 既定 OFF＝ユーザーが明示的に ON にする。即読み込みも既定 OFF のオプトイン。
  // プレイリスト枠は空で用意する。レジュームは再生時に自動で記録される）。
  if (cfg.loopMode == null || cfg.clipWatch == null || cfg.clipInstant == null || !Array.isArray(cfg.playlistSlots)) {
    if (cfg.loopMode == null) cfg.loopMode = 'off';
    if (cfg.clipWatch == null) cfg.clipWatch = false;
    if (cfg.clipInstant == null) cfg.clipInstant = false;
    if (!Array.isArray(cfg.playlistSlots)) cfg.playlistSlots = [];
    save();
  }
  refreshLoopMenu(); refreshSlotMenu(); refreshClipMenu(); refreshPoolMenu();   // fix96: プール項目の本数表示も読み込んだ cfg で揃える
  // fix102: ⭐動画のお気に入り行も読み込んだ cfg で揃える。favVideos()
  // 側で検証するため、保存フィールドの用意はしない（初回の追加時に
  // cfg.favVideos が作られる）。fix98 の cfg.videoLists が残っていても
  // ここでは触らない（読み込みでは無視される）。
  refreshFavVideoMenu();
  // fix72: プレイヤーの操作バーは既定で表示（未設定 = 表示として保存する）。
  if (cfg.playerControls == null) { cfg.playerControls = true; save(); }
  refreshPlayerControlsMenu();
  // fix106: 続きから再生は既定 ON（未設定 = ON として保存する）。保存位置
  // マップ（cfg.videoResume）は形だけ整えておく（壊れた値でも落ちない）。
  if (cfg.videoResumeEnabled == null) { cfg.videoResumeEnabled = true; save(); }
  if (!cfg.videoResume || typeof cfg.videoResume !== 'object' || Array.isArray(cfg.videoResume)) { cfg.videoResume = {}; save(); }
  refreshVideoResumeMenu();
  // fix117: 省電力（待機時15fps）は既定 ON（未設定 = ON として保存する）。
  if (cfg.powerSave == null) { cfg.powerSave = true; save(); }
  refreshPowerSaveMenu();
  if (api.setClipWatch) api.setClipWatch(!!cfg.clipWatch);   // 保存済みの ON/OFF を main の監視へ反映
  if (api.setFrontMode) api.setFrontMode(frontMode());   // fix113: 前面モードを main へ同期（main も起動時に cfg から読んでいる）
  if (api.getAutoHideStatus) { try { applyAhStatus(await api.getAutoHideStatus()); } catch { /* 取れなければ通知を待つ */ } }
  if (api.getLoginItem) { try { loginItem = !!(await api.getLoginItem()); } catch { /* 取れなければ OFF 表示 */ } refreshLoginMenu(); }
  if (!cfg.skinMigrated2) { cfg.frameSkin = 'victorian'; cfg.skinMigrated2 = true; save(); }   // ビクトリアン窓を正式採用したため一度だけ既定を移行
  applyFrameSkin();
  restoreUserFrame129();   // fix129: 保存済みの枠の絵を復元する（使えなければ内部で既定へフォールバック＋ログ）
  } catch (e) {   // fix99: 初期化の一部が失敗しても、プレイヤーとドールは出す
    plog('init step error: ' + ((e && (e.stack || e.message)) || e));
    say('初期化の一部でエラーが発生しました: ' + ((e && e.message) || e), 10000);
  }
  ensureYouTubeApi();
  try { if (await setVrm(await api.getVrm())) await syncModelSource(); }   // fix120: 表示中モデルの由来（メニューの ✓ 用）を同期する
  catch (e) { plog('init setVrm error: ' + ((e && (e.stack || e.message)) || e)); }
  refreshModelScan();   // fix120: モデル一覧の初回走査（メニュー側の組み直し。失敗しても無言でよい）
  refreshFrameScan129();   // fix129: 枠の絵一覧の初回走査（同上）
  requestAnimationFrame(loop);
})();

// ===== ゆーどーる Web 版: デスクトップ専用のメニュー項目を隠す（build-web.mjs が追記） =====
try { for (const k of ['タスクトレイに収納', '終了']) { if (leafEls[k]) leafEls[k].hidden = true; } } catch (e) { console.warn('yd-web: leafEls', e); }
try { for (const x of frontModeEls) x.el.hidden = true; frontNoteEl.hidden = true; loginEl.hidden = true; } catch (e) { console.warn('yd-web: front/login', e); }

// ===== ゆーどーる Web 版: クリップボードのURLをその場で再生（build-web.mjs が追記） =====
// メニュー「動画 → クリップボードのURLを再生」と、右上ドックの 📋 ボタンから呼ぶ。
// 押した瞬間にクリップボードを読み、YouTube の URL があれば確認チップを挟まず取り込んで再生する。
async function playClipboardUrl() {
  if (ydIsIOS()) return ydOpenIosPanel();   // iPhone / iPad は専用パネル（入力欄＋ペースト／再生ボタン）
  // 読めない／見つからない時はトーストで終わらせず、貼り付けパネルを開く（読み取った中身も入力欄に出す）
  if (!navigator.clipboard || !navigator.clipboard.readText) return ydOpenIosPanel('この環境ではクリップボードを直接読めません。ここにURLを貼り付けてください');
  let text = '';
  try { text = await navigator.clipboard.readText(); }
  catch { return ydOpenIosPanel('クリップボードを読めませんでした。ここに貼り付けてください（入力欄を長押し →「ペースト」）'); }
  const info = text && text.length <= 4096 ? parseYouTubeUrl(text) : null;
  if (!info || !clipInfoUsableFor(info)) return ydOpenIosPanel(text ? '読み取った内容にYouTubeのURLが見つかりません。直して「▶ 再生」を押してください' : 'クリップボードが空でした。ここに貼り付けてください', text);
  hideClipChip();
  clipMarkLoad(info);
  addUrl(info.url, 'chip');
  say('クリップボードのURLを再生します', 3000);
}
window.ydPlayClipboardUrl = playClipboardUrl;
try {
  const d = document.createElement('div'); d.textContent = 'クリップボードのURLを再生';
  d.onclick = () => { menu.hidden = true; playClipboardUrl(); };
  subVideo.insertBefore(d, leafEls['動画URLを追加'] || subVideo.firstChild);
} catch (e) { console.warn('yd-web: clip play menu', e); }

// ===== ゆーどーる Web 版: 「プレーヤーが未準備」のまま固まった時の自己復旧（build-web.mjs が追記） =====
// 準備完了にならず、復旧の見張り（fix119）も止まっている時（= 上限まで試して諦めた後など）に、
// 再生操作や URL 取り込みをきっかけに一度だけプレイヤーを作り直す。ブラウザ更新と同じ効果を、
// 画面を開いたまま得るためのもの。見張りが動いている間・準備済みの時は何もしない。
let ydLastRevive = 0;
function ydReviveIfDead() {
  if (ready || p119.stage) return;
  if (Date.now() - ydLastRevive < 20000) return;
  ydLastRevive = Date.now();
  plog('yd-web: player not ready and watchdog idle -> reloadPlayer');
  reloadPlayer();
}

// ===== ゆーどーる Web 版: 起動したら自動で再生する（build-web.mjs が追記） =====
// ブラウザは「音ありの自動再生」を止めることがある（ホーム画面に追加したアプリでは通りやすい）。
// まず音ありで試し、止められたら無音で再生を始めて、「🔇 タップで音を出す」ボタンを出す。
// 画面のどこをタップしても音が出る作りにしないのは、そのタップが動画の再生/一時停止にもなってしまうため。
// URL に ?noautoplay を付けると自動再生しない。
function ydAutoStart() {
  if (/[?&]noautoplay\b/.test(location.search)) return;
  if (!cfg.videos.length && !cfg.playlist) return;
  const playing = () => { try { const s = player.getPlayerState(); return s === 1 || s === 3; } catch { return false; } };
  setTimeout(() => {
    try {
      if (playing()) return;
      player.playVideo();
      setTimeout(() => {
        try {
          if (playing()) return;
          player.mute(); player.playVideo();
          const b = document.createElement('button');
          b.type = 'button'; b.textContent = '🔇 タップで音を出す';
          b.style.cssText = 'position:fixed;z-index:2147483000;top:calc(env(safe-area-inset-top,0px) + 10px);left:50%;transform:translateX(-50%);padding:10px 18px;border-radius:22px;border:1px solid #c9a46a;background:rgba(22,18,16,.92);color:#f0e6d8;font:15px "Yu Gothic UI",sans-serif;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.5);';
          for (const ev of ['mousedown', 'mouseup', 'mousemove', 'touchstart', 'touchmove', 'touchend', 'contextmenu', 'pointerdown', 'pointerup'])
            b.addEventListener(ev, e => e.stopPropagation());
          b.addEventListener('click', e => {
            e.stopPropagation();
            try { player.unMute(); player.setVolume(cfg.volume); if (!playing()) player.playVideo(); } catch { /* 無視 */ }
            b.remove();
          });
          document.documentElement.appendChild(b);
        } catch { /* 無視 */ }
      }, 1500);
    } catch { /* 無視 */ }
  }, 800);
}

// ===== ゆーどーる Web 版: 字幕を常に出さない（build-web.mjs が追記） =====
// YouTube は無音(ミュート)での自動再生中に字幕を自動で付けることがあり、音を出した後も残る。
// 字幕トラックが選ばれていたら API で外す。1.5秒ごとの軽い見張り。
function ydCaptionsOff() {
  try {
    if (!ready || !player || !player.getOptions) return;
    const mods = player.getOptions() || [];
    for (const m of ['captions', 'cc']) {
      if (!mods.includes(m)) continue;
      const tr = player.getOption(m, 'track');
      if (tr && tr.languageCode) { player.setOption(m, 'track', {}); player.unloadModule(m); }
    }
  } catch { /* 無視 */ }
}
setInterval(ydCaptionsOff, 1500);

// ===== ゆーどーる Web 版: iPhone / iPad 専用の「URLを貼って再生」パネル（build-web.mjs が追記） =====
// iOS の Safari は、ページからのクリップボード読み取りに確認の吹き出しが出る／通らないことがあるため、
// 入力欄＋「ペースト」「再生」ボタンを持つ専用パネルを別に出す。アプリ本体の入力欄（urlbox）は使わないので、
// ドールの操作判定には影響しない。右上の 📋 ボタンとメニューの「クリップボードのURLを再生」から開く。
// 確認用: URL の末尾に ?ios を付けると、iOS 以外の端末でもこのパネルが出る。
function ydIsIOS() {
  try {
    if (new URLSearchParams(location.search).has('ios')) return true;
    const ua = navigator.userAgent || '';
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  } catch { return false; }
}
let ydIosPanel = null;
function ydOpenIosPanel(note, prefill) {   // note: 最初に出す案内 / prefill: 入力欄へ最初から入れる文字
  if (ydIosPanel) {
    if (note) ydIosPanel.msg.textContent = note;
    if (prefill) ydIosPanel.input.value = String(prefill).slice(0, 500);
    ydIosPanel.input.focus(); return;
  }
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483000;left:50%;transform:translateX(-50%);top:calc(env(safe-area-inset-top,0px) + 60px);width:min(92vw,460px);box-sizing:border-box;padding:12px;border-radius:14px;border:1px solid #c9a46a;background:rgba(22,18,16,.96);color:#f0e6d8;font:15px "Yu Gothic UI",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.6);';
  for (const ev of ['mousedown', 'mouseup', 'mousemove', 'touchstart', 'touchmove', 'touchend', 'contextmenu', 'pointerdown', 'pointerup', 'wheel'])
    box.addEventListener(ev, e => e.stopPropagation());
  const input = document.createElement('input');
  input.type = 'text'; input.placeholder = 'YouTubeのURLを貼り付け';
  input.setAttribute('enterkeyhint', 'go'); input.setAttribute('autocomplete', 'off'); input.setAttribute('autocapitalize', 'none');
  input.setAttribute('autocorrect', 'off'); input.spellcheck = false;
  input.style.cssText = 'width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #6b6259;background:#0c0a0b;color:#f0e6d8;font-size:16px;';   // 16px 未満だと iOS が入力時に画面を拡大してしまう
  const msg = document.createElement('div');
  msg.style.cssText = 'min-height:18px;margin:6px 2px;font-size:13px;color:#c9a46a;';
  msg.textContent = note || (ydIsIOS() ? '入力欄を長押し →「ペースト」すると、そのまま再生します' : '入力欄を長押し →「ペースト」でも貼り付けられます');
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;';
  const mk = (label, grow) => {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label;
    b.style.cssText = 'padding:11px 14px;border-radius:10px;border:1px solid #c9a46a;background:#3a2a20;color:#f0e6d8;font-size:15px;' + (grow ? 'flex:1;' : '');
    return b;
  };
  const bPaste = mk('📋 ペースト', true), bGo = mk('▶ 再生', true), bClose = mk('✕', false);
  const close = () => { box.remove(); ydIosPanel = null; };
  const submit = () => {
    const text = input.value.trim();
    const info = text && text.length <= 4096 ? parseYouTubeUrl(text) : null;
    if (!info || !clipInfoUsableFor(info)) { msg.textContent = 'YouTubeのURLが見つかりません'; return; }
    close(); hideClipChip(); clipMarkLoad(info); addUrl(info.url, 'chip'); say('再生します', 3000);
  };
  bPaste.addEventListener('click', async () => {
    try {
      const t = navigator.clipboard && navigator.clipboard.readText ? await navigator.clipboard.readText() : '';
      if (t) { input.value = t; msg.textContent = '「▶ 再生」を押してください'; }
      else msg.textContent = 'クリップボードが空です。入力欄を長押し →「ペースト」してください';
    } catch { msg.textContent = '読み取れませんでした。入力欄を長押し →「ペースト」してください'; }
  });
  bGo.addEventListener('click', submit);
  input.addEventListener('input', e => { if (e.inputType === 'insertFromPaste') setTimeout(submit, 0); });   // 貼り付けた直後に、そのまま再生へ進む（手で打っている途中では動かさない）
  bClose.addEventListener('click', close);
  for (const ev of ['keydown', 'keyup']) input.addEventListener(ev, e => e.stopPropagation());   // 本体のキー操作（d で診断表示など）に奪われないように
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } else if (e.key === 'Escape') close(); });
  row.append(...(ydIsIOS() ? [bGo, bClose] : [bPaste, bGo, bClose]));   // iPhone / iPad はボタンからの読み取りが効かないので「ペースト」ボタンは出さない（長押しペースト）
  box.append(input, msg, row);
  document.documentElement.appendChild(box);
  ydIosPanel = { box, input, msg };
  if (prefill) input.value = String(prefill).slice(0, 500);
  input.focus();
}
