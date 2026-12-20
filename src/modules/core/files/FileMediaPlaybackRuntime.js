// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import {
    SharedMediaPlaybackController,
    validateSharedMediaPlaybackState
} from '../components/builtins/mediaPlayback.js';
import {
    createSharedPlaybackState,
    createSharedPlaybackReplication,
    reanchorSharedPlaybackDelta,
    resolveSharedPlaybackState,
    sharedPlaybackDelta,
    sharedPlaybackResolveNow,
    sharedPlaybackSampleClock,
    usesSharedPlayback,
    validateSharedPlaybackState
} from '../components/SharedPlaybackReplication.js';

export const FILE_MEDIA_PLAYBACK_COMPONENT_ID = 'core:file-media-playback';

export function createFileMediaPlaybackRuntimeDefinition() {
    return {
        type: 'file-media-playback',
        version: 1,
        propertySchema: {},
        replication: createSharedPlaybackReplication({
            commands: [
                'play', 'pause', 'stop', 'toggle', 'seek', 'replay',
                'set-rate', 'set-loop'
            ],
            snapshotHz: 2,
            validateState: validateSharedMediaPlaybackState
        })
    };
}

export class FileMediaPlaybackRuntime {
    constructor(context, entity) {
        this.context = context;
        this.entity = entity;
        this.visualElapsed = 0;
        this.visualRate = this._authoredVisualRate();
        this.visualClockTracker = {};
        this.hasReplicatedVisualState = false;
        this.visualReplicationInitialized = false;
        this.playback = new SharedMediaPlaybackController(context, {
            enabled: () => this.entity?.isMediaFile?.() === true,
            getAssetId: () => this.entity?.data?.hash || '',
            getRate: () => this.entity?.playbackRate?.() || 1,
            getLoop: () => this.entity?.animationLoops?.() === true,
            shouldAutoplay: () => this.entity?.autoplayEnabled?.() === true,
            peekElement: () => this.entity?._media?.el || null,
            ensureElement: async ({ automatic = true } = {}) => {
                const ready = await this.entity?._ensureMedia?.({ automatic });
                return ready ? this.entity?._media?.el || null : null;
            },
            beforePlay: async () => {
                const audioContext = this.entity?._media?.audioNode?.context;
                if (audioContext?.state === 'suspended') {
                    try { await audioContext.resume(); } catch {
                        // The element play call reports a gesture-policy failure.
                    }
                }
            },
            applySettings: () => this.entity?.applyVolume?.(),
            onPlaybackBlocked: () => {
                this.entity?._setAutoplayState?.(
                    'blocked',
                    'Synchronized playback is waiting for local permission'
                );
                this.entity?.grid?.modules?.get('core.ui')?.api?.showNotification?.(
                    `Playback synchronized for ${this.entity?.data?.name || 'media'} — press Play locally`,
                    4000
                );
            },
            onPlaybackError: (error) => {
                if (this.entity?._destroyed) return;
                console.warn('[FileEntity] Media playback failed:', error);
                this.entity?.grid?.modules?.get('core.ui')?.api?.showNotification?.(
                    `Could not play ${this.entity?.data?.name || 'media'} locally`,
                    3000
                );
            },
            onApplied: () => this.entity?._setAutoplayState?.('idle')
        });
    }

    usesSharedPlayback() {
        return this.playback.usesSharedPlayback();
    }

    usesSharedVisualTime() {
        return this.entity?.supportsSynchronizedVisualPresentation?.() === true
            && this.entity?.data?.syncVisualTime !== false
            && usesSharedPlayback(this.context, true);
    }

    _authoredVisualRate() {
        // Model previews have a fixed presentation rate. GIF speed is an
        // authored property, but keeping the active rate in the runtime is
        // important: a slider change can then anchor the old phase before
        // adopting the new multiplier instead of multiplying the whole
        // session age and visibly jumping.
        if (this.entity?.is3DModelFile?.() === true) return 1;
        const rate = Number(this.entity?.animationSpeed?.() ?? 1);
        return Number.isFinite(rate) ? Math.max(0, Math.min(64, rate)) : 1;
    }

