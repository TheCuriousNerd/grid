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
.grid-editor .ge-workspaces { display: flex; flex: none; align-items: stretch; background: #0d0f18; border-bottom: 1px solid var(--ge-border); }
.grid-editor .ge-workspace-strip { display: flex; min-width: 0; overflow-x: auto; scrollbar-width: none; padding: 5px 0 0 6px; gap: 3px; }
.grid-editor .ge-workspace-strip::-webkit-scrollbar { display: none; }
.grid-editor .ge-workspace { display: flex; align-items: center; flex: none; border-radius: 8px 8px 0 0; color: #a3abc7;
    background: #161926; user-select: none; }
.grid-editor .ge-workspace[data-active=true] { background: #1e2030; color: #fff; box-shadow: inset 0 2px #a5acff; }
.grid-editor .ge-workspace button:first-child { max-width: 200px; overflow: hidden; text-overflow: ellipsis; padding: 7px 4px 7px 12px; }
.grid-editor .ge-workspace button:last-child { padding: 2px 7px; font-size: 16px; }
.grid-editor .ge-workspace input { width: 150px; margin: 3px 6px; padding: 4px 6px; border: 1px solid #616cc2; border-radius: 5px; background: #0d0f18; }
.grid-editor :is(.ge-workspace, .ge-tab)[data-unsaved=true] button:first-child::after,
.grid-editor .ge-row.ge-unsaved::after { content: '●'; margin-left: 6px; font-size: 10px; color: #ffc46b; }
.grid-editor .ge-add { flex: none; margin: 4px 6px 2px; padding: 4px 11px; font-size: 17px; }
/* A frame swallows the pointer, which would strand a workspace drag. */
.ge-moving-workspace iframe, .ge-moving-workspace webview { pointer-events: none !important; }
.ge-moving-workspace, .ge-moving-workspace * { cursor: grabbing !important; }
.grid-editor .ge-main { display: flex; flex: 1; min-height: 0; }
.grid-editor .ge-side {
    flex: 0 0 210px; min-width: 0; min-height: 0; display: flex; flex-direction: column;
    background: #191b28; border-right: 1px solid var(--ge-border);
}
.grid-editor .ge-list { flex: 1; min-height: 0; overflow: auto; padding: 8px; }
.grid-editor .ge-side h3 {
    margin: 9px 6px; font: 600 10px system-ui; text-transform: uppercase;
    letter-spacing: .12em; color: #a1a9c6; overflow: hidden; text-overflow: ellipsis;
}
.grid-editor .ge-side .ge-row { padding-top: 4px; padding-bottom: 4px; }
.grid-editor .ge-side .ge-trash { flex: none; border-radius: 0; border-top: 1px solid var(--ge-border); padding: 9px 14px; color: #a9b1cc; }
.grid-editor .ge-ask { padding: 10px; border-bottom: 1px solid var(--ge-border); background: #20233a; }
.grid-editor .ge-ask label { display: block; margin-bottom: 8px; color: #c6cce6; }
.grid-editor .ge-ask input { display: block; width: 100%; margin-top: 5px; padding: 6px; border: 1px solid #4a5075; border-radius: 5px; background: #12141f; }
.grid-editor .ge-ask button { display: inline-block; width: auto; margin-right: 6px; }
.grid-editor button.ge-primary { background: #454c93; border-color: #616cc2; color: #fff; }
.grid-editor .ge-notice { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px 12px; background: #3a2f17; color: #ffe2ae; border-bottom: 1px solid #6b5625; }
.grid-editor .ge-notice span { flex: 1 1 220px; }
.grid-editor .ge-notice button { border-color: #80692f; }
.grid-editor .ge-start { display: flex; flex-direction: column; gap: 8px; width: min(280px, 90%); margin: auto; }
.grid-editor .ge-start button { border-color: #3b4058; overflow: hidden; text-overflow: ellipsis; }
.grid-editor .ge-find { position: absolute; z-index: 5; top: 10px; left: 50%; transform: translateX(-50%); width: min(560px, calc(100% - 20px));
    max-height: 70%; display: flex; flex-direction: column; background: #20233a; border: 1px solid #4a5075; border-radius: 10px; box-shadow: 0 14px 40px #000a; overflow: hidden; }
.grid-editor .ge-find input { padding: 12px 14px; border: 0; border-bottom: 1px solid #3b4058; background: transparent; font-size: 15px; outline: none; }
.grid-editor .ge-found { overflow: auto; padding: 5px; }
.grid-editor .ge-found button { display: flex; gap: 10px; align-items: baseline; width: 100%; text-align: left; }
.grid-editor .ge-found button[aria-selected=true] { background: #3a4172; }
.grid-editor .ge-found b { font-weight: 600; flex: none; max-width: 60%; overflow: hidden; text-overflow: ellipsis; }
.grid-editor .ge-found span { color: #a3abc7; font-size: 12px; overflow: hidden; text-overflow: ellipsis; direction: rtl; }
.grid-editor .ge-found p { margin: 8px 10px; color: #a3abc7; }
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
.grid-editor .ge-reading { justify-content: flex-start; text-align: left; }
.grid-editor .ge-reading p { margin: 0; padding: 8px 12px; color: #ffe2ae; }
.grid-editor .ge-reading pre { flex: 1; min-height: 0; margin: 0; padding: 12px; overflow: auto; font: 13px/1.5 monospace; color: #dce1f4; }
.grid-editor .ge-work { position: relative; min-height: 0; min-width: 0; display: flex; flex-direction: column; flex: 1; }
.grid-editor .ge-head { display: flex; padding: 6px 10px; gap: 6px; align-items: center; border-bottom: 1px solid var(--ge-border); }
.grid-editor .ge-head input { background: #191b28; border: 1px solid var(--ge-border); border-radius: 5px; padding: 6px; min-width: 0; flex: 1; }
.grid-editor .ge-head input[readonly] { border-color: transparent; background: transparent; }
.grid-editor .ge-head button.ge-danger { color: #f4aab3; }
.grid-editor iframe, .grid-editor textarea { border: 0; width: 100%; min-height: 0; flex: 1; background: #151722; color: inherit; resize: none; }
.grid-editor textarea { font: 14px/1.5 monospace; padding: 12px; }
.grid-editor [hidden] { display: none !important; }
.grid-editor .ge-footer { border-top: 1px solid var(--ge-border); border-bottom: none; font-size: 12px; color: #b9c0dc; gap: 12px; }
.grid-editor .ge-status { flex: 1; min-width: 105px; overflow-wrap: anywhere; }
.grid-editor .ge-status[data-error=true] { color: #ffadb3; }
@container (max-width: 570px) {
    .grid-editor .ge-main { flex-direction: column; }
    .grid-editor .ge-side { flex: 0 0 auto; border-right: 0; border-bottom: 1px solid var(--ge-border); }
    .grid-editor .ge-list { flex: 0 1 auto; max-height: 130px; padding: 5px 8px; }
    .grid-editor .ge-side .ge-trash { display: none; }
    .grid-editor .ge-tools, .grid-editor .ge-tabs { flex-wrap: nowrap; overflow-x: auto; }
    .grid-editor .ge-tools > * { flex: none; }
    .grid-editor .ge-head { flex-wrap: wrap; }
    .grid-editor .ge-head input { flex: 1 1 100%; }
    .grid-editor .ge-ask input, .grid-editor .ge-find input, .grid-editor .ge-workspace input { font-size: 16px; }
    .grid-editor .ge-head input { font-size: 16px; }
}
`;
