// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/** Shared, asynchronous in-world confirmation. Cancellation always returns false. */
export class ConfirmationDialog {
    constructor(windowManager) { this.windowManager = windowManager; }
    /**
     * Resolves to true or false, or with `choices` to the ids that were ticked.
     * `pickOne` makes them alternatives, so exactly one id comes back.
     * With textLabel instead of choices, acceptance returns trimmed text.
     */
    open({ title = 'Are you sure?', message = '', blocks = null, choices = null,
        textLabel = null, choicesLabel = 'Allow these permissions', pickOne = false, confirmLabel = 'Confirm', cancelLabel = 'Cancel', signal } = {}) {
        this.destroy();
        if (signal?.aborted || !this.windowManager) return Promise.resolve(false);
        if (choices !== null && (!Array.isArray(choices) || choices.length < 1 || choices.length > 32 ||
            new Set(choices.map(choice => choice?.id)).size !== choices.length ||
            Array.from(choices).some(choice => !choice || typeof choice !== 'object' || Array.isArray(choice) ||
                typeof choice.id !== 'string' || !/^[a-z][a-z0-9._-]{0,63}$/.test(choice.id) ||
                typeof choice.label !== 'string' || !choice.label || choice.label.length > 160 ||
                /[\u0000-\u001f\u007f]/.test(choice.label) ||
                typeof choice.checked !== 'boolean') ||
            (pickOne && choices.filter(choice => choice.checked).length !== 1))) return Promise.resolve(false);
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
            const textInput = textLabel && !choices ? document.createElement('input') : null;
            if (textInput) {
                const label = document.createElement('label');
                label.textContent = textLabel;
                textInput.type = 'text';
                textInput.autocomplete = 'off';
                textInput.spellcheck = false;
                textInput.maxLength = 2048;
                textInput.style.cssText = 'box-sizing:border-box;width:100%;padding:8px;margin:6px 0 12px;';
                label.append(textInput);
                body.append(label);
            }
            const choiceInputs = [];
            if (choices) {
                const group = document.createElement('fieldset');
                group.style.cssText = 'border:1px solid #46566c;border-radius:6px;padding:8px 12px;margin:0 0 14px;display:flex;flex-direction:column;gap:8px;';
                const legend = document.createElement('legend');
                legend.textContent = choicesLabel;
                legend.style.cssText = 'font-weight:600;padding:0 4px;';
                group.append(legend);
                for (const choice of choices) {
                    const row = document.createElement('label');
                    row.style.cssText = 'display:flex;align-items:start;gap:9px;cursor:pointer;white-space:normal;';
                    const input = document.createElement('input');
                    input.type = pickOne ? 'radio' : 'checkbox';
                    if (pickOne) input.name = 'grid-confirmation-choice';
                    input.checked = choice.checked;
                    input.value = choice.id;
                    input.style.cssText = 'flex:none;margin-top:4px;';
                    const label = document.createElement('span');
                    label.textContent = choice.label;
                    row.append(input, label);
                    group.append(row);
                    choiceInputs.push(input);
                }
                body.append(group);
            }
            body.tabIndex = 0;
            body.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5;max-height:55vh;overflow:auto';
            const cancel = document.createElement('button');
            cancel.textContent = cancelLabel;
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
            accept.addEventListener('click', () => finish(textInput ? textInput.value.trim() : choices
                ? choiceInputs.filter(input => input.checked).map(input => input.value) : true));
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
                (textInput || choiceInputs.find(input => pickOne && input.checked) || choiceInputs[0] || cancel).focus();
            } catch {
                finish(false);
            }
        });
    }

    destroy() { this.close?.(); }
}
