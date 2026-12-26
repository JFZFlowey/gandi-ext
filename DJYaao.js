// Name: All At Once
// ID: DJYaao
// Description: Run blocks immediately.
// By: _DestrainJurY_ <https://space.bilibili.com/302475547>
(function (Scratch) {
  "use strict";
  Scratch.translate.setup({
    zh: {
      allAtOnce: '一帧执行',
    }
  });
  const vm = Scratch.vm;
  const runtime = vm.runtime;
  class extension {
    getInfo() {
      return {
        blocks: [
          {
            blockType: Scratch.BlockType.LABEL,
            text: "By:_DestrainJurY_",
          },
          {
            opcode: "allAtOnce",
            blockType: Scratch.BlockType.CONDITIONAL,
            text: Scratch.translate({ id: 'allAtOnce', default: "all at once"}),
          },
        ],
        name: Scratch.translate({ id: 'allAtOnce', default: "All At Once"}),
        id: "DJYaao",
        color1: "#FFAB19",
        color2: "#EC9C13",
        color3: "#CF8B17",
      }
    }
    allAtOnce(args, util) {
      const compilerOptions = runtime.compilerOptions.enabled;
      runtime.compilerOptions.enabled = false;
      const target = util.thread.ogTarget ? util.thread.ogTarget : util.target;
      const thread = runtime._pushThread(util.thread.blockContainer.getBranch(util.thread.peekStack(), 1), target, {stackClick: false });
      if (util.thread.ogTarget) {
        thread.target = util.target;
        thread.ogTarget = target;
      }
      thread.goToNextBlock = () => {
        thread.reuseStackForNextBlock(target.blocks.getNextBlock(thread.peekStack()));
      }
      thread.peekStackFrame().warpMode = true;
      Object.keys(util.thread).forEach(key => {
        if (!(key in thread)) thread[key] = util.thread[key];
      });
      Object.keys(util.thread.stackFrames[0]).forEach(key => {
        if (!(key in thread.stackFrames[0])) thread.stackFrames[0][key] = util.thread.stackFrames[0][key];
      });
      thread.status = 0;
      runtime.compilerOptions.enabled = compilerOptions;
    }
  }
  Scratch.extensions.register(new extension());
})(Scratch);