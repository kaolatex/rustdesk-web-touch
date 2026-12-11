import type { KeyInputPacket, MouseInputPacket } from '../types/rustdesk';

interface DemoWindow {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Interactive 1920x1080 Simulated Remote Desktop
 * Allows immediate testing of Virtual Trackpad, Direct Touch, Drag & Drop,
 * Right-Click Context Menu, 2-Finger Scroll, Native Thai/EN Keyboard, and
 * Windows Shortcut Overlay without requiring a live RustDesk WS bridge.
 */
export class DemoDesktopRenderer {
  public readonly width = 1920;
  public readonly height = 1080;

  private cursorX = 960;
  private cursorY = 540;
  private isDragging = false;
  private dragStartX = 0;
  private dragStartY = 0;
  private draggingWindow: DemoWindow | null = null;
  private dragWinOffsetX = 0;
  private dragWinOffsetY = 0;

  private contextMenu: { x: number; y: number; visible: boolean } = {
    x: 0,
    y: 0,
    visible: false,
  };

  private scrollOffset = 0;
  private desktopMinimized = false;
  private securityOverlay = false;

  private editorLines: string[] = [
    'RustDesk Touch — Interactive Remote Sandbox',
    '--------------------------------------------------',
    'ทดสอบการใช้งานบน iPad / Tablet / Mobile ได้ทันที:',
    '• ลาก 1 นิ้วบนหน้าจอ: เลื่อนเคอร์เซอร์แบบ Trackpad',
    '• แตะ 1 นิ้ว: คลิกซ้าย  |  แตะ 2 นิ้ว: คลิกขวา',
    '• ลาก 2 นิ้วขึ้น-ลง: Scroll หน้าต่างนี้',
    '• แตะ 2 ครั้งแล้วลาก: คลิกค้างลากคลุมดำ / ลากหน้าต่าง',
    '• เปิดคีย์บอร์ด iPadOS เพื่อพิมพ์ภาษาไทย / อังกฤษ',
    '',
    'เริ่มพิมพ์ข้อความที่นี่: ',
  ];
  private undoStack: string[][] = [];
  private clipboard = '';
  private eventLog: string[] = ['Session ready (1920×1080 @ 60fps)'];

  private windows: DemoWindow[] = [
    { id: 'notes', title: 'Notepad — Remote Document.txt', x: 260, y: 120, w: 920, h: 680 },
    { id: 'inspector', title: 'Input Event Monitor', x: 1230, y: 120, w: 460, h: 520 },
  ];

  private logEvent(msg: string) {
    const time = new Date().toLocaleTimeString('en-GB', { hour12: false });
    this.eventLog.unshift(`[${time}] ${msg}`);
    if (this.eventLog.length > 26) this.eventLog.pop();
  }

  public handleMouse(packet: MouseInputPacket) {
    this.cursorX = Math.max(0, Math.min(this.width, packet.x));
    this.cursorY = Math.max(0, Math.min(this.height, packet.y));

    if (packet.type === 'move') {
      if (this.draggingWindow) {
        this.draggingWindow.x = Math.max(0, Math.min(this.width - 200, this.cursorX - this.dragWinOffsetX));
        this.draggingWindow.y = Math.max(0, Math.min(this.height - 120, this.cursorY - this.dragWinOffsetY));
      }
      return;
    }

    if (packet.type === 'wheel') {
      const dy = packet.deltaY ?? 0;
      this.scrollOffset = Math.max(0, Math.min(480, this.scrollOffset + dy * 0.8));
      this.logEvent(`Wheel Δy=${Math.round(dy)}`);
      return;
    }

    if (packet.type === 'down') {
      if (this.securityOverlay) {
        this.securityOverlay = false;
        this.logEvent('Dismissed Ctrl+Alt+Del screen');
        return;
      }

      if (packet.button === 'right') {
        this.contextMenu = { x: this.cursorX, y: this.cursorY, visible: true };
        this.logEvent(`Right Click (${Math.round(this.cursorX)}, ${Math.round(this.cursorY)})`);
        return;
      }

      this.contextMenu.visible = false;
      this.isDragging = true;
      this.dragStartX = this.cursorX;
      this.dragStartY = this.cursorY;

      // Check window titlebar hit for dragging
      if (!this.desktopMinimized) {
        for (let i = this.windows.length - 1; i >= 0; i--) {
          const w = this.windows[i];
          if (
            this.cursorX >= w.x &&
            this.cursorX <= w.x + w.w &&
            this.cursorY >= w.y &&
            this.cursorY <= w.y + 44
          ) {
            this.draggingWindow = w;
            this.dragWinOffsetX = this.cursorX - w.x;
            this.dragWinOffsetY = this.cursorY - w.y;
            this.windows.splice(i, 1);
            this.windows.push(w);
            this.logEvent(`Drag Window "${w.title}"`);
            return;
          }
        }
      }

      this.logEvent(`Left Down (${Math.round(this.cursorX)}, ${Math.round(this.cursorY)})`);
      return;
    }

    if (packet.type === 'up') {
      if (this.draggingWindow) {
        this.draggingWindow = null;
      }
      this.isDragging = false;
      if (packet.button === 'left') {
        this.logEvent(`Left Up (${Math.round(this.cursorX)}, ${Math.round(this.cursorY)})`);
      }
    }
  }

