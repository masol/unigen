/* ═══════════════════════════════════════════════════════════
   ConfirmState — 命令式 Promise 驱动的确认对话框状态
   ═══════════════════════════════════════════════════════════ */

import type { DialogSize } from "./dialog.svelte";

type VariantType = "question" | "success" | "info" | "error" | "warning";

type ConfirmOptions = {
  title: string;
  message: string;
  icon?: string;
  markdown?: boolean;
  linefeed?: boolean;
  size?: DialogSize;
  hideCancel?: boolean;
  variant?: VariantType;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
};

type PendingConfirm = {
  opts: ConfirmOptions;
  resolve: (confirmed: boolean) => void;
};

class ConfirmStore {
  open = $state(false);
  title = $state("");
  message = $state("");
  icon = $state("");
  markdown = $state(false);
  linefeed = $state(false); // 是否支持自动换行--只对普通文本有效。 
  size = $state<DialogSize>("md");
  variant = $state<VariantType>("question");
  hideCancel = $state(false);
  confirmLabel = $state("确认");
  cancelLabel = $state("取消");
  destructive = $state(false);

  private _resolve: ((confirmed: boolean) => void) | null = null;
  private _queue: PendingConfirm[] = [];
  private _isTransitioning = false;

  /**
   * 发起一次确认请求，返回 Promise<boolean>。
   * 调用方 await 即可拿到结果，确认 = true，取消/关闭 = false。
   *
   * 若已有请求尚未被用户处理，本次请求会进入 FIFO 队列，
   * 等上一个请求结束后再展示，而不是静默取消上一个请求。
   */
  request(opts: ConfirmOptions): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const pending: PendingConfirm = { opts, resolve };

      if (this._resolve || this._queue.length > 0 || this._isTransitioning) {
        this._queue.push(pending);
        return;
      }

      this._show(pending);
    });
  }

  /** 用户点击确认按钮 */
  confirm() {
    this._settle(true);
  }

  /** 用户点击取消按钮 */
  cancel() {
    this._settle(false);
  }

  /**
   * AlertDialog.Root 的 onOpenChange 回调。
   * 处理用户通过 Esc / 点击遮罩关闭对话框的场景：
   * 若此时 _resolve 仍存在，说明既没有点确认也没有点取消，视为取消。
   */
  handleOpenChange(value: boolean) {
    if (value) {
      this.open = true;
      return;
    }

    // 正在从上一个请求切换到下一个请求，忽略这次关闭事件，
    // 避免把刚展示的下一个请求误判为取消。
    if (this._isTransitioning) {
      return;
    }

    if (this._resolve) {
      this._settle(false);
      return;
    }

    this.open = false;
  }

  private _show(pending: PendingConfirm) {
    this._applyOptions(pending.opts);
    this._resolve = pending.resolve;
    this.open = true;
  }

  private _applyOptions(opts: ConfirmOptions) {
    this.title = opts.title;
    this.message = opts.message;
    this.hideCancel = opts.hideCancel ?? false;
    this.markdown = opts.markdown ?? false;
    this.size = opts.size ?? "md";
    this.icon = opts.icon ?? "";
    this.linefeed = opts.linefeed ?? false;
    this.variant = opts.variant ?? "question";
    this.confirmLabel = opts.confirmLabel ?? "确认";
    this.cancelLabel = opts.cancelLabel ?? "取消";
    this.destructive = opts.destructive ?? false;
  }

  private _settle(confirmed: boolean) {
    const resolve = this._resolve;
    if (!resolve) {
      return;
    }

    this._resolve = null;
    this._isTransitioning = true;
    this.open = false;
    resolve(confirmed);

    queueMicrotask(() => {
      this._isTransitioning = false;
      this._showNext();
    });
  }

  private _showNext() {
    if (this._resolve) {
      return;
    }

    const next = this._queue.shift();
    if (!next) {
      return;
    }

    this._show(next);
  }
}

const KEY = Symbol.for("unigen.renderer.confirmStore");

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const confirmStore: ConfirmStore = ((globalThis as any)[KEY] ??= new ConfirmStore());