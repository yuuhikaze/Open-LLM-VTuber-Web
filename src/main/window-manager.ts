import {
  BrowserWindow, screen, shell, ipcMain,
} from 'electron';
import { join } from 'path';
import { is } from '@electron-toolkit/utils';

const isMac = process.platform === 'darwin';
const isWin = process.platform === 'win32';
// { forward: true } is an X11 input-shape feature — on Wayland it causes compositor crashes.
const isWayland =
  process.platform === 'linux' &&
  (!!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland');

// If the renderer stops painting (e.g. Chromium throttles an occluded or
// software-rendered window), its rAF-gated handshake replies never arrive.
// After this delay the mode change proceeds anyway so the app can never get
// stuck mid-transition, invisible or click-through.
const HANDSHAKE_FALLBACK_MS = 2000;

export class WindowManager {
  private window: BrowserWindow | null = null;

  private windowedBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null = null;

  private hoveringComponents: Set<string> = new Set();

  private currentMode: 'window' | 'pet' = 'window';

  // Track if mouse events are forcibly ignored
  private forceIgnoreMouse = false;

  private continueFallback: ReturnType<typeof setTimeout> | null = null;

  private opacityFallback: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    ipcMain.on('renderer-ready-for-mode-change', (_event, newMode) => {
      this.clearContinueFallback();
      if (newMode === 'pet') {
        setTimeout(() => {
          this.continueSetWindowModePet();
        }, 500);
      } else {
        setTimeout(() => {
          this.continueSetWindowModeWindow();
        }, 500);
      }
    });

    ipcMain.on('mode-change-rendered', () => {
      this.clearOpacityFallback();
      this.window?.setOpacity(1);
    });

    ipcMain.on('window-unfullscreen', () => {
      const window = this.getWindow();
      if (window && window.isFullScreen()) {
        window.setFullScreen(false);
      }
    });

    // Handle toggle force ignore mouse events from renderer
    ipcMain.on('toggle-force-ignore-mouse', () => {
      this.toggleForceIgnoreMouse();
    });
  }

  createWindow(options: Electron.BrowserWindowConstructorOptions): BrowserWindow {
    this.window = new BrowserWindow({
      width: 900,
      height: 670,
      show: false,
      transparent: true,
      // Transparent from creation: switching backgroundColor mid-session is
      // unreliable on Windows DWM, which left pet mode opaque. Windowed-mode
      // visuals are fully painted by the renderer.
      backgroundColor: '#00000000',
      autoHideMenuBar: true,
      frame: false,
      icon: process.platform === 'win32'
        ? join(__dirname, '../../resources/icon.ico')
        : join(__dirname, '../../resources/icon.png'),
      ...(isMac ? { titleBarStyle: 'hiddenInset' } : {}),
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        sandbox: false,
        contextIsolation: true,
        nodeIntegration: true,
        // The mode-change handshake relies on requestAnimationFrame firing
        // even while Chromium considers the window hidden or occluded.
        backgroundThrottling: false,
      },
      hasShadow: false,
      paintWhenInitiallyHidden: true,
      ...options,
    });

    this.setupWindowEvents();
    this.loadContent();

    this.window.on('enter-full-screen', () => {
      this.window?.webContents.send('window-fullscreen-change', true);
    });

    this.window.on('leave-full-screen', () => {
      this.window?.webContents.send('window-fullscreen-change', false);
    });

    return this.window;
  }

  private setupWindowEvents(): void {
    if (!this.window) return;

    this.window.on('ready-to-show', () => {
      this.window?.show();
      this.window?.webContents.send(
        'window-maximized-change',
        this.window.isMaximized(),
      );
    });

    this.window.on('maximize', () => {
      this.window?.webContents.send('window-maximized-change', true);
    });

    this.window.on('unmaximize', () => {
      this.window?.webContents.send('window-maximized-change', false);
    });

    this.window.on('resize', () => {
      const window = this.getWindow();
      if (window) {
        const bounds = window.getBounds();
        const { width, height } = screen.getPrimaryDisplay().workArea;
        const isMaximized = bounds.width >= width && bounds.height >= height;
        window.webContents.send('window-maximized-change', isMaximized);
      }
    });

    this.window.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url);
      return { action: 'deny' };
    });
  }

  private loadContent(): void {
    if (!this.window) return;

    if (is.dev && process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      this.window.loadFile(join(__dirname, '../renderer/index.html'));
    }
  }

  private clearContinueFallback(): void {
    if (this.continueFallback) {
      clearTimeout(this.continueFallback);
      this.continueFallback = null;
    }
  }

  private clearOpacityFallback(): void {
    if (this.opacityFallback) {
      clearTimeout(this.opacityFallback);
      this.opacityFallback = null;
    }
  }

  setWindowMode(mode: 'window' | 'pet'): void {
    if (!this.window) return;

    this.clearContinueFallback();
    this.clearOpacityFallback();

    this.currentMode = mode;
    // Hide the transition flicker — except on Windows, where dropping a
    // transparent window's opacity to 0 can permanently stall DWM composition
    // (observed under virtualized/software rendering: the surface never
    // updates again and the app appears frozen).
    if (!isWin) this.window.setOpacity(0);

    if (mode === 'window') {
      this.setWindowModeWindow();
    } else {
      this.setWindowModePet();
    }

    this.continueFallback = setTimeout(() => {
      this.continueFallback = null;
      if (mode === 'window') {
        this.continueSetWindowModeWindow();
      } else {
        this.continueSetWindowModePet();
      }
    }, HANDSHAKE_FALLBACK_MS);
  }

  private setWindowModeWindow(): void {
    if (!this.window) return;

    this.window.setAlwaysOnTop(false);
    this.window.setIgnoreMouseEvents(false);
    this.window.setSkipTaskbar(false);
    this.window.setResizable(true);
    this.window.setFocusable(true);
    this.window.setAlwaysOnTop(false);

    this.window.webContents.send('pre-mode-changed', 'window');
  }

  private continueSetWindowModeWindow(): void {
    if (!this.window) return;
    if (this.windowedBounds) {
      this.window.setBounds(this.windowedBounds);
    } else {
      this.window.setSize(900, 670);
      this.window.center();
    }

    if (isMac) {
      this.window.setWindowButtonVisibility(true);
      this.window.setVisibleOnAllWorkspaces(false, {
        visibleOnFullScreen: false,
      });
    }

    this.applyIgnoreMouseEvents(false);

    this.window.show();
    this.window.focus();

    this.window.webContents.send('mode-changed', 'window');
    this.armOpacityFallback();
  }

  private setWindowModePet(): void {
    if (!this.window) return;

    this.windowedBounds = this.window.getBounds();

    if (this.window.isFullScreen()) {
      this.window.setFullScreen(false);
    }

    this.window.setAlwaysOnTop(true, 'screen-saver');
    this.window.setPosition(0, 0);

    this.window.webContents.send('pre-mode-changed', 'pet');
  }

  private continueSetWindowModePet(): void {
    if (!this.window) return;
    // Calculate the bounding rectangle that covers all connected displays.
    // This allows the transparent pet-mode window to span across monitors,
    // so the avatar can be dragged freely between them.
    const displays = screen.getAllDisplays();
    const minX = Math.min(...displays.map((d) => d.bounds.x));
    const minY = Math.min(...displays.map((d) => d.bounds.y));
    const maxX = Math.max(...displays.map((d) => d.bounds.x + d.bounds.width));
    const maxY = Math.max(...displays.map((d) => d.bounds.y + d.bounds.height));
    const combinedWidth = maxX - minX;
    const combinedHeight = maxY - minY;

    // Resize and position the window to cover the entire virtual screen
    // so the avatar is not clipped when dragged to a second monitor.
    // On Windows, a transparent window sized exactly to the screen triggers
    // the DWM fullscreen optimization, which disables composition for it —
    // the window freezes on its last frame. Staying 1px short avoids it.
    this.window.setBounds({
      x: minX,
      y: minY,
      width: combinedWidth,
      height: isWin ? combinedHeight - 1 : combinedHeight,
    });

    if (isMac) this.window.setWindowButtonVisibility(false);
    this.window.setResizable(false);
    this.window.setSkipTaskbar(true);
    // On Windows, setFocusable(false) adds WS_EX_NOACTIVATE which prevents
    // forwarded WM_MOUSEMOVE from reaching Chromium, breaking hover detection.
    // Windows doesn't need it — setIgnoreMouseEvents passes clicks through anyway.
    if (!isWin) this.window.setFocusable(false);

    if (isMac) {
      this.window.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
      });
    }

    this.applyIgnoreMouseEvents(true);

    this.window.webContents.send('mode-changed', 'pet');
    this.armOpacityFallback();
  }

  // The renderer confirms the new layout painted via 'mode-change-rendered',
  // which restores opacity. If that reply never comes, restore it anyway —
  // a permanently invisible window is worse than a one-frame layout glitch.
  private armOpacityFallback(): void {
    this.clearOpacityFallback();
    this.opacityFallback = setTimeout(() => {
      this.opacityFallback = null;
      this.window?.setOpacity(1);
    }, HANDSHAKE_FALLBACK_MS);
  }

  getWindow(): BrowserWindow | null {
    return this.window;
  }

  // Applies setIgnoreMouseEvents with platform-correct options.
  // { forward: true } is an X11 input-shape feature:
  //   macOS — unsupported flag, omit
  //   Wayland — supported by protocol but causes compositor crashes in practice, omit
  //   Windows / X11 — required for hover detection to keep working while clicks pass through
  private applyIgnoreMouseEvents(ignore: boolean): void {
    if (!this.window) return;
    if (isMac || isWayland) {
      this.window.setIgnoreMouseEvents(ignore);
    } else {
      this.window.setIgnoreMouseEvents(ignore, { forward: true });
    }
  }

  setIgnoreMouseEvents(ignore: boolean): void {
    this.applyIgnoreMouseEvents(ignore);
  }

  maximizeWindow(): void {
    if (!this.window) return;

    if (this.isWindowMaximized()) {
      if (this.windowedBounds) {
        this.window.setBounds(this.windowedBounds);
        this.windowedBounds = null;
        this.window.webContents.send('window-maximized-change', false);
      }
    } else {
      this.windowedBounds = this.window.getBounds();
      const { width, height } = screen.getPrimaryDisplay().workArea;
      this.window.setBounds({
        x: 0, y: 0, width, height,
      });
      this.window.webContents.send('window-maximized-change', true);
    }
  }

  isWindowMaximized(): boolean {
    if (!this.window) return false;
    const bounds = this.window.getBounds();
    const { width, height } = screen.getPrimaryDisplay().workArea;
    return bounds.width >= width && bounds.height >= height;
  }

  updateComponentHover(componentId: string, isHovering: boolean): void {
    if (this.currentMode === 'window') return;

    // If force ignore is enabled, don't change the mouse ignore state
    if (this.forceIgnoreMouse) return;

    if (isHovering) {
      this.hoveringComponents.add(componentId);
    } else {
      this.hoveringComponents.delete(componentId);
    }

    if (this.window) {
      const shouldIgnore = this.hoveringComponents.size === 0;
      this.applyIgnoreMouseEvents(shouldIgnore);
      if (!shouldIgnore) {
        this.window.setFocusable(true);
      }
    }
  }

  // Toggle force ignore mouse events
  toggleForceIgnoreMouse(): void {
    this.forceIgnoreMouse = !this.forceIgnoreMouse;

    // Apply the new setting immediately
    if (this.forceIgnoreMouse) {
      this.applyIgnoreMouseEvents(true);
    } else {
      // Reapply normal behavior based on hovering components
      this.applyIgnoreMouseEvents(this.hoveringComponents.size === 0);
    }

    // Notify renderer about the change
    this.window?.webContents.send('force-ignore-mouse-changed', this.forceIgnoreMouse);
  }

  // Get current force ignore state
  isForceIgnoreMouse(): boolean {
    return this.forceIgnoreMouse;
  }

  // Get current mode
  getCurrentMode(): 'window' | 'pet' {
    return this.currentMode;
  }
}