  public handleKey(packet: KeyInputPacket) {
    if (packet.type === 'unicode' && packet.text) {
      this.pushUndo();
      const idx = this.editorLines.length - 1;
      this.editorLines[idx] += packet.text;
      this.logEvent(`Text: "${packet.text}"`);
      return;
    }

    if (packet.type === 'combo' && packet.comboKeys) {
      const combo = packet.comboKeys.join('+');
      this.logEvent(`Shortcut: ${combo}`);
      if (combo === 'Meta+d') {
        this.desktopMinimized = !this.desktopMinimized;
      } else if (combo === 'Control+Alt+Delete') {
        this.securityOverlay = !this.securityOverlay;
      } else if (combo === 'Control+c') {
        this.clipboard = this.editorLines[this.editorLines.length - 1] ?? '';
      } else if (combo === 'Control+v' && this.clipboard) {
        this.pushUndo();
        this.editorLines[this.editorLines.length - 1] += this.clipboard;
      } else if (combo === 'Control+z' && this.undoStack.length > 0) {
        const prev = this.undoStack.pop();
        if (prev) this.editorLines = prev;
      } else if (combo === 'Alt+Tab' && this.windows.length > 1) {
        this.desktopMinimized = false;
        const first = this.windows.shift();
        if (first) this.windows.push(first);
      }
      return;
    }

    if (packet.down === false) return;
    const key = packet.key ?? '';
    const mods = packet.modifiers ?? [];

    if (mods.includes('Control') && key.toLowerCase() === 'z') {
      if (this.undoStack.length > 0) {
        const prev = this.undoStack.pop();
        if (prev) this.editorLines = prev;
      }
      this.logEvent('Key: Ctrl+Z');
      return;
    }

    if (key === 'Escape') {
      this.contextMenu.visible = false;
      this.securityOverlay = false;
      this.logEvent('Key: Esc');
      return;
    }

    if (key === 'Backspace') {
      this.pushUndo();
      const idx = this.editorLines.length - 1;
      if (this.editorLines[idx].length > 0) {
        this.editorLines[idx] = this.editorLines[idx].slice(0, -1);
      } else if (this.editorLines.length > 1) {
        this.editorLines.pop();
      }
      this.logEvent('Key: Backspace');
      return;
    }

    if (key === 'Return' || key === 'Enter') {
      this.pushUndo();
      this.editorLines.push('');
      this.logEvent('Key: Enter');
      return;
    }

    if (key === 'Tab') {
      this.pushUndo();
      this.editorLines[this.editorLines.length - 1] += '    ';
      this.logEvent('Key: Tab');
      return;
    }

    if (key === 'Space') {
      this.pushUndo();
      this.editorLines[this.editorLines.length - 1] += ' ';
      this.logEvent('Key: Space');
      return;
    }

    if (key.length === 1) {
      this.pushUndo();
      const ch = mods.includes('Shift') ? key.toUpperCase() : key;
      this.editorLines[this.editorLines.length - 1] += ch;
      this.logEvent(`Key: ${mods.length ? mods.join('+') + '+' : ''}${ch}`);
      return;
    }

    this.logEvent(`Key: ${mods.length ? mods.join('+') + '+' : ''}${key}`);
  }

