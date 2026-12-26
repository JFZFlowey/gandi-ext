/* R9 in-game rename dialog for TurboWarp.
 *
 * Shows a small centered DOM dialog with a text input instead of Scratch's
 * bottom "ask and wait" bar.  The `open` command resolves after the dialog is
 * confirmed or cancelled; `result` returns the chosen name.
 */
(function (Scratch) {
  "use strict";

  const FONT_FAMILY =
    '"Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI", "Noto Sans CJK SC", sans-serif';

  function stageCenter() {
    const canvases = Array.from(document.querySelectorAll("canvas"));
    const stage =
      canvases.find((c) => c.width === 480 && c.height === 360) ||
      canvases.find((c) => c.getBoundingClientRect().width > 300);
    if (stage) {
      const rect = stage.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return { x: window.innerWidth / 2, y: window.innerHeight / 2 };
  }

  class R9NameInput {
    constructor() {
      this._result = "";
      this._cleanup = null;
    }

    getInfo() {
      return {
        id: "r9nameinput",
        name: "改名输入",
        color1: "#3f8fd8",
        color2: "#2e6ba6",
        blocks: [
          {
            opcode: "open",
            blockType: Scratch.BlockType.COMMAND,
            text: "在游戏内弹窗输入新名字，默认 [DEFAULT]",
            arguments: {
              DEFAULT: { type: Scratch.ArgumentType.STRING, defaultValue: "玩家" },
            },
          },
          {
            opcode: "result",
            blockType: Scratch.BlockType.REPORTER,
            text: "改名输入结果",
          },
        ],
      };
    }

    async open(args) {
      if (this._cleanup) this._cleanup();
      let previous = Scratch.Cast.toString(args.DEFAULT) || "玩家";
      try {
        const p = window.__r9p2p;
        if (p && typeof p.getDefaultName === "function" && String(previous).trim() === "玩家") {
          const suggested = p.getDefaultName();
          if (suggested) previous = suggested;
        }
      } catch (_e) {}
      this._result = previous;
      const center = stageCenter();

      return new Promise((resolve) => {
        const overlay = document.createElement("div");
        overlay.id = "r9-name-input";
        overlay.setAttribute("role", "dialog");
        overlay.setAttribute("aria-label", "改名");
        overlay.style.cssText = [
          "position:fixed",
          "left:" + Math.round(center.x) + "px",
          "top:" + Math.round(center.y) + "px",
          "transform:translate(-50%,-50%)",
          "width:360px",
          "max-width:calc(100vw - 40px)",
          "box-sizing:border-box",
          "padding:18px 20px 16px",
          "background:#111",
          "border:2px solid #e6e6e6",
          "border-radius:3px",
          "box-shadow:0 0 0 9999px rgba(0,0,0,.55),0 0 24px rgba(0,0,0,.8)",
          "z-index:2147483647",
          "color:#f2f2f2",
          "font-family:" + FONT_FAMILY,
          "text-align:left",
        ].join(";");

        const title = document.createElement("div");
        title.textContent = "改名";
        title.style.cssText = "font-size:26px;line-height:1.25;margin:0 0 10px;color:#fff;";
        overlay.appendChild(title);

        const hint = document.createElement("div");
        hint.textContent = "输入新名字（最多16个字，不能和其他玩家重名）";
        hint.style.cssText = "font-size:13px;color:#c8c8c8;margin:0 0 6px;";
        overlay.appendChild(hint);

        let myId = "";
        try {
          if (window.__r9p2p && typeof window.__r9p2p.getMyId === "function") {
            myId = String(window.__r9p2p.getMyId() || "");
          }
        } catch (_e) {}
        let idHidden = true;
        const maskId = (value) => {
          const s = String(value || "");
          if (!s) return "（未生成）";
          return s.slice(0, 2) + "*".repeat(Math.max(1, s.length - 2));
        };
        const idDisplayText = () => "我的玩家ID：" + (idHidden ? maskId(myId) : (myId || "（未生成）"));
        const idRow = document.createElement("div");
        idRow.id = "r9-name-myid-row";
        idRow.style.cssText =
          "display:flex;align-items:center;gap:8px;margin:0 0 8px;font-size:12px;color:#bfd9ef;";
        const idText = document.createElement("span");
        idText.id = "r9-name-myid";
        idText.textContent = idDisplayText();
        idText.style.cssText = "user-select:text;-webkit-user-select:text;";
        const toggleIdBtn = document.createElement("button");
        toggleIdBtn.id = "r9-name-toggle-id";
        toggleIdBtn.type = "button";
        toggleIdBtn.textContent = "显示ID";
        toggleIdBtn.style.cssText =
          "font-family:inherit;font-size:12px;padding:2px 8px;background:#2b3a2b;color:#d7ecd7;border:1px solid #6b926b;border-radius:2px;cursor:pointer;";
        const copyIdBtn = document.createElement("button");
        copyIdBtn.id = "r9-name-copy-id";
        copyIdBtn.type = "button";
        copyIdBtn.textContent = "复制ID";
        copyIdBtn.style.cssText =
          "font-family:inherit;font-size:12px;padding:2px 8px;background:#243b53;color:#cfe6ff;border:1px solid #5d86a8;border-radius:2px;cursor:pointer;";
        toggleIdBtn.addEventListener("click", () => {
          idHidden = !idHidden;
          idText.textContent = idDisplayText();
          toggleIdBtn.textContent = idHidden ? "显示ID" : "隐藏ID";
        });
        idRow.appendChild(toggleIdBtn);
        idRow.appendChild(idText);
        idRow.appendChild(copyIdBtn);
        overlay.appendChild(idRow);

        const input = document.createElement("input");
        input.id = "r9-name-input-field";
        input.type = "text";
        input.maxLength = 16;
        input.autocomplete = "off";
        input.setAttribute("enterkeyhint", "done");
        input.value = previous;
        input.setAttribute("aria-label", "新名字");
        input.style.cssText = [
          "display:block",
          "width:100%",
          "box-sizing:border-box",
          "font-family:" + FONT_FAMILY,
          "font-size:18px",
          "line-height:1.4",
          "padding:7px 9px",
          "background:#1c1c1c",
          "border:2px solid #d8d8d8",
          "color:#fff",
          "outline:none",
        ].join(";");
        overlay.appendChild(input);

        const error = document.createElement("div");
        error.id = "r9-name-error";
        error.setAttribute("role", "alert");
        error.setAttribute("aria-live", "polite");
        error.style.cssText = "display:none;font-size:13px;color:#ff8a8a;margin:6px 0 0;line-height:1.4;";
        overlay.appendChild(error);

        const claimBtn = document.createElement("button");
        claimBtn.id = "r9-name-claim";
        claimBtn.type = "button";
        claimBtn.textContent = "认领这份旧档";
        claimBtn.style.cssText =
          "display:none;font-family:inherit;font-size:14px;padding:6px 12px;margin-top:8px;background:#1f5f99;color:#fff;border:1px solid #9cc7ee;border-radius:2px;cursor:pointer;";
        overlay.appendChild(claimBtn);

        const oldIdInput = document.createElement("input");
        oldIdInput.id = "r9-name-oldid";
        oldIdInput.type = "text";
        oldIdInput.maxLength = 32;
        oldIdInput.autocomplete = "off";
        oldIdInput.placeholder = "旧玩家ID（形如 p-123456）";
        oldIdInput.style.cssText = [
          "display:none",
          "width:100%",
          "box-sizing:border-box",
          "margin-top:8px",
          "font-family:" + FONT_FAMILY,
          "font-size:15px",
          "line-height:1.4",
          "padding:6px 8px",
          "background:#1c1c1c",
          "border:2px solid #5d86a8",
          "color:#fff",
          "outline:none",
        ].join(";");
        overlay.appendChild(oldIdInput);

        let copyTimer = null;
        copyIdBtn.addEventListener("click", async () => {
          if (!myId) return;
          let copied = false;
          try {
            await navigator.clipboard.writeText(myId);
            copied = true;
          } catch (_e) {}
          if (!copied) {
            try {
              const ta = document.createElement("textarea");
              ta.value = myId;
              ta.style.cssText = "position:fixed;left:-9999px;top:0;";
              document.body.appendChild(ta);
              ta.select();
              copied = document.execCommand("copy");
              ta.remove();
            } catch (_e) {}
          }
          copyIdBtn.textContent = copied ? "已复制" : "复制失败";
          clearTimeout(copyTimer);
          copyTimer = setTimeout(() => { copyIdBtn.textContent = "复制ID"; }, 1500);
        });

        let conflict = null;
        const hideClaim = () => {
          conflict = null;
          claimBtn.style.display = "none";
          oldIdInput.style.display = "none";
          oldIdInput.value = "";
        };
        const showError = (message) => {
          error.textContent = message || "";
          error.style.display = message ? "block" : "none";
        };
        const getConflictInfo = (name) => {
          try {
            const p = window.__r9p2p;
            if (p && typeof p.getNameConflictInfo === "function") {
              return p.getNameConflictInfo({ NAME: name }) || { status: "free" };
            }
            if (p && typeof p.isNameTaken === "function") {
              return { status: p.isNameTaken({ NAME: name }) ? "taken" : "free" };
            }
          } catch (_e) {}
          return { status: "free" };
        };
        input.addEventListener("input", () => {
          hideClaim();
          showError("");
        });
        oldIdInput.addEventListener("input", () => showError(""));

        const showMobileKeyboard = () => {
          try {
            if (window.R9Android && typeof window.R9Android.showKeyboard === "function") {
              window.R9Android.showKeyboard();
            }
          } catch (_e) {}
        };
        input.addEventListener("pointerdown", () => {
          setTimeout(() => {
            try { input.focus(); } catch (_e) {}
            showMobileKeyboard();
          }, 0);
        });
        input.addEventListener("focus", () => {
          setTimeout(showMobileKeyboard, 80);
        });
        oldIdInput.addEventListener("pointerdown", () => {
          setTimeout(() => {
            try { oldIdInput.focus(); } catch (_e) {}
            showMobileKeyboard();
          }, 0);
        });
        oldIdInput.addEventListener("focus", () => {
          setTimeout(showMobileKeyboard, 80);
        });

        const footer = document.createElement("div");
        footer.style.cssText =
          "display:flex;align-items:center;justify-content:space-between;margin-top:12px;gap:8px;";
        const keysHint = document.createElement("div");
        keysHint.textContent = "Enter 确定  Esc 取消";
        keysHint.style.cssText = "font-size:12px;color:#a8a8a8;white-space:nowrap;";
        footer.appendChild(keysHint);

        const btnWrap = document.createElement("div");
        btnWrap.style.cssText = "display:flex;gap:8px;";

        const cancelBtn = document.createElement("button");
        cancelBtn.id = "r9-name-cancel";
        cancelBtn.type = "button";
        cancelBtn.textContent = "取消";
        cancelBtn.style.cssText =
          "font-family:inherit;font-size:15px;padding:5px 14px;background:#2a2a2a;color:#ddd;border:1px solid #888;border-radius:2px;cursor:pointer;";
        const okBtn = document.createElement("button");
        okBtn.id = "r9-name-confirm";
        okBtn.type = "button";
        okBtn.textContent = "确定";
        okBtn.style.cssText =
          "font-family:inherit;font-size:15px;padding:5px 14px;background:#444;color:#fff;border:1px solid #ddd;border-radius:2px;cursor:pointer;";
        btnWrap.appendChild(cancelBtn);
        btnWrap.appendChild(okBtn);
        footer.appendChild(btnWrap);
        overlay.appendChild(footer);

        let done = false;
        const cleanup = () => {
          window.removeEventListener("keydown", onKeyDown, true);
          if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
          if (this._cleanup === cleanup) this._cleanup = null;
        };
        const normalizedName = (value) => {
          let name = String(value == null ? "" : value)
            .replace(/[\r\n]+/g, " ")
            .trim()
            .slice(0, 16);
          if (!name) name = previous;
          return name;
        };
        const finish = (value) => {
          if (done) return;
          done = true;
          this._result = normalizedName(value);
          cleanup();
          resolve();
        };
        const tryFinish = () => {
          const name = normalizedName(input.value);
          const info = getConflictInfo(name);
          if (info.status === "placeholder") {
            hideClaim();
            if (info.suggested) {
              input.value = info.suggested;
              input.select();
            }
            showError("“玩家”是默认占位名，已填入可用的默认名；也可以改成别的名字。");
            return;
          }
          if (info.status === "taken") {
            conflict = info;
            let message = "这个名字已有一份旧记录";
            if (info.summary) message += "：" + info.summary;
            message += "。如果这是你的旧档，请输入旧玩家ID后点“认领这份旧档”；不是就换一个名字。";
            showError(message);
            claimBtn.style.display = "inline-block";
            oldIdInput.style.display = "block";
            try { oldIdInput.focus(); } catch (_e) {}
            return;
          }
          hideClaim();
          finish(input.value);
        };
        claimBtn.addEventListener("click", () => {
          if (!conflict) return;
          const code = String(oldIdInput.value || "").trim().toLowerCase();
          if (!code || code !== String(conflict.id || "").toLowerCase()) {
            showError("旧玩家ID不正确。请到旧设备/旧版本的改名界面查看“我的玩家ID”。");
            return;
          }
          let ok = false;
          try {
            const p = window.__r9p2p;
            if (p && typeof p.claimOldName === "function") {
              ok = !!p.claimOldName({ NAME: normalizedName(input.value), ID: conflict.id, CODE: code });
            }
          } catch (_e) {}
          if (!ok) {
            showError("认领失败：旧玩家ID不正确，或这份旧记录已经不在了");
            return;
          }
          finish(input.value);
        });
        const onKeyDown = (event) => {
          if (event.isComposing) {
            event.stopImmediatePropagation();
            return;
          }
          const editing =
            event.target === input ||
            event.target === oldIdInput ||
            (event.target && (event.target.id === "r9-name-input-field" || event.target.id === "r9-name-oldid"));
          if (editing) {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopImmediatePropagation();
              if (event.target === oldIdInput && claimBtn.style.display !== "none") {
                claimBtn.click();
              } else {
                tryFinish();
              }
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopImmediatePropagation();
              finish(previous);
            }
            event.stopImmediatePropagation();
            return;
          }
          const key = String(event.key).toLowerCase();
          if (key === "z") {
            event.preventDefault();
            event.stopImmediatePropagation();
            tryFinish();
          } else if (key === "x" || event.key === "Escape") {
            event.preventDefault();
            event.stopImmediatePropagation();
            finish(previous);
          } else {
            event.stopImmediatePropagation();
          }
        };

        okBtn.addEventListener("click", tryFinish);
        cancelBtn.addEventListener("click", () => finish(previous));
        window.addEventListener("keydown", onKeyDown, true);
        this._cleanup = cleanup;

        document.body.appendChild(overlay);
        setTimeout(() => {
          input.focus();
          input.select();
          showMobileKeyboard();
        }, 0);
      });
    }

    result() {
      return this._result;
    }
  }

  Scratch.extensions.register(new R9NameInput());
})(Scratch);
