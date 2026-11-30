import { describe, expect, it, vi } from 'vitest';
import {
  createTitlebarDrag,
  handleTitlebarDoubleClick,
  restoreWindowState,
} from '../../apps/desktop/src/window-state';

const displays = [{ x: 0, y: 0, width: 1440, height: 900 }];
describe('桌面窗口恢复', () => {
  it('恢复正常窗口与最大化偏好', () => {
    const state = { bounds: { x: 50, y: 30, width: 1200, height: 800 }, maximized: true };
    expect(restoreWindowState(state, displays)).toEqual(state);
  });
  it('移除显示器或无效偏好时交回系统选择位置', () => {
    expect(
      restoreWindowState({ bounds: { x: 2000, y: 0, width: 1200, height: 800 } }, displays),
    ).toBeUndefined();
    expect(
      restoreWindowState({ bounds: { x: 0, y: 0, width: 100, height: 100 } }, displays),
    ).toBeUndefined();
    expect(restoreWindowState(null, displays)).toBeUndefined();
  });
  it('显示器缩小时限制窗口尺寸，避免延续超大窗口', () => {
    expect(
      restoreWindowState({ bounds: { x: 0, y: 0, width: 1900, height: 1200 } }, displays)?.bounds,
    ).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  });
});

it('顶部双击在可最大化窗口的最大化与还原之间切换', () => {
  let maximized = false;
  let allowed = true;
  const window = {
    isFullScreen: () => false,
    setFullScreen: vi.fn(),
    isMaximizable: () => allowed,
    isMaximized: () => maximized,
    maximize: () => {
      maximized = true;
    },
    unmaximize: () => {
      maximized = false;
    },
  };
  handleTitlebarDoubleClick(window);
  expect(maximized).toBe(true);
  handleTitlebarDoubleClick(window);
  expect(maximized).toBe(false);
  allowed = false;
  handleTitlebarDoubleClick(window);
  expect(maximized).toBe(false);
});

it('原生全屏时双击只请求退出，窗体尺寸由系统恢复', () => {
  const window = {
    isFullScreen: () => true,
    setFullScreen: vi.fn(),
    isMaximizable: () => true,
    isMaximized: () => false,
    maximize: vi.fn(),
    unmaximize: vi.fn(),
  };

  handleTitlebarDoubleClick(window);

  expect(window.setFullScreen).toHaveBeenCalledExactlyOnceWith(false);
  expect(window.maximize).not.toHaveBeenCalled();
  expect(window.unmaximize).not.toHaveBeenCalled();
});

it.each(['全屏', '最大化'])('%s窗口还原后按最新指针位置继续拖动', (mode) => {
  let restored = false;
  const window = {
    getBounds: () =>
      restored
        ? { x: 100, y: 30, width: 960, height: 700 }
        : { x: 0, y: 0, width: 1440, height: 900 },
    isFullScreen: () => !restored && mode === '全屏',
    isMaximized: () => !restored && mode === '最大化',
    setFullScreen: vi.fn(),
    unmaximize: vi.fn(),
    setPosition: vi.fn(),
  };
  const drag = createTitlebarDrag(window);
  drag.start(720, 20);
  drag.move(722, 21);
  expect(window.setFullScreen).not.toHaveBeenCalled();
  expect(window.unmaximize).not.toHaveBeenCalled();

  drag.move(760, 70);
  drag.move(800, 100);
  if (mode === '全屏') {
    expect(window.setFullScreen).toHaveBeenCalledExactlyOnceWith(false);
  } else {
    expect(window.unmaximize).toHaveBeenCalledExactlyOnceWith();
  }
  expect(window.setPosition).not.toHaveBeenCalled();

  restored = true;
  drag.restored();
  expect(window.setPosition).toHaveBeenLastCalledWith(320, 80);
  drag.move(820, 110);
  expect(window.setPosition).toHaveBeenLastCalledWith(340, 90);
});

it('等待系统退出全屏期间松手，恢复窗口后不再移动', () => {
  let fullscreen = true;
  const window = {
    getBounds: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    isFullScreen: () => fullscreen,
    isMaximized: () => false,
    setFullScreen: vi.fn(),
    unmaximize: vi.fn(),
    setPosition: vi.fn(),
  };
  const drag = createTitlebarDrag(window);
  drag.start(100, 20);
  drag.move(200, 80);
  drag.end();
  fullscreen = false;
  drag.restored();
  expect(window.setFullScreen).toHaveBeenCalledExactlyOnceWith(false);
  expect(window.setPosition).not.toHaveBeenCalled();
});