  private pushUndo() {
    this.undoStack.push([...this.editorLines]);
    if (this.undoStack.length > 20) this.undoStack.shift();
  }

  public render(ctx: CanvasRenderingContext2D) {
    const W = this.width;
    const H = this.height;

    // Minimalist monochrome desktop wallpaper
    const grad = ctx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#f4f4f5');
    grad.addColorStop(1, '#e4e4e7');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    // Subtle dot grid
    ctx.fillStyle = 'rgba(0,0,0,0.06)';
    for (let x = 40; x < W; x += 48) {
      for (let y = 40; y < H - 64; y += 48) {
        ctx.fillRect(x, y, 2, 2);
      }
    }

    // Desktop icons
    const icons = ['This PC', 'Documents', 'Terminal', 'Browser'];
    icons.forEach((label, i) => {
      const ix = 48;
      const iy = 56 + i * 116;
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = '#d4d4d8';
      ctx.lineWidth = 2;
      this.roundRect(ctx, ix, iy, 64, 64, 14);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#18181b';
      ctx.font = '600 18px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(label[0], ix + 32, iy + 38);
      ctx.font = '500 14px system-ui, sans-serif';
      ctx.fillStyle = '#3f3f46';
      ctx.fillText(label, ix + 32, iy + 86);
    });
    ctx.textAlign = 'left';

    // Render windows
    if (!this.desktopMinimized) {
      for (const win of this.windows) {
        this.drawWindow(ctx, win);
      }
    }

    // Drag selection marquee on desktop/window
    if (this.isDragging && !this.draggingWindow) {
      const rx = Math.min(this.dragStartX, this.cursorX);
      const ry = Math.min(this.dragStartY, this.cursorY);
      const rw = Math.abs(this.cursorX - this.dragStartX);
      const rh = Math.abs(this.cursorY - this.dragStartY);
      if (rw > 6 || rh > 6) {
        ctx.fillStyle = 'rgba(24, 24, 27, 0.12)';
        ctx.strokeStyle = 'rgba(24, 24, 27, 0.65)';
        ctx.lineWidth = 2;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
      }
    }

    // Context menu
    if (this.contextMenu.visible) {
      const mx = Math.min(this.contextMenu.x, W - 260);
      const my = Math.min(this.contextMenu.y, H - 240);
      ctx.save();
      ctx.shadowColor = 'rgba(0,0,0,0.18)';
      ctx.shadowBlur = 24;
      ctx.fillStyle = '#ffffff';
      this.roundRect(ctx, mx, my, 240, 200, 12);
      ctx.fill();
      ctx.restore();

      ctx.strokeStyle = '#e4e4e7';
      ctx.lineWidth = 1.5;
      this.roundRect(ctx, mx, my, 240, 200, 12);
      ctx.stroke();

      const items = ['Copy', 'Paste', 'Refresh Desktop', 'Display Settings', 'Open Terminal'];
      ctx.font = '500 16px system-ui, sans-serif';
      items.forEach((item, idx) => {
        ctx.fillStyle = '#18181b';
        ctx.fillText(item, mx + 20, my + 36 + idx * 36);
      });
    }

    // Taskbar
    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
    ctx.fillRect(0, H - 56, W, 56);
    ctx.strokeStyle = '#d4d4d8';
    ctx.beginPath();
    ctx.moveTo(0, H - 56);
    ctx.lineTo(W, H - 56);
    ctx.stroke();

    // Start button
    ctx.fillStyle = '#18181b';
    this.roundRect(ctx, 20, H - 44, 34, 34, 8);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(28, H - 36, 7, 7);
    ctx.fillRect(39, H - 36, 7, 7);
    ctx.fillRect(28, H - 25, 7, 7);
    ctx.fillRect(39, H - 25, 7, 7);

    // Clock on taskbar
    const nowStr = new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    ctx.fillStyle = '#18181b';
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(`SANDBOX HOST  •  ${nowStr}`, W - 24, H - 22);
    ctx.textAlign = 'left';

    // Ctrl+Alt+Del security overlay
    if (this.securityOverlay) {
      ctx.fillStyle = 'rgba(9, 9, 11, 0.88)';
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'center';
      ctx.font = '600 36px system-ui, sans-serif';
      ctx.fillText('Windows Security (Ctrl + Alt + Del)', W / 2, H / 2 - 40);
      ctx.font = '400 20px system-ui, sans-serif';
      ctx.fillStyle = '#a1a1aa';
      ctx.fillText('Click anywhere or press Esc to return to desktop', W / 2, H / 2 + 16);
      ctx.textAlign = 'left';
    }
  }

