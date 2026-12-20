// grid-runtime: {"mode":"sandbox-v1","id":"ext.sandbox-content-demo","permissions":["ui.text","ui.controls","files.read","media.playback"]}
// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
let api, panel = null, file = null, media = null;
let status = "Choose a Grid text file, or select a Grid audio/video object in the world.";
const allowed = name => api.permissions.has(name);
const controls = () => [
    { type: "text", text: status },
    { type: "button", id: "pick-file", label: "Choose Grid text file", disabled: !allowed("files.read") },
    { type: "button", id: "read-file", label: "Read selected text", disabled: !allowed("files.read") || !file },
    { type: "button", id: "release-file", label: "Release selected file", disabled: !allowed("files.read") || !file },
    { type: "button", id: "select-media", label: "Use selected Grid media", disabled: !allowed("media.playback") },
    { type: "button", id: "toggle-media", label: "Play or pause media", disabled: !allowed("media.playback") || !media },
    { type: "button", id: "media-status", label: "Read playback status", disabled: !allowed("media.playback") || !media },
    { type: "button", id: "seek-start", label: "Seek to start", disabled: !allowed("media.playback") || !media },
];
const refresh = () => api.ui.form.update(panel, controls());
export default {
    async onLoad(host) {
        api = host;
        status = "Allowed: " + (api.permissions.list().join(", ") || "none") +
            ". File choice and media control each require another user action.";
        if (allowed("ui.controls")) {
            panel = await api.ui.form.open({ title: "Sandbox content demo", controls: controls() });
            api.events.on("ui.action", async event => {
                if (event.handle !== panel) return;
                try {
                    if (event.id === "pick-file") {
                        file = await api.files.pick();
                        status = file ? "Selected " + file.name + " (" + file.size + " bytes)." : "File choice cancelled.";
                    } else if (event.id === "read-file" && file) {
                        const result = await api.files.readText(file.handle);
                        status = "Text preview from " + file.name + ": " + result.text.slice(0, 500);
                    } else if (event.id === "release-file" && file) {
                        await api.files.release(file.handle);
                        file = null;
                        status = "Selected file released.";
                    } else if (event.id === "select-media") {
                        media = await api.media.select();
                        status = "Selected " + media.name + " (" + media.kind + ").";
                    } else if (event.id === "toggle-media" && media) {
                        media = await api.media.toggle(media.handle);
                        status = media.name + ": " + (media.paused ? "paused" : "playing");
                    } else if (event.id === "media-status" && media) {
                        media = await api.media.status(media.handle);
                        status = media.name + ": " + media.currentTime + " / " + (media.duration ?? "unknown") + " seconds.";
                    } else if (event.id === "seek-start" && media) {
                        media = await api.media.seek(media.handle, 0);
                        status = media.name + ": seeked to start.";
                    }
                } catch (error) {
                    status = error.message || "Content action failed.";
                }
                await refresh();
            });
        } else if (allowed("ui.text")) {
            await api.ui.open("Sandbox content demo", status + " Enable ui.controls to use the demo buttons.");
        }
    }
};
