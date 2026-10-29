// Presentation only. Every action is supplied by the lifecycle-bound owner and
// reaches the same public Grid tools used outside the playground.
const STYLE = `
.grid-first-run { box-sizing:border-box; min-height:100%; color:#e9f2f8; background:#111d2c; font:16px/1.5 system-ui,sans-serif; }
.grid-first-run * { box-sizing:border-box; }
.grid-first-run [hidden] { display:none !important; }
.grid-first-run .fr-inner { padding:26px; display:flex; flex-direction:column; gap:18px; }
.grid-first-run .fr-eyebrow { color:#85dfcf; font-size:11px; font-weight:700; letter-spacing:2px; text-transform:uppercase; }
.grid-first-run h2 { font-size:34px; font-weight:600; line-height:1.12; letter-spacing:-1px; margin:0; }
.grid-first-run p { margin:0; color:#b6c8d8; }
.grid-first-run .fr-intro { font-size:16px; max-width:42ch; }
.grid-first-run .fr-row { display:flex; flex-wrap:wrap; gap:8px; }
.grid-first-run button { min-height:42px; padding:10px 14px; border:1px solid #3e5267; border-radius:9px; background:#223348; color:#eef7ff; cursor:pointer; font:inherit; text-align:left; }
.grid-first-run button:hover { background:#30475e; border-color:#8dd9d1; }
.grid-first-run button:focus-visible { outline:2px solid #b4fff0; outline-offset:3px; }
.grid-first-run button:disabled { opacity:.55; cursor:wait; }
.grid-first-run button.fr-primary { background:#91e8d4; border-color:#91e8d4; color:#092a29; font-weight:650; }
.grid-first-run button.fr-primary:hover { background:#b9ffe9; }
.grid-first-run button.fr-quiet { background:transparent; border-color:transparent; color:#b6c8d8; }
.grid-first-run .fr-traits { display:flex; gap:10px; flex-wrap:wrap; }
.grid-first-run .fr-trait { flex:1 1 120px; border-top:1px solid #385064; padding-top:10px; }
.grid-first-run .fr-trait strong { display:block; font-size:14px; font-weight:600; }
.grid-first-run .fr-trait span { font-size:12px; color:#a1b7cc; }
.grid-first-run .fr-note { font-size:12px; color:#8fa6bd; }
.grid-first-run .fr-status { color:#a7ebdc; font-size:13px; min-height:0; }
.grid-first-run .fr-status:empty { display:none; }
.grid-first-run .fr-upgrade { padding:14px; background:#243247; border:1px solid #4c6080; border-radius:10px; }
.grid-first-run .fr-upgrade p { font-size:13px; margin:0 0 10px; }
.grid-first-run .fr-steps { display:flex; gap:6px; }
.grid-first-run .fr-steps button { flex:1; min-width:0; padding:9px 7px; text-align:center; font-size:14px; }
.grid-first-run .fr-steps button[aria-pressed=true] { background:#385969; border-color:#91e8d4; color:#d0fff5; }
.grid-first-run .fr-lesson { display:flex; flex-direction:column; gap:14px; }
.grid-first-run .fr-lesson h3 { font-size:25px; line-height:1.2; margin:0; letter-spacing:-.5px; }
.grid-first-run .fr-lesson p { font-size:17px; }
.grid-first-run .fr-lesson .fr-note { font-size:13px; }
.grid-first-run.fr-guide .fr-inner { padding:22px; gap:16px; }
.grid-first-run.fr-guide h2 { font-size:30px; }
.grid-first-run.fr-guide .fr-lesson p { font-size:20px; }
.grid-first-run.fr-guide .fr-lesson .fr-note { font-size:16px; }
.grid-first-run.fr-guide button { font-size:18px; }
.grid-first-run.fr-guide .fr-steps button { font-size:14px; }
.grid-first-run .fr-footer { padding-top:14px; border-top:1px solid #304359; }
`;

function element(doc, tag, text, className) {
    const el = doc.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
}