  private drawWindow(ctx: CanvasRenderingContext2D, win: DemoWindow) {
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,0.12)';
    ctx.shadowBlur = 32;
    ctx.shadowOffsetY = 10;
    ctx.fillStyle = '#ffffff';
    this.roundRect(ctx, win.x, win.y, win.w, win.h, 14);
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = '#d4d4d8';
    ctx.lineWidth = 1.5;
    this.roundRect(ctx, win.x, win.y, win.w, win.h, 14);
    ctx.stroke();

    // Title bar
    ctx.fillStyle = '#f4f4f5';
    this.roundRect(ctx, win.x + 1, win.y + 1, win.w - 2, 44, 13);
    ctx.fill();
    ctx.fillRect(win.x + 1, win.y + 30, win.w - 2, 15);

    ctx.fillStyle = '#18181b';
    ctx.font = '600 16px system-ui, sans-serif';
    ctx.fillText(win.title, win.x + 18, win.y + 29);

    // Window dots
    ['#d4d4d8', '#a1a1aa', '#18181b'].forEach((c, idx) => {
      ctx.fillStyle = c;
      ctx.beginPath();
      ctx.arc(win.x + win.w - 72 + idx * 22, win.y + 23, 6, 0, Math.PI * 2);
      ctx.fill();
    });

    // Content clipped inside window
    ctx.save();
    ctx.beginPath();
    ctx.rect(win.x + 14, win.y + 52, win.w - 28, win.h - 66);
    ctx.clip();

    if (win.id === 'notes') {
      ctx.fillStyle = '#18181b';
      ctx.font = '400 20px ui-monospace, SFMono-Regular, Menlo, monospace';
      const lineHeight = 32;
      this.editorLines.forEach((line, i) => {
        const ly = win.y + 84 + i * lineHeight - this.scrollOffset;
        ctx.fillText(line, win.x + 24, ly);
      });

      // Blinking caret on last line
      const lastLine = this.editorLines[this.editorLines.length - 1] ?? '';
      const caretX = win.x + 24 + ctx.measureText(lastLine).width + 2;
      const caretY = win.y + 64 + (this.editorLines.length - 1) * lineHeight - this.scrollOffset;
      if (Math.floor(Date.now() / 500) % 2 === 0) {
        ctx.fillStyle = '#18181b';
        ctx.fillRect(caretX, caretY, 3, 24);
      }

      // Scrollbar indicator
      const sbH = Math.max(40, (win.h - 80) * 0.45);
      const sbY = win.y + 56 + (this.scrollOffset / 480) * (win.h - 80 - sbH);
      ctx.fillStyle = '#d4d4d8';
      this.roundRect(ctx, win.x + win.w - 16, sbY, 6, sbH, 3);
      ctx.fill();
    } else if (win.id === 'inspector') {
      ctx.fillStyle = '#52525b';
      ctx.font = '500 14px ui-monospace, SFMono-Regular, Menlo, monospace';
      this.eventLog.forEach((entry, i) => {
        ctx.fillText(entry, win.x + 20, win.y + 78 + i * 24);
      });
    }

    ctx.restore();
  }

  private roundRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }
}
