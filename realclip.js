// ==TurboWarp Plugin==
// @name True Polygon Clip (Shader/Stencil)
// @description WebGL 真裁剪 · 多边形/旋转/轴点/正选/反选 · 不改坐标不骗人
// @version 1.0
// ==/TurboWarp Plugin==


(function (Scratch) {
  const vm = Scratch.vm;
  const renderer = vm.runtime.renderer;
  const runtime = vm.runtime;
  const gl = renderer._gl || renderer.gl;
  const canvas = gl ? gl.canvas : null;
  const DEBUG_SHOW_MASK = false;

  // 全局占位：每个角色的裁剪数据
  const spriteClipData = new Map();
  function normalizeClipItem(item) {
    if (item && item.path) return item;
    if (item) return { name: "", path: item };
    return null;
  }
  function normalizeClipItems(items) {
    const out = [];
    if (!Array.isArray(items)) return out;
    for (let i = 0; i < items.length; i++) {
      const it = normalizeClipItem(items[i]);
      if (it) out.push(it);
    }
    return out;
  }
  function getPathFromItem(item) {
    return item && item.path ? item.path : item;
  }

  // 工具：旋转点（舞台坐标，不变换、不翻转）
  function rotatePoint(px, py, cx, cy, deg) {
    const rad = deg * Math.PI / 180;
    const dx = px - cx;
    const dy = py - cy;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    return {
      x: cx + dx * c - dy * s,
      y: cy + dx * s + dy * c
    };
  }
  function initShaders() {
    // 顶点着色器源码
    const vsSource = `
        attribute vec2 aPosition;
        uniform mat4 u_projectionMatrix;
        void main() {
            gl_Position = u_projectionMatrix * vec4(aPosition, 0.0, 1.0);
        }
    `;
    
    // 片段着色器源码
    const fsSource = `
        precision mediump float;
        uniform vec4 u_color;
        void main() {
            gl_FragColor = u_color;
        }
    `;
    
    // 创建着色器
    const vertexShader = createShader(gl.VERTEX_SHADER, vsSource);
    const fragmentShader = createShader(gl.FRAGMENT_SHADER, fsSource);
    
    // 创建着色器程序
    shaderProgram = gl.createProgram();
    gl.attachShader(shaderProgram, vertexShader);
    gl.attachShader(shaderProgram, fragmentShader);
    gl.linkProgram(shaderProgram);
    
    if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
        console.error('着色器程序链接失败: ' + gl.getProgramInfoLog(shaderProgram));
        return null;
    }
    
    gl.useProgram(shaderProgram);
    return shaderProgram;
  }
  function createShader(type, source) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          console.error('着色器编译失败: ' + gl.getShaderInfoLog(shader));
          gl.deleteShader(shader);
          return null;
      }
      
      return shader;
  }
  var shaderProgram = null;
  var vertexBuffer = null;
  var uProjectionLocation = null;
  var uColorLocation = null;
  var aPositionLocation = null;
  function drawPolygon(vertices, projection, color) {
    if (!gl) return;
    if (!shaderProgram){
      shaderProgram = initShaders();
    }
    if(!vertexBuffer){
      vertexBuffer = gl.createBuffer();
    }
    const data = vertices instanceof Float32Array ? vertices : new Float32Array(vertices);
    if (data.length < 6) return;
    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevArrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    gl.activeTexture(gl.TEXTURE0);
    const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    if (prevTex0) gl.bindTexture(gl.TEXTURE_2D, null);
    if (prevProgram !== shaderProgram) {
      gl.useProgram(shaderProgram);
    }
    if (!uProjectionLocation) {
      uProjectionLocation = gl.getUniformLocation(shaderProgram, "u_projectionMatrix");
    }
    if (!uColorLocation) {
      uColorLocation = gl.getUniformLocation(shaderProgram, "u_color");
    }
    if (aPositionLocation == null) {
      aPositionLocation = gl.getAttribLocation(shaderProgram, 'aPosition');
    }
    const isWebGL2 = typeof gl.bindVertexArray === "function";
    const prevVao = isWebGL2 ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : null;
    if (isWebGL2) gl.bindVertexArray(null);
    // 不要清除颜色缓冲，避免把画面清掉
    
    // 绑定顶点数据
    gl.bindBuffer(gl.ARRAY_BUFFER, vertexBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    
    // 设置顶点属性
    gl.vertexAttribPointer(aPositionLocation, 2, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(aPositionLocation);

    if (projection && uProjectionLocation) {
      gl.uniformMatrix4fv(uProjectionLocation, false, projection);
    }
    if (uColorLocation) {
      const c = color || [1, 1, 1, 1];
      gl.uniform4fv(uColorLocation, c);
    }
    
    // 绘制填充的多边形 (使用三角形扇)
    gl.drawArrays(gl.TRIANGLE_FAN, 0, data.length / 2);
    if (isWebGL2) gl.bindVertexArray(prevVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, prevArrayBuffer);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prevTex0);
    gl.activeTexture(prevActiveTex);
    if (prevProgram !== shaderProgram) {
      gl.useProgram(prevProgram);
    }
  }

  let baseDrawDrawable = null;
  let baseDrawThese = null;
  let hookInstalled = false;
  let warnedNoHook = false;

  const applyStencilAndDraw = (drawableID, drawMode, projection, opts) => {
    const target = renderer._allDrawables[drawableID];
    if (!target) {
      baseDrawThese([drawableID], drawMode, projection, opts);
      return;
    }
    const clip = spriteClipData.get(target.id);
    if (!clip) {
      baseDrawThese([drawableID], drawMode, projection, opts);
      return;
    }
    const normalItems = Array.isArray(clip.normalPaths) ? clip.normalPaths
      : (clip.normalPath ? [clip.normalPath] : []);
    const invertItems = Array.isArray(clip.invertPaths) ? clip.invertPaths
      : (clip.invertPath ? [clip.invertPath] : []);
    const normalPaths = normalItems.map(getPathFromItem);
    const invertPaths = invertItems.map(getPathFromItem);
    const hasNormal = normalPaths.some(p => p && p.length >= 6);
    const hasInvert = invertPaths.some(p => p && p.length >= 6);
    if (!hasNormal && !hasInvert) {
      baseDrawThese([drawableID], drawMode, projection, opts);
      return;
    }
    if (!renderer._hasStencil) {
      const attrs = gl.getContextAttributes && gl.getContextAttributes();
      renderer._hasStencil = !!(attrs && attrs.stencil);
    }
    if (!renderer._hasStencil) {
      baseDrawThese([drawableID], drawMode, projection, opts);
      return;
    }

    const prevBlend = gl.isEnabled(gl.BLEND);
    gl.enable(gl.STENCIL_TEST);
    const depthTestEnabled = gl.isEnabled(gl.DEPTH_TEST);
    if (depthTestEnabled) gl.disable(gl.DEPTH_TEST);
    const cullFaceEnabled = gl.isEnabled(gl.CULL_FACE);
    if (cullFaceEnabled) gl.disable(gl.CULL_FACE);
    const scissorEnabled = gl.isEnabled(gl.SCISSOR_TEST);
    if (scissorEnabled) gl.disable(gl.SCISSOR_TEST);
    gl.clearStencil(0);
    gl.stencilMask(0xFF);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.stencilMask(0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
    gl.colorMask(false, false, false, false);
    gl.depthMask(false);

    if (hasNormal) {
      for (let i = 0; i < normalPaths.length; i++) {
        const p = normalPaths[i];
        if (p && p.length >= 6) {
          drawPolygon(p, projection, [0, 0, 0, 1]);
        }
      }
      if (hasInvert) {
        gl.stencilFunc(gl.ALWAYS, 0, 0xFF);
        for (let i = 0; i < invertPaths.length; i++) {
          const p = invertPaths[i];
          if (p && p.length >= 6) {
            drawPolygon(p, projection, [0, 0, 0, 1]);
          }
        }
      }
    } else if (hasInvert) {
      for (let i = 0; i < invertPaths.length; i++) {
        const p = invertPaths[i];
        if (p && p.length >= 6) {
          drawPolygon(p, projection, [0, 0, 0, 1]);
        }
      }
    }

    if (DEBUG_SHOW_MASK) {
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.colorMask(true, true, true, true);
      gl.depthMask(false);
      if (hasNormal) {
        for (let i = 0; i < normalPaths.length; i++) {
          const p = normalPaths[i];
          if (p && p.length >= 6) {
            drawPolygon(p, projection, [1, 0, 0, 0.35]);
          }
        }
      }
      if (hasInvert) {
        for (let i = 0; i < invertPaths.length; i++) {
          const p = invertPaths[i];
          if (p && p.length >= 6) {
            drawPolygon(p, projection, [0, 0, 1, 0.35]);
          }
        }
      }
      if (!prevBlend) gl.disable(gl.BLEND);
      gl.enable(gl.STENCIL_TEST);
    }

    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    if (hasNormal) {
      gl.stencilFunc(gl.EQUAL, 1, 0xFF);
    } else {
      gl.stencilFunc(gl.EQUAL, 0, 0xFF);
    }
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);

    renderer._regionId = null;
    baseDrawThese([drawableID], drawMode, projection, opts);

    if (cullFaceEnabled) gl.enable(gl.CULL_FACE);
    if (scissorEnabled) gl.enable(gl.SCISSOR_TEST);
    if (depthTestEnabled) gl.enable(gl.DEPTH_TEST);
    if (!prevBlend) gl.disable(gl.BLEND);
    gl.disable(gl.STENCIL_TEST);
  };

  const drawTheseWithClip = (function (drawables, drawMode, projection, opts = {}) {
    if (!baseDrawThese) return;
    for (let i = 0; i < drawables.length; i++) {
      applyStencilAndDraw(drawables[i], drawMode, projection, opts);
    }
  }).bind(renderer);

  function resolveDrawDrawable() {
    if (!renderer) return null;
    if (typeof renderer._drawDrawable === "function") return renderer._drawDrawable;
    const proto = Object.getPrototypeOf(renderer);
    if (proto && typeof proto._drawDrawable === "function") return proto._drawDrawable;
    return null;
  }
  function resolveDrawThese() {
    if (!renderer) return null;
    if (typeof renderer._drawThese === "function") return renderer._drawThese;
    const proto = Object.getPrototypeOf(renderer);
    if (proto && typeof proto._drawThese === "function") return proto._drawThese;
    return null;
  }
  function installHooks() {
    if (hookInstalled) return true;
    const dd = resolveDrawDrawable();
    if (dd) {
      baseDrawDrawable = dd.bind(renderer);
      renderer._drawDrawable = function (drawableIndex = 0, drawables, drawMode, projection, opts = {}) {
        if (!baseDrawDrawable) return;
        const drawableID = drawables[drawableIndex];
        if (!baseDrawThese) baseDrawThese = resolveDrawThese()?.bind(renderer) || null;
        if (!baseDrawThese) return baseDrawDrawable(drawableIndex, drawables, drawMode, projection, opts);
        applyStencilAndDraw(drawableID, drawMode, projection, opts);
      };
    }
    const dt = resolveDrawThese();
    if (dt && !renderer.__realclip_wrapped_drawThese) {
      baseDrawThese = dt.bind(renderer);
      renderer._drawThese = drawTheseWithClip;
      renderer.__realclip_wrapped_drawThese = true;
    }
    if (!dd && !dt) return false;
    hookInstalled = true;
    return true;
  }
  if (!installHooks()) {
    if (!warnedNoHook) {
      console.warn("realclip: renderer._drawThese/_drawDrawable not available yet; will retry on PROJECT_LOADED.");
      warnedNoHook = true;
    }
    if (vm && vm.runtime && typeof vm.runtime.on === "function") {
      vm.runtime.on("PROJECT_LOADED", installHooks);
      vm.runtime.on("PROJECT_RUN_START", installHooks);
    }
    setTimeout(installHooks, 0);
  }
  if (renderer && typeof renderer.draw === "function" && !renderer.__realclip_wrapped_draw) {
    const prevDraw = renderer.draw.bind(renderer);
    renderer.draw = function () {
      if (!hookInstalled) installHooks();
      return prevDraw();
    };
    renderer.__realclip_wrapped_draw = true;
  }
  function ensurePenStencil(penSkinID) {
    if (!renderer || !gl) return;
    const skin = renderer._allSkins && renderer._allSkins[penSkinID];
    if (!skin || !skin._framebuffer) return;
    const size = skin._size || skin._nativeSize;
    if (!size) return;
    const fb = skin._framebuffer.framebuffer || skin._framebuffer;
    if (!fb) return;
    const width = size[0];
    const height = size[1];
    const cache = skin.__realclipStencil;
    if (cache && cache.framebuffer === fb && cache.width === width && cache.height === height) return;

    if (cache && cache.rb) {
      gl.deleteRenderbuffer(cache.rb);
    }

    const rb = gl.createRenderbuffer();
    if (!rb) return;
    const prevFb = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevRb = gl.getParameter(gl.RENDERBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);

    const hasPacked = typeof gl.DEPTH_STENCIL === "number" && typeof gl.DEPTH_STENCIL_ATTACHMENT === "number";
    if (hasPacked) {
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_STENCIL, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
    } else if (typeof gl.STENCIL_INDEX8 === "number") {
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.STENCIL_INDEX8, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
    } else {
      gl.bindRenderbuffer(gl.RENDERBUFFER, prevRb);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
      return;
    }

    gl.bindRenderbuffer(gl.RENDERBUFFER, prevRb);
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFb);
    skin.__realclipStencil = {rb, width, height, framebuffer: fb};
  }

  const basePenStamp = renderer && typeof renderer.penStamp === "function"
    ? renderer.penStamp.bind(renderer)
    : null;
  if (basePenStamp) {
    renderer.penStamp = function (penSkinID, stampID) {
      if (!hookInstalled) installHooks();
      ensurePenStencil(penSkinID);
      return basePenStamp(penSkinID, stampID);
    };
  }
  class RealClipExt {
    constructor() {
      this.id = "realclip";
      this.name = "多边形裁剪V3";
      this.blockColor = "#2d6bf0";
    }

    getInfo() {
      return {
        id: this.id,
        name: this.name,
        blocks: [
          {
            opcode: "setClipNamed",
            blockType: "command",
            text: "裁剪角色 [XL] [YL] 轴点 [CX] [CY] 角度 [A] 命名 [NAME]",
            arguments: {
              XL: { type: "list" },
              YL: { type: "list" },
              CX: { type: "number", defaultValue: 0 },
              CY: { type: "number", defaultValue: 0 },
              A:  { type: "number", defaultValue: 0 },
              NAME: { type: "string", defaultValue: "clip1" }
            }
          },
          {
            opcode: "setClipInvertNamed",
            blockType: "command",
            text: "反选裁剪角色 [XL] [YL] 轴点 [CX] [CY] 角度 [A] 命名 [NAME]",
            arguments: {
              XL: { type: "list" },
              YL: { type: "list" },
              CX: { type: "number", defaultValue: 0 },
              CY: { type: "number", defaultValue: 0 },
              A:  { type: "number", defaultValue: 0 },
              NAME: { type: "string", defaultValue: "clip1" }
            }
          },
          {
            opcode: "clearClip",
            blockType: "command",
            text: "清除角色裁剪"
          },
          {
            opcode: "clearClipNormal",
            blockType: "command",
            text: "清除角色正选裁剪"
          },
          {
            opcode: "clearClipInvert",
            blockType: "command",
            text: "清除角色反选裁剪"
          },
          {
            opcode: "clearClipNormalByName",
            blockType: "command",
            text: "清除角色正选裁剪 [NAME]",
            arguments: {
              NAME: { type: "string", defaultValue: "clip1" }
            }
          },
          {
            opcode: "clearClipInvertByName",
            blockType: "command",
            text: "清除角色反选裁剪 [NAME]",
            arguments: {
              NAME: { type: "string", defaultValue: "clip1" }
            }
          },
          {
            opcode: "getClipNormalPointByName",
            blockType: "reporter",
            text: "获取角色正选裁剪 [NAME] 的第 [P] 点",
            arguments: {
              NAME: { type: "string", defaultValue: "clip1" },
              P: { type: "number", defaultValue: 1 }
            }
          },
          {
            opcode: "getClipInvertPointByName",
            blockType: "reporter",
            text: "获取角色反选裁剪 [NAME] 的第 [P] 点",
            arguments: {
              NAME: { type: "string", defaultValue: "clip1" },
              P: { type: "number", defaultValue: 1 }
            }
          }
        ]
      };
    }

    _updateClip(args, util, mode, name) {
      const target = renderer._allDrawables[util.target.drawableID];
      if (!target) return;
      const readList = (v) => {
        if (Array.isArray(v)) return v;
        if (v && typeof v === "object" && Array.isArray(v.value)) return v.value;
        return String(v ?? "").trim().split(/\s+/).filter(s => s.length);
      };
      const xl = readList(args.XL);
      const yl = readList(args.YL);
      const cx = args.CX;
      const cy = args.CY;
      const ang = args.A;
      const n = Math.min(xl.length, yl.length);
      if (n < 3) return;

      const path = [];
      for (let i = 0; i < n; i++) {
        const p = rotatePoint(Number(xl[i]), Number(yl[i]), cx, cy, ang);
        path.push(p.x, p.y);
      }

      const prev = spriteClipData.get(target.id) || {};
      const next = {
        normalPaths: normalizeClipItems(Array.isArray(prev.normalPaths) ? prev.normalPaths
          : (prev.normalPath ? [prev.normalPath] : [])),
        invertPaths: normalizeClipItems(Array.isArray(prev.invertPaths) ? prev.invertPaths
          : (prev.invertPath ? [prev.invertPath] : []))
      };
      const item = { name: String(name ?? ""), path: new Float32Array(path) };
      if (mode === "invert") {
        next.invertPaths.push(item);
      } else {
        next.normalPaths.push(item);
      }
      spriteClipData.set(target.id, next);
      renderer.dirty = true;
      if (typeof target.emitVisualChange === "function") {
        target.emitVisualChange();
      }
      if (target.runtime && typeof target.runtime.requestRedraw === "function") {
        target.runtime.requestRedraw();
        target.runtime.requestTargetsUpdate(target);
      } else if (vm && vm.runtime) {
        vm.runtime.requestRedraw();
        vm.runtime.requestTargetsUpdate(target);
      }
    }

    setClipNamed(args, util) {
      this._updateClip(args, util, "normal", args.NAME);
    }

    setClipInvertNamed(args, util) {
      this._updateClip(args, util, "invert", args.NAME);
    }

    clearClip(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (t) spriteClipData.delete(t.id);
      if (t) {
        renderer.dirty = true;
        if (typeof t.emitVisualChange === "function") {
          t.emitVisualChange();
        }
        if (t.runtime && typeof t.runtime.requestRedraw === "function") {
          t.runtime.requestRedraw();
          t.runtime.requestTargetsUpdate(t);
        } else if (vm && vm.runtime) {
          vm.runtime.requestRedraw();
          vm.runtime.requestTargetsUpdate(t);
        }
      }
    }

    clearClipNormal(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return;
      const prev = spriteClipData.get(t.id);
      if (!prev) return;
      const hasNormal = (Array.isArray(prev.normalPaths) && prev.normalPaths.length > 0) || !!prev.normalPath;
      if (!hasNormal) return;
      const next = {
        normalPaths: [],
        invertPaths: Array.isArray(prev.invertPaths) ? prev.invertPaths
          : (prev.invertPath ? [prev.invertPath] : [])
      };
      if (next.invertPaths.length === 0) {
        spriteClipData.delete(t.id);
      } else {
        spriteClipData.set(t.id, next);
      }
      renderer.dirty = true;
      if (typeof t.emitVisualChange === "function") {
        t.emitVisualChange();
      }
      if (t.runtime && typeof t.runtime.requestRedraw === "function") {
        t.runtime.requestRedraw();
        t.runtime.requestTargetsUpdate(t);
      } else if (vm && vm.runtime) {
        vm.runtime.requestRedraw();
        vm.runtime.requestTargetsUpdate(t);
      }
    }

    clearClipInvert(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return;
      const prev = spriteClipData.get(t.id);
      if (!prev) return;
      const hasInvert = (Array.isArray(prev.invertPaths) && prev.invertPaths.length > 0) || !!prev.invertPath;
      if (!hasInvert) return;
      const next = {
        normalPaths: Array.isArray(prev.normalPaths) ? prev.normalPaths
          : (prev.normalPath ? [prev.normalPath] : []),
        invertPaths: []
      };
      if (next.normalPaths.length === 0) {
        spriteClipData.delete(t.id);
      } else {
        spriteClipData.set(t.id, next);
      }
      renderer.dirty = true;
      if (typeof t.emitVisualChange === "function") {
        t.emitVisualChange();
      }
      if (t.runtime && typeof t.runtime.requestRedraw === "function") {
        t.runtime.requestRedraw();
        t.runtime.requestTargetsUpdate(t);
      } else if (vm && vm.runtime) {
        vm.runtime.requestRedraw();
        vm.runtime.requestTargetsUpdate(t);
      }
    }

    clearClipNormalByName(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return;
      const prev = spriteClipData.get(t.id);
      if (!prev) return;
      const normalPaths = normalizeClipItems(Array.isArray(prev.normalPaths) ? prev.normalPaths
        : (prev.normalPath ? [prev.normalPath] : []));
      const invertPaths = normalizeClipItems(Array.isArray(prev.invertPaths) ? prev.invertPaths
        : (prev.invertPath ? [prev.invertPath] : []));
      const name = String(args.NAME ?? "");
      const nextNormal = normalPaths.filter(it => !(it && it.name === name));
      if (nextNormal.length === normalPaths.length) return;
      if (nextNormal.length === 0 && invertPaths.length === 0) {
        spriteClipData.delete(t.id);
      } else {
        spriteClipData.set(t.id, { normalPaths: nextNormal, invertPaths });
      }
      renderer.dirty = true;
      if (typeof t.emitVisualChange === "function") {
        t.emitVisualChange();
      }
      if (t.runtime && typeof t.runtime.requestRedraw === "function") {
        t.runtime.requestRedraw();
        t.runtime.requestTargetsUpdate(t);
      } else if (vm && vm.runtime) {
        vm.runtime.requestRedraw();
        vm.runtime.requestTargetsUpdate(t);
      }
    }

    clearClipInvertByName(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return;
      const prev = spriteClipData.get(t.id);
      if (!prev) return;
      const normalPaths = normalizeClipItems(Array.isArray(prev.normalPaths) ? prev.normalPaths
        : (prev.normalPath ? [prev.normalPath] : []));
      const invertPaths = normalizeClipItems(Array.isArray(prev.invertPaths) ? prev.invertPaths
        : (prev.invertPath ? [prev.invertPath] : []));
      const name = String(args.NAME ?? "");
      const nextInvert = invertPaths.filter(it => !(it && it.name === name));
      if (nextInvert.length === invertPaths.length) return;
      if (normalPaths.length === 0 && nextInvert.length === 0) {
        spriteClipData.delete(t.id);
      } else {
        spriteClipData.set(t.id, { normalPaths, invertPaths: nextInvert });
      }
      renderer.dirty = true;
      if (typeof t.emitVisualChange === "function") {
        t.emitVisualChange();
      }
      if (t.runtime && typeof t.runtime.requestRedraw === "function") {
        t.runtime.requestRedraw();
        t.runtime.requestTargetsUpdate(t);
      } else if (vm && vm.runtime) {
        vm.runtime.requestRedraw();
        vm.runtime.requestTargetsUpdate(t);
      }
    }

    _serializePaths(paths) {
      if (!Array.isArray(paths) || paths.length === 0) return "[]";
      const out = [];
      for (let i = 0; i < paths.length; i++) {
        const p = getPathFromItem(paths[i]);
        if (!p || p.length < 2) continue;
        const poly = [];
        for (let j = 0; j + 1 < p.length; j += 2) {
          poly.push([Number(p[j]), Number(p[j + 1])]);
        }
        if (poly.length > 0) out.push(poly);
      }
      return JSON.stringify(out);
    }

    _getPointFromPath(path, pointIndex) {
      if (!path || path.length < 2) return "[]";
      const idx = (Math.floor(Number(pointIndex)) - 1) * 2;
      if (!(idx >= 0 && idx + 1 < path.length)) return "[]";
      return JSON.stringify([Number(path[idx]), Number(path[idx + 1])]);
    }

    _findItemByName(items, name) {
      const targetName = String(name ?? "");
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it && it.name === targetName) return it;
      }
      return null;
    }

    getClipNormalPointByName(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return "[]";
      const prev = spriteClipData.get(t.id);
      if (!prev) return "[]";
      const normalItems = normalizeClipItems(Array.isArray(prev.normalPaths) ? prev.normalPaths
        : (prev.normalPath ? [prev.normalPath] : []));
      const item = this._findItemByName(normalItems, args.NAME);
      if (!item) return "[]";
      const p = getPathFromItem(item);
      return this._getPointFromPath(p, args.P);
    }

    getClipInvertPointByName(args, util) {
      const t = renderer._allDrawables[util.target.drawableID];
      if (!t) return "[]";
      const prev = spriteClipData.get(t.id);
      if (!prev) return "[]";
      const invertItems = normalizeClipItems(Array.isArray(prev.invertPaths) ? prev.invertPaths
        : (prev.invertPath ? [prev.invertPath] : []));
      const item = this._findItemByName(invertItems, args.NAME);
      if (!item) return "[]";
      const p = getPathFromItem(item);
      return this._getPointFromPath(p, args.P);
    }
  }

  Scratch.extensions.register(new RealClipExt());
})(Scratch);