export function createFirstRunView({ guide = false, actions, isLive, document: doc = globalThis.document }) {
    const root = element(doc, 'div', '', `grid-first-run${guide ? ' fr-guide' : ''}`);
    root.setAttribute('aria-label', guide ? 'Playground field guide' : 'Getting Started with Grid');
    const style = element(doc, 'style', STYLE);
    const inner = element(doc, 'div', '', 'fr-inner');
    const status = element(doc, 'p', '', 'fr-status'); status.setAttribute('role', 'status');
    root.append(style, inner);
    const button = (label, action, parent, className = '') => {
        const el = element(doc, 'button', label, className); el.type = 'button';
        el.onclick = async () => {
            if (!isLive() || el.disabled) return;
            el.disabled = true; status.textContent = '';
            try { await action(); }
            catch (error) { if (isLive()) status.textContent = error?.message || 'This action is unavailable right now.'; }
            finally { if (isLive()) el.disabled = false; }
        };
        parent.append(el); return el;
    };
    const eyebrow = element(doc, 'div', guide ? 'Your space · Your pace' : 'Welcome to Grid Zero', 'fr-eyebrow');
    const title = element(doc, 'h2', guide ? 'Make yourself at home.' : 'Your ideas need room.');
    inner.append(eyebrow, title);

    if (guide) {
        const steps = element(doc, 'div', '', 'fr-steps');
        steps.setAttribute('aria-label', 'Explore the playground');
        const lesson = element(doc, 'section', '', 'fr-lesson');
        const stepButtons = [];
        const lessons = [
            { title: 'Keep the web in reach.', copy: 'Search or open a website in the browser beside you.',
                hint: 'Drag its title bar to move it. The header button brings it onto your desktop.',
                actions: [['Focus browser', actions.browser], ['Open another browser', actions.newBrowser]] },
            { title: 'Make the space respond.', copy: 'Drop the sphere and watch gravity take over. Lift the mint ring with its button.',
                hint: 'Right-click → Properties → Components to change physics, animation or effects.',
                actions: [['Try gravity', actions.gravity], ['Lift / lower the ring', actions.sculpture], ['Find the home portal', actions.portal]] },
            { title: 'Make it yours. Then invite.', copy: 'Choose your avatar, draw in the space, or make room for a friend.',
                hint: 'This layer starts Private. Set access before inviting. Each browser is personal; use Share from its menu to share a live view.',
                actions: [['Avatar', actions.avatar], ['Draw', actions.drawing], ['Layer access', actions.access], ['Friends', actions.friends]] }
        ];
        const showLesson = index => {
            const entry = lessons[index];
            lesson.replaceChildren(element(doc, 'h3', entry.title), element(doc, 'p', entry.copy));
            const row = element(doc, 'div', '', 'fr-row');
            entry.actions.forEach(([label, action], i) => button(label, action, row, i === 0 ? 'fr-primary' : ''));
            lesson.append(row, element(doc, 'p', entry.hint, 'fr-note'));
            stepButtons.forEach((el, i) => el.setAttribute('aria-pressed', String(i === index)));
        };
        ['01 Browse', '02 Make', '03 Connect'].forEach((label, index) => {
            stepButtons.push(button(label, () => showLesson(index), steps));
        });
        inner.append(steps, lesson, status);
        const footer = element(doc, 'div', '', 'fr-footer');
        footer.append(element(doc, 'p', 'W A S D to move · Right-drag to look. In Walk mode, falling returns you to the entrance.', 'fr-note'));
        inner.append(footer); showLesson(0);
        return { root, update() {} };
    }

    inner.append(element(doc, 'p', 'A browser on your desk. Objects you can move. A world you can make your own.', 'fr-intro'));
    const traits = element(doc, 'div', '', 'fr-traits');
    for (const [heading, text] of [['Browse in space', 'A real, movable web panel'], ['Make something happen', 'Try a working world button'], ['Keep what you create', 'A saved personal playground']]) {
        const trait = element(doc, 'div', '', 'fr-trait');
        trait.append(element(doc, 'strong', heading), element(doc, 'span', text)); traits.append(trait);
    }
    inner.append(traits);
    const row = element(doc, 'div', '', 'fr-row');
    const enter = button('Enter playground', actions.enter, row, 'fr-primary');
    const skip = button('Skip for now', actions.skip, row, 'fr-quiet');
    inner.append(row);
    const savedTools = element(doc, 'div', '', 'fr-row');
    button('Find browser', actions.browser, savedTools);
    button('Try the ring', actions.sculpture, savedTools);
    button('Try gravity', actions.gravity, savedTools);
    button('Objects', actions.objects, savedTools);
    inner.append(savedTools);
    const upgrade = element(doc, 'div', '', 'fr-upgrade');
    upgrade.append(element(doc, 'p', 'The new playground adds a bouncing sphere, an animated home portal and a procedural sky. Your earlier playground and its edits stay in Space Map.'));
    button('Create the new playground', actions.upgrade, upgrade);
    inner.append(upgrade, status);
    const footer = element(doc, 'div', '', 'fr-footer');
    footer.append(element(doc, 'p', 'Creates a separate personal layer. The browser opens DuckDuckGo and needs internet; the rest works offline.', 'fr-note'));
    const footerRow = element(doc, 'div', '', 'fr-row');
    const home = button('Return home', actions.home, footerRow, 'fr-quiet');
    button('Controls & tour', actions.tour, footerRow, 'fr-quiet');
    footer.append(footerRow, element(doc, 'p', 'Help → Playground brings you back.', 'fr-note'));
    inner.append(footer);
    return { root, update({ installed, newerAvailable }) {
        title.textContent = installed ? 'This place is yours.' : 'Your ideas need room.';
        enter.textContent = installed ? 'Return to playground' : 'Enter playground';
        skip.textContent = installed ? 'Close guide' : 'Skip for now';
        savedTools.hidden = !installed;
        upgrade.hidden = !newerAvailable;
        home.hidden = !installed;
    } };
}
