import type { BrowserWindow } from 'electron';

type WindowMode = 'normal' | 'mini';

type WindowModeHandlers = {
  captureNormalState: () => void;
  enterMini: () => void;
  restoreMain: () => void;
};

const controllers = new WeakMap<BrowserWindow, WindowModeController>();

class WindowModeController {
  private mode: WindowMode = 'normal';
  private requestedMode: WindowMode = 'normal';
  private fullScreenTarget: boolean | null = null;
  private fullScreenTransition: boolean | null = null;
  private applyingMode = false;
  private minimizeRequested = false;

  constructor(
    private readonly win: BrowserWindow,
    private readonly handlers: WindowModeHandlers
  ) {
    win.on('enter-full-screen', () => this.fullScreenSettled());
    win.on('leave-full-screen', () => this.fullScreenSettled());
  }

  get isMiniMode(): boolean {
    return this.mode === 'mini';
  }

  get isChangingMode(): boolean {
    return this.applyingMode || this.mode !== this.requestedMode;
  }

  get isFullScreenTransitioning(): boolean {
    return this.fullScreenTransition !== null;
  }

  setMiniMode(mini: boolean): void {
    const mode = mini ? 'mini' : 'normal';
    if (this.win.isDestroyed() || this.requestedMode === mode) return;

    if (mini && this.mode === 'normal') {
      this.handlers.captureNormalState();
    }
    this.requestedMode = mode;
    if (mini) this.fullScreenTarget = false;
    this.reconcile();
  }

  setFullScreen(fullscreen: boolean): void {
    if (this.win.isDestroyed()) return;
    this.fullScreenTarget = fullscreen;
    if (fullscreen) this.requestedMode = 'normal';
    this.reconcile();
  }

  toggleFullScreen(): void {
    const target = this.fullScreenTarget ?? this.fullScreenTransition ?? this.win.isFullScreen();
    this.setFullScreen(!target);
  }

  minimize(): void {
    if (this.win.isDestroyed()) return;
    // macOS cannot minimize a native fullscreen window. Wait for its Space to close first.
    this.minimizeRequested = true;
    this.fullScreenTarget = false;
    this.reconcile();
  }

  private fullScreenSettled(): void {
    this.fullScreenTransition = null;
    this.reconcile();
  }

  private applyMode(mode: WindowMode): void {
    this.applyingMode = true;
    this.mode = mode;
    try {
      if (mode === 'mini') {
        this.handlers.enterMini();
      } else {
        this.handlers.restoreMain();
      }
    } finally {
      this.applyingMode = false;
    }
  }

  private reconcile(): void {
    if (this.win.isDestroyed() || this.isFullScreenTransitioning) return;

    const fullscreen = this.win.isFullScreen();
    // Remove mini constraints and restore its normal bounds before entering a native Space.
    if (this.fullScreenTarget === true && this.mode === 'mini' && !fullscreen) {
      this.applyMode('normal');
    }

    if (this.fullScreenTarget !== null && this.fullScreenTarget !== fullscreen) {
      const target = this.fullScreenTarget;
      this.fullScreenTransition = target;
      this.win.setFullScreen(target);
      return;
    }
    this.fullScreenTarget = null;

    // Native fullscreen owns all window geometry until leave-full-screen has fired.
    if (fullscreen) return;
    if (this.mode !== this.requestedMode) this.applyMode(this.requestedMode);

    if (this.minimizeRequested) {
      this.minimizeRequested = false;
      this.win.minimize();
    }
  }
}

export function initializeWindowMode(
  win: BrowserWindow,
  handlers: WindowModeHandlers
): WindowModeController {
  let controller = controllers.get(win);
  if (!controller) {
    controller = new WindowModeController(win, handlers);
    controllers.set(win, controller);
  }
  return controller;
}

export function getWindowModeController(win: BrowserWindow): WindowModeController | undefined {
  return controllers.get(win);
}

export function canSaveWindowState(win: BrowserWindow): boolean {
  const controller = controllers.get(win);
  return (
    !win.isDestroyed() &&
    !win.isMinimized() &&
    !win.isFullScreen() &&
    !controller?.isFullScreenTransitioning &&
    !controller?.isChangingMode &&
    !controller?.isMiniMode
  );
}

export function canResizeNormalWindow(win: BrowserWindow): boolean {
  return canSaveWindowState(win) && !win.isMaximized();
}

export function canResizeMiniWindow(win: BrowserWindow): boolean {
  const controller = controllers.get(win);
  return Boolean(
    controller?.isMiniMode &&
    !controller.isChangingMode &&
    !controller.isFullScreenTransitioning &&
    !win.isDestroyed() &&
    !win.isFullScreen() &&
    !win.isMinimized()
  );
}

export function isMiniWindow(win: BrowserWindow): boolean {
  return controllers.get(win)?.isMiniMode ?? false;
}
