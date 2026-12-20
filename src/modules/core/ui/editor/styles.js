// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export default `
.grid-editor {
    display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden;
    color: #dce1f4; background: #151722; font: 13px/1.4 system-ui, sans-serif;
    container-type: inline-size; --ge-border: #313448;
}
/* Only present while the editor is mounted. Let a drag that started over
   the world reach the editor through the global drop hint. */
#file-drop-zone.visible { pointer-events: none !important; }
.grid-carrying-file .grid-editor iframe { pointer-events: none; }
.grid-editor { position: relative; }
.grid-editor.ge-dropping::after, .grid-entity-drop-hover .grid-editor::after {
    content: 'Drop to open in tabs'; position: absolute; inset: 5px; z-index: 10;
    display: grid; place-items: center; pointer-events: none;
    background: #15172dda; border: 2px dashed #a5acff; border-radius: 8px;
    color: white; font-size: 16px; font-weight: 600;
}
.grid-editor * { box-sizing: border-box; }
.grid-editor button, .grid-editor input { font: inherit; color: inherit; }
.grid-editor button {
    background: transparent; cursor: pointer; border: 1px solid transparent;
    border-radius: 6px; padding: 6px 9px; white-space: nowrap;
}
.grid-editor button:hover { background: #303449; }
.grid-editor button:focus-visible, .grid-editor input:focus-visible { outline: 2px solid #9faafc; outline-offset: -2px; }
.grid-editor .ge-tools, .grid-editor .ge-footer {
    display: flex; flex-wrap: wrap; gap: 4px; align-items: center; padding: 7px 10px;
    border-bottom: 1px solid var(--ge-border); background: #1e2030;
}
.grid-editor .ge-tools .ge-save { margin-left: auto; color: #f1f3ff; background: #454c93; border-color: #616cc2; }
.grid-editor .ge-tools .ge-save:hover { background: #565fae; }
.grid-editor .ge-main { display: flex; flex: 1; min-height: 0; }
.grid-editor .ge-side {
    flex: 0 0 190px; min-width: 0; overflow: auto; padding: 8px;
    background: #191b28; border-right: 1px solid var(--ge-border);
}
.grid-editor .ge-side h3 {
    margin: 9px 6px; font: 600 10px system-ui; text-transform: uppercase;
    letter-spacing: .12em; color: #a1a9c6;
}
.grid-editor .ge-side button {
    display: block; width: 100%; text-align: left; text-overflow: ellipsis; overflow: hidden;
}
.grid-editor .ge-side button[aria-current=true] { background: #30355c; color: #e0e5ff; }
.grid-editor .ge-side p { color: #afb6ce; padding: 0 6px; }
.grid-editor button:disabled { opacity: .45; cursor: default; }
.grid-editor .ge-tabs { display: flex; overflow-x: auto; flex: none; background: #11131e; scrollbar-width: thin; }
.grid-editor .ge-tab { display: flex; align-items: center; flex: none; padding: 2px 4px;
    border-right: 1px solid var(--ge-border); border-top: 2px solid transparent; color: #aeb5ce; }
.grid-editor .ge-tab[data-active=true] { background: #222538; border-top-color: #a5acff; color: #fff; }
.grid-editor .ge-tab button:first-child { max-width: 185px; overflow: hidden; text-overflow: ellipsis; }
.grid-editor .ge-tab button:last-child { padding: 0 6px; font-size: 17px; color: #abb3d0; }
.grid-editor .ge-empty, .grid-editor .ge-preview { display: flex; flex-direction: column; flex: 1;
    min-height: 0; justify-content: center; text-align: center; color: #bcc5df; overflow: hidden; }
.grid-editor .ge-preview > div { padding: 12px; }
.grid-editor .ge-preview > :is(img, video, audio) { object-fit: contain; margin: auto; max-width: 100%; max-height: 100%; }
.grid-editor .ge-preview video { width: 100%; height: 100%; }
.grid-editor .ge-preview audio { width: min(90%, 480px); }
.grid-editor .ge-work { min-height: 0; min-width: 0; display: flex; flex-direction: column; flex: 1; }
.grid-editor .ge-head { display: flex; padding: 6px 10px; gap: 6px; align-items: center; border-bottom: 1px solid var(--ge-border); }
.grid-editor .ge-head input { background: #191b28; border: 1px solid var(--ge-border); border-radius: 5px; padding: 6px; min-width: 0; flex: 1; }
.grid-editor .ge-head button { color: #f4aab3; }
.grid-editor iframe, .grid-editor textarea { border: 0; width: 100%; min-height: 0; flex: 1; background: #151722; color: inherit; resize: none; }
.grid-editor textarea { font: 14px/1.5 monospace; padding: 12px; }
.grid-editor [hidden] { display: none !important; }
.grid-editor .ge-footer { border-top: 1px solid var(--ge-border); border-bottom: none; font-size: 12px; color: #b9c0dc; gap: 12px; }
.grid-editor .ge-status { flex: 1; min-width: 105px; overflow-wrap: anywhere; }
.grid-editor .ge-status[data-error=true] { color: #ffadb3; }
@container (max-width: 570px) {
    .grid-editor .ge-main { flex-direction: column; }
    .grid-editor .ge-side { flex: 0 0 auto; display: flex; align-items: center; max-height: 90px; border-bottom: 1px solid var(--ge-border); }
    .grid-editor .ge-side button { flex: 0 0 auto; width: auto; max-width: 180px; }
    .grid-editor .ge-head input { font-size: 16px; }
}
`;