    async onReplicationRegistered(options = {}) {
        await this.playback.onReplicationRegistered(options);
        if (this.visualReplicationInitialized || !this.usesSharedVisualTime()) return true;
        this.visualReplicationInitialized = true;
        if (!this.context.replication?.isAuthority?.()) return true;
        if (options.restored !== true && !this.hasReplicatedVisualState) {
            this.visualElapsed = 0;
            reanchorSharedPlaybackDelta(this.context, this.visualClockTracker);
        }
        await this.context.replication.publishBaseline(
            this.captureReplicatedState(),
            options.restored === true ? { preserveRevision: true } : {}
        );
        return true;
    }

    captureReplicatedState() {
        const state = this.playback.captureReplicatedState();
        if (!this.usesSharedVisualTime()) return state;
        const clock = sharedPlaybackSampleClock(this.context, this.visualClockTracker);
        return {
            ...state,
            visual: createSharedPlaybackState({
                enabled: true,
                time: this.visualElapsed,
                playing: true,
                rate: this.visualRate,
                sampledAt: clock.now,
                clockSynchronized: clock.synchronized,
                clockId: clock.id,
                phaseAge: clock.phaseAge
            })
        };
    }

    applyReplicatedState(state) {
        const playbackApplied = this.playback.applyReplicatedState(state);
        if (!this.usesSharedVisualTime()
            || state?.visual?.enabled !== true
            || !validateSharedPlaybackState(state.visual)) {
            return playbackApplied;
        }
        const localAsset = this.entity?.data?.hash || '';
        if (state.assetId && localAsset && state.assetId !== localAsset) {
            return playbackApplied;
        }
        const resolved = resolveSharedPlaybackState(state.visual, {
            now: sharedPlaybackResolveNow(this.context, state.visual)
        });
        this.visualElapsed = resolved.time;
        this.visualRate = resolved.rate;
        this.hasReplicatedVisualState = true;
        reanchorSharedPlaybackDelta(this.context, this.visualClockTracker);
        return true;
    }

    getVisualElapsed(deltaTime = 0) {
        if (!this.usesSharedVisualTime()) return null;
        const mayAdvance = this.context.replication?.isAuthority?.() === true
            || this.hasReplicatedVisualState;
        if (!mayAdvance) return null;
        this.visualElapsed += sharedPlaybackDelta(
            this.context,
            this.visualClockTracker,
            deltaTime
        ) * this.visualRate;
        return this.visualElapsed;
    }

    syncVisualSettings({ publish = true } = {}) {
        if (!this.usesSharedVisualTime()) return false;
        const nextRate = this._authoredVisualRate();
        if (nextRate === this.visualRate) return false;
        // Accumulate the interval since the last frame with the previous rate,
        // then re-anchor before publishing the new one. This is the same
        // continuity boundary used by media playback-rate changes.
        this.getVisualElapsed(0);
        this.visualRate = nextRate;
        if (publish && this.context.replication?.isAuthority?.() === true) {
            void this.context.replication.publishBaseline(this.captureReplicatedState());
        }
        return true;
    }

    validateReplicatedCommand(name, args) {
        return this.playback.validateReplicatedCommand(name, args);
    }

    executeReplicatedCommand(name, args) {
        return this.playback.executeReplicatedCommand(name, args);
    }

    requestCommand(name, args = {}, source = null) {
        return this.playback.requestCommand(name, args, source);
    }

    bindElement(element) {
        return this.playback.bindElement(element);
    }

    unbindElement(element) {
        return this.playback.unbindElement(element);
    }

    retryPending() {
        return this.playback.retryPending();
    }

    syncAuthoredSettings(options) {
        return this.playback.syncAuthoredSettings(options);
    }

    getEditorState() {
        return this.playback.getEditorState();
    }

    destroy() {
        return this.playback.destroy();
    }
}
