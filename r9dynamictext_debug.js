/* R9 dynamic text extension for TurboWarp.
 *
 * It rasterizes arbitrary text with the system font and adds the result as one
 * temporary costume (r9_text) on the sprite that calls it.  The costume is
 * replaced on the next render, so leaderboard names do not require any
 * per-character costumes.  Works in the unsandboxed TurboWarp desktop app.
 */
(function (Scratch) {
  "use strict";

  const COSTUME_NAME = "r9_text";

  function __dbgx(util, val) {
    try {
      const rt = (typeof Scratch !== "undefined" && Scratch.vm && Scratch.vm.runtime) || (util && util.target && util.target.runtime);
      if (!rt) return;
      const st = rt.getTargetForStage && rt.getTargetForStage();
      if (!st) return;
      const vs = st.variables || {};
      for (const k of Object.keys(vs)) {
        if (vs[k] && vs[k].name === "DBG_EXT") { vs[k].value = String(val).slice(0, 800); break; }
      }
    } catch (e) {}
  }

  function __dbga(util, val) {
    try {
      const rt = (typeof Scratch !== "undefined" && Scratch.vm && Scratch.vm.runtime) || (util && util.target && util.target.runtime);
      if (!rt) return;
      const st = rt.getTargetForStage && rt.getTargetForStage();
      if (!st) return;
      const vs = st.variables || {};
      for (const k of Object.keys(vs)) {
        if (vs[k] && vs[k].name === "DBG_API") { vs[k].value = String(val).slice(0, 800); break; }
      }
    } catch (e) {}
  }
  const FONT_FAMILY = '"Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Noto Sans CJK SC", sans-serif';
  const FONT_PIXEL_CJK = '"fzjcxs", "FZJiChuXiangSuS-R-GB", "方正基础像素", "Determination Mono", "Microsoft YaHei UI", sans-serif';
  const FONT_PIXEL_ENG = '"r9detmono", "fzjcxs", "FZJiChuXiangSuS-R-GB", "方正基础像素", "Microsoft YaHei UI", "Determination Mono", sans-serif';

  class R9DynamicText {
    getInfo() {
      return {
        id: "r9dynamictext",
        name: "临时文字",
        color1: "#3f8fd8",
        color2: "#2e6ba6",
        blocks: [
          {
            opcode: "makeCostume",
            blockType: Scratch.BlockType.COMMAND,
            text: "把文字 [TEXT] 做成临时造型，字号 [SIZE]，宽度 [WIDTH]，颜色 [COLOR]，语言 [LANG]",
            arguments: {
              TEXT: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: "排行榜",
              },
              SIZE: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 16,
              },
              WIDTH: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 210,
              },
              COLOR: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: "#e6e6e6",
              },
              LANG: {
                type: Scratch.ArgumentType.NUMBER,
                defaultValue: 1,
              },
            },
          },
          {
            opcode: "removeCostume",
            blockType: Scratch.BlockType.COMMAND,
            text: "删除临时文字造型",
          },
          {
            opcode: "textCostumeName",
            blockType: Scratch.BlockType.REPORTER,
            text: "临时文字造型名",
          },
          {
            opcode: "encodeURL",
            blockType: Scratch.BlockType.REPORTER,
            text: "URL 编码 [TEXT]",
            arguments: {
              TEXT: {
                type: Scratch.ArgumentType.STRING,
                defaultValue: "",
              },
            },
          },
        ],
      };
    }

    getTarget(util) {
      return util && util.target ? util.target : null;
    }

    removeTargetCostume(target) {
      if (!target || typeof target.getCostumes !== "function") return;
      let costumes = target.getCostumes();
      let index = costumes.findIndex((costume) => costume.name === COSTUME_NAME);
      while (index !== -1) {
        target.deleteCostume(index);
        costumes = target.getCostumes();
        index = costumes.findIndex((costume) => costume.name === COSTUME_NAME);
      }
    }

    async makeCostume(args, util) {
      __dbgx(util, "enter util=" + (!!util) + " target=" + (!!(util && util.target)) + " vm=" + (!!(typeof Scratch !== "undefined" && Scratch.vm)));
      try {
      const target = this.getTarget(util);
      __dbgx(util, "target=" + (!!target));
      if (!target) { __dbgx(util, "no target"); return; }

      const text = Scratch.Cast.toString(args.TEXT);
      const size = Math.max(8, Math.min(64, Number(args.SIZE) || 16));
      const width = Math.max(80, Math.min(320, Number(args.WIDTH) || 210));
      const color = Scratch.Cast.toString(args.COLOR) || "#e6e6e6";
      const scale = 2;
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      if (!ctx) { __dbgx(util, "no ctx"); return; }
      __dbgx(util, "ctx ok");

      const fontPx = size * scale;
      const fontFamily = Number(args.LANG) === 1 ? FONT_PIXEL_CJK : FONT_PIXEL_ENG;
      const font = `normal ${fontPx}px ${fontFamily}`;
      ctx.font = font;

      const maxTextWidth = (width - 6) * scale;
      const stripMarkers = (str) => str.replace(/[\u0001\u0002]/g, "");
      const lines = [];
      for (const paragraph of text.replace(/\r/g, "").split("\n")) {
        let line = "";
        for (const ch of Array.from(paragraph)) {
          const candidate = line + ch;
          if (line && ctx.measureText(stripMarkers(candidate)).width > maxTextWidth) {
            lines.push(line);
            line = ch;
          } else {
            line = candidate;
          }
        }
        lines.push(line);
      }
      if (lines.length === 0) lines.push("");

      const lineHeight = Math.ceil(fontPx * 1.4);
      const paddingY = Math.ceil(fontPx * 0.35);
      canvas.width = Math.ceil(width * scale);
      canvas.height = Math.max(1, lines.length * lineHeight + paddingY * 2);
      __dbgx(util, "canvas " + canvas.width + "x" + canvas.height + " lines=" + lines.length);
      ctx.font = font;
      ctx.textBaseline = "top";
      for (let i = 0; i < lines.length; i++) {
        let x = 3 * scale;
        let buf = "";
        let highlighted = false;
        const flush = () => {
          if (!buf) return;
          ctx.fillStyle = highlighted ? "#ffff00" : color;
          ctx.fillText(buf, x, paddingY + i * lineHeight);
          x += ctx.measureText(buf).width;
          buf = "";
        };
        for (const ch of Array.from(lines[i])) {
          if (ch === "\u0001") {
            flush();
            highlighted = true;
          } else if (ch === "\u0002") {
            flush();
            highlighted = false;
          } else {
            buf += ch;
          }
        }
        flush();
      }

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      if (!blob) { __dbgx(util, "noblob"); return; }
      __dbgx(util, "blob " + blob.size);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const storage = Scratch.vm.runtime.storage;
      __dbgx(util, "storage " + (!!storage) + " AssetCtor " + (storage && typeof storage.Asset));
      const asset = new storage.Asset(
        storage.AssetType.ImageBitmap,
        null,
        storage.DataFormat.PNG,
        bytes,
        true,
      );

      this.removeTargetCostume(target);
      __dbgx(util, "removed count=" + target.getCostumes().length);
      __dbgx(util, "adding");
      try {
        const avm = Scratch.vm;
        const atp = Object.getPrototypeOf(target);
        const avp = Object.getPrototypeOf(avm);
        const art = avm && avm.runtime;
        __dbga(util, "vmOwn=" + Object.keys(avm || {}).filter(k => /costume/i.test(k)).join(",") + " | vmProto=" + (avp ? Object.getOwnPropertyNames(avp).filter(k => /costume/i.test(k)).join(",") : "") + " | tp=" + (atp ? Object.getOwnPropertyNames(atp).filter(k => /costume/i.test(k)).join(",") : "") + " | rt=" + Object.keys(art || {}).filter(k => /costume|render/i.test(k)).join(",") + " | rend=" + Object.keys((art && art.renderer) || {}).filter(k => /skin|costume|bitmap/i.test(k)).join(","));
      } catch (e) { __dbga(util, "APIERR " + e); }
      const __rt = (Scratch.vm && Scratch.vm.runtime) || (util && util.target && util.target.runtime);
      const __renderer = __rt && __rt.renderer;
      __dbgx(util, "pre-skin renderer=" + (!!__renderer) + " create=" + (__renderer && typeof __renderer.createBitmapSkin));
      const __skinId = __renderer.createBitmapSkin(canvas, 2, [0, 0]);
      __dbgx(util, "skinId=" + __skinId);
      const __rs = (typeof __renderer.getSkinSize === "function" && __renderer.getSkinSize(__skinId)) || [Math.ceil(canvas.width / 2), Math.ceil(canvas.height / 2)];
      const __costume = {
        id: "r9_text_" + Date.now().toString(36),
        name: COSTUME_NAME,
        assetId: asset.assetId,
        dataFormat: "png",
        md5: asset.assetId + ".png",
        md5ext: asset.assetId + ".png",
        asset,
        bitmapResolution: 2,
        rotationCenterX: 0,
        rotationCenterY: 0,
        skinId: __skinId,
        size: [__rs[0] * 2, __rs[1] * 2],
      };
      target.addCostume(__costume, null, false);
      target.setCostume(target.getCostumes().length - 1);
      __dbgx(util, "added count=" + target.getCostumes().length + " current=" + target.currentCostume);
      } catch (err) {
        __dbgx(util, "ERR " + (err && (err.stack || err.message) || err));
      }
    }

    removeCostume(args, util) {
      this.removeTargetCostume(this.getTarget(util));
    }

    textCostumeName() {
      return COSTUME_NAME;
    }

    encodeURL(args) {
      return encodeURIComponent(Scratch.Cast.toString(args.TEXT));
    }
  }

  Scratch.extensions.register(new R9DynamicText());
})(Scratch);
