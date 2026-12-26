// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export class UIManager {
    constructor() {
        this.root = null;
        this.notifications = null;
    }

    init() {
        // Create root container
        this.root = document.createElement('div');
        this.root.id = 'ui-root';
        this.root.style.position = 'absolute';
        this.root.style.top = '0';
        this.root.style.left = '0';
        this.root.style.width = '100%';
        this.root.style.height = '100%';
        this.root.style.pointerEvents = 'none'; // Passthrough
        this.root.style.display = 'flex';
        this.root.style.flexDirection = 'column';
        this.root.style.zIndex = '1000';

        // Notifications area. Deliberately a sibling of the HUD root rather
        // than a child: the root's z-index makes a stacking context, so
        // anything inside it paints below full-screen surfaces such as the
        // main menu (10000) — which is exactly where notifications about a
        // menu action need to be visible.
        this.notifications = document.createElement('div');
        this.notifications.id = 'ui-notifications';
        this.notifications.style.position = 'absolute';
        this.notifications.style.top = '20px';
        this.notifications.style.right = '20px';
        this.notifications.style.display = 'flex';
        this.notifications.style.flexDirection = 'column';
        this.notifications.style.alignItems = 'flex-end';
        this.notifications.style.gap = '10px';
        this.notifications.style.pointerEvents = 'none'; // Individual notes opt back in.
        this.notifications.style.zIndex = '100002';

        document.body.appendChild(this.root);
        document.body.appendChild(this.notifications);
    }

    destroy() {
        // Takes every HUD element added via addElement with it.
        this.root?.remove();
        this.notifications?.remove();
        this.root = null;
        this.notifications = null;
    }

    addElement(element) {
        element.style.pointerEvents = 'auto'; // Make interactive
        this.root.appendChild(element);
    }

    removeElement(element) {
        if (this.root.contains(element)) {
            this.root.removeChild(element);
        }
    }

    showNotification(text, duration = 3000, action = null) {
        console.log('UIManager: showNotification called', text);
        const note = document.createElement('div');
        note.textContent = text;
        note.style.background = 'rgba(0, 0, 0, 0.8)';
        note.style.color = 'white';
        note.style.padding = '10px 20px';
        note.style.borderRadius = '5px';
        note.style.fontFamily = 'monospace';
        note.style.border = '1px solid #444';
        note.style.pointerEvents = 'auto';
        note.style.opacity = '0';
        note.style.transition = 'opacity 0.3s';
        note.setAttribute?.('role', 'status');
        if (typeof action?.onClick === 'function') {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = action.label;
            button.style.cssText = 'margin-left:14px;padding:4px 12px;font:inherit;font-weight:700;cursor:pointer;'
                + 'color:#c7ccff;background:transparent;border:1px solid #616cc2;border-radius:4px;';
            button.addEventListener('click', () => {
                note.remove();
                action.onClick();
            });
            note.appendChild(button);
        }

        this.notifications.appendChild(note);

        // Fade in
        requestAnimationFrame(() => {
            note.style.opacity = '1';
        });

        // Fade out and remove. Guarded: these timers can outlive a hot
        // reload of the ui module, after which this.notifications is null.
        setTimeout(() => {
            note.style.opacity = '0';
            setTimeout(() => {
                if (this.notifications?.contains(note)) {
                    this.notifications.removeChild(note);
                }
            }, 300);
        }, duration);
    }
}
