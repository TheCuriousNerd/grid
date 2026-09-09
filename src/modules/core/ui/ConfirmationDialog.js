/** Shared, asynchronous in-world confirmation. Cancellation always returns false. */
export class ConfirmationDialog {
    constructor(windowManager) { this.windowManager = windowManager; }
    open({ title = 'Are you sure?', message = '', blocks = null, confirmLabel = 'Confirm', signal } = {}) {
        this.destroy();
        if (signal?.aborted || !this.windowManager) return Promise.resolve(false);
        return new Promise((resolve) => {
            const previousFocus = document.activeElement;
            const content = document.createElement('div');
            content.style.cssText = 'color-scheme:dark;color:#e2e8f0;font:14px system-ui;display:flex;flex-direction:column;flex:1 0 auto;min-width:0;';
            let win = null;
            const body = document.createElement('div');
            body.className = 'grid-confirmation-message';
            const sections = Array.isArray(blocks) ? blocks : String(message).split(/\n\s*\n/).map((text) => ({ type: 'paragraph', text }));
            for (const section of sections) {
                const block = document.createElement('div');
                block.style.cssText = 'margin:0 0 14px;';
                if (section.label) {
                    const label = document.createElement('div');
                    label.textContent = section.label;
                    label.style.cssText = 'font-weight:600;margin-bottom:6px;';
                    block.append(label);
                }
                const text = document.createElement(section.type === 'code' ? 'pre' : 'p');
                text.textContent = section.text || '';
                text.style.cssText = section.type === 'code'
                    ? 'margin:0;padding:10px 12px;background:#0e1119;border:1px solid #303746;border-radius:6px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;'
                    : 'margin:0;white-space:pre-wrap;';
                block.append(text);
                body.append(block);
            }
            body.tabIndex = 0;
            body.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;max-height:55vh;overflow:auto';
            const cancel = document.createElement('button');
            cancel.textContent = 'Cancel';
            const accept = document.createElement('button');
            accept.textContent = confirmLabel;
            for (const button of [cancel, accept]) {
                button.type = 'button';
                button.className = 'cyb-btn';
                button.style.cssText = 'padding:8px 14px;border:1px solid #526078;border-radius:6px;background:#253247;color:#e2e8f0;font:inherit;cursor:pointer';
            }
            accept.style.background = '#245c75';
            let finished = false;
            const finish = (accepted = false) => {
                if (finished) return;
                finished = true;
                signal?.removeEventListener('abort', abort);
                win?.close();
                this.close = null;
                if (previousFocus?.isConnected) previousFocus.focus();
                resolve(accepted);
            };
            const abort = () => finish(false);
            this.close = abort;
            cancel.addEventListener('click', abort);
            accept.addEventListener('click', () => finish(true));
            signal?.addEventListener('abort', abort, { once: true });
            const actions = document.createElement('div');
            actions.className = 'grid-confirmation-actions';
            actions.style.cssText = 'display:flex;justify-content:flex-end;flex-wrap:wrap;gap:8px;margin-top:auto;padding-top:12px;flex-shrink:0;';
            actions.append(cancel, accept);
            content.append(body, actions);
            try {
                const width = Math.min(480, Math.max(180, window.innerWidth - 32));
                win = this.windowManager.create({
                    title, content, width,
                    x: Math.max(16, (window.innerWidth - width) / 2),
                    y: Math.max(16, window.innerHeight * 0.15),
                    resizable: true, placeable: false,
                    onDispose: abort
                });
                if (win.body) {
                    win.body.style.display = 'flex';
                    win.body.style.flexDirection = 'column';
                }
                win.el.setAttribute('role', 'dialog');
                win.el.setAttribute('aria-label', title);
                win.el.addEventListener('keydown', (event) => {
                    if (event.key === 'Escape') { event.preventDefault(); abort(); }
                    event.stopPropagation();
                });
                win.el.addEventListener('keyup', (event) => event.stopPropagation());
                win.activate();
                cancel.focus();
            } catch {
                finish(false);
            }
        });
    }

    destroy() { this.close?.(); }
}
