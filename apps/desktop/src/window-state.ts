/** 窗口位置只属于桌面偏好；显示器移除后回退到系统默认位置。 */
export interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface WindowState {
  bounds: Rectangle;
  maximized: boolean;
}
export function restoreWindowState(
  value: unknown,
  displays: readonly Rectangle[],
): WindowState | undefined {
  if (!value || typeof value !== 'object') return;
  const state = value as Partial<WindowState>;
  const bounds = state.bounds;
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return;
  if (bounds.width < 960 || bounds.height < 640) return;
  // 标题栏必须可见，保证恢复后用户仍能移动窗口。
  const display = displays.find(
    (area) =>
      bounds.x >= area.x &&
      bounds.x + 160 <= area.x + area.width &&
      bounds.y >= area.y &&
      bounds.y + 40 <= area.y + area.height,
  );
  if (!display) return;
  return {
    bounds: {
      x: bounds.x,
      y: bounds.y,
      width: Math.min(bounds.width, display.width),
      height: Math.min(bounds.height, display.height),
    },
    maximized: state.maximized === true,
  };
}

/** 标题栏双击时先让系统退出全屏；普通窗口沿用最大化与还原。 */
export function handleTitlebarDoubleClick(window: {
  isFullScreen(): boolean;
  setFullScreen(fullScreen: boolean): void;
  isMaximizable(): boolean;
  isMaximized(): boolean;
  maximize(): void;
  unmaximize(): void;
}): void {
  if (window.isFullScreen()) {
    // macOS 的全屏切换是异步的，同一次双击只提交退出请求。
    window.setFullScreen(false);
    return;
  }
  if (!window.isMaximizable()) return;
  if (window.isMaximized()) window.unmaximize();
  else window.maximize();
}

type DragWindow = {
  getBounds(): Rectangle;
  setPosition(x: number, y: number): void;
  isFullScreen(): boolean;
  setFullScreen(fullScreen: boolean): void;
  isMaximized(): boolean;
  unmaximize(): void;
};

/** 每个窗口只跟踪一次按住标题栏的手势。系统完成还原后才移动窗口。 */
export function createTitlebarDrag(window: DragWindow) {
  let drag:
    | {
        startX: number;
        startY: number;
        x: number;
        y: number;
        offsetX: number;
        offsetY: number;
        width: number;
        restoring: boolean;
        moved: boolean;
      }
    | undefined;

  function moveWindow() {
    if (!drag) return;
    window.setPosition(Math.round(drag.x - drag.offsetX), Math.round(drag.y - drag.offsetY));
  }

  return {
    start(x: number, y: number) {
      const bounds = window.getBounds();
      drag = {
        startX: x,
        startY: y,
        x,
        y,
        offsetX: x - bounds.x,
        offsetY: y - bounds.y,
        width: bounds.width,
        restoring: false,
        moved: false,
      };
    },
    move(x: number, y: number) {
      if (!drag) return;
      drag.x = x;
      drag.y = y;
      if (drag.restoring) return;
      // 越过拖动阈值才还原，避免一次点击或双击因为轻微抖动退出全屏。
      if (!drag.moved && Math.hypot(x - drag.startX, y - drag.startY) < 5) return;
      drag.moved = true;
      if (window.isFullScreen()) {
        drag.restoring = true;
        window.setFullScreen(false);
      } else if (window.isMaximized()) {
        drag.restoring = true;
        window.unmaximize();
      } else {
        moveWindow();
      }
    },
    restored() {
      if (!drag?.restoring || window.isFullScreen()) return;
      if (window.isMaximized()) {
        window.unmaximize();
        return;
      }
      // 保留光标在窗口内的相对横向位置，避免从宽窗口还原后标题栏跳离光标。
      drag.offsetX = (drag.offsetX / drag.width) * window.getBounds().width;
      drag.restoring = false;
      moveWindow();
    },
    end() {
      drag = undefined;
    },
  };
}
