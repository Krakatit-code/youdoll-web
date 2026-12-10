// three.js の薄いラッパ（ゆーどーる Web 版）
//
// app.js は renderer.setPixelRatio(window.devicePixelRatio) と書いているが、
// Web 版では画面に合わせてステージ全体を拡大縮小して表示するため、
// そのままだと拡大時にドールがぼやける。そこで WebGLRenderer だけを
// 継承で包み、pixelRatio を「ステージ倍率 × 端末の devicePixelRatio」
// （上限あり）に差し替える。倍率の計算は yd-shim.js の window.__ydPixelRatio。
//
// import map で 'three' をこのファイルへ向けているので、GLTFLoader や
// three-vrm も同じ three を共有する（インスタンスは1つだけ）。
import * as T from './three.module.min.js';
export * from './three.module.min.js';

const registry = (window.__ydRenderers = window.__ydRenderers || new Set());

export class WebGLRenderer extends T.WebGLRenderer {
  constructor(params) {
    super(params);
    // three のこの版は setPixelRatio をコンストラクタ内でインスタンスに生やすので、
    // クラスのメソッドとして上書きしても効かない。生えた後のものを包み直す。
    const orig = this.setPixelRatio;
    this.setPixelRatio = (v) => {
      const f = window.__ydPixelRatio;
      return orig.call(this, typeof f === 'function' ? f(v) : v);
    };
    registry.add(this);
  }
}
