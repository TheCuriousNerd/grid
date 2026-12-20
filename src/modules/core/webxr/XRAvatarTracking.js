// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { normalizeXRAvatarTargets } from '../presence/AvatarXRTracking.js';

function poseValue(pose) {
    const { position, orientation } = pose?.transform || {};
    if (!position || !orientation) return null;
    return {
        position: [position.x, position.y, position.z],
        orientation: [orientation.x, orientation.y, orientation.z, orientation.w]
    };
}

/** Local XR poses only. The avatar lease converts them to the existing bounded
 * bone stream; raw room poses and articulated hand joints never go on the wire. */
export class XRAvatarTracking {
    constructor(grid) { this.grid = grid; this.activeLease = null; this.markers = new Map(); this.playerPose = null; }

    _updateMarkers(targets) {
        const scene = this.grid?.modules?.get?.('core.scene')?.scene;
        if (!scene?.add) return;
        for (const side of ['left', 'right']) {
            let marker = this.markers.get(side);
            const target = targets?.[side];
            if (!marker && target) {
                marker = new THREE.Group(); marker.name = `xr-${side}-hand`;
                const material = new THREE.MeshBasicMaterial({ color: side === 'left' ? 0x5ed8ff : 0xc4a7ff });
                const palm = new THREE.Mesh(new THREE.SphereGeometry(0.022, 12, 8), material);
                const forward = new THREE.Mesh(new THREE.BoxGeometry(0.008, 0.008, 0.07), material);
                forward.position.z = -0.045;
                marker.add(palm, forward);
                // Local presentation only: never attach an entity ID or make
                // these markers selectable through Grid's world edit path.
                this.markers.set(side, marker);
            }
            if (!marker) continue;
            if (marker.parent !== scene) scene.add(marker);
            marker.visible = !!target;
            if (target) { marker.position.fromArray(target.position); marker.quaternion.fromArray(target.orientation); }
        }
    }

    update(frame, referenceSpace, session) {
        if (!frame || !referenceSpace || !session || (session.visibilityState && session.visibilityState !== 'visible')) {
            this.clear(); return false;
        }
        let head;
        try { head = poseValue(frame.getViewerPose(referenceSpace)); } catch { /* tracking loss */ }
        if (!head) { this.clear(); return false; }
        const targets = { head, left: null, right: null };
        // A physical controller wins when controllers and persistent hand
        // joints are both exposed. An ephemeral gaze/pinch is never a wrist.
        const sources = Array.from(session.inputSources || []).filter(source => source.targetRayMode !== 'transient-pointer');
        sources.sort((a, b) => Number(!!a.hand) - Number(!!b.hand));
        for (const source of sources) {
            const side = source.handedness;
            if (!['left', 'right'].includes(side) || targets[side]) continue;
            try {
                let pose = source.gripSpace ? frame.getPose(source.gripSpace, referenceSpace) : null;
                const wrist = source.hand?.get?.('wrist');
                if (!pose && wrist && frame.getJointPose) pose = frame.getJointPose(wrist, referenceSpace);
                targets[side] = poseValue(pose);
            } catch { /* one lost hand does not discard the head or other hand */ }
        }
        const presence = this.grid?.modules?.get?.('core.presence');
        const lease = presence?.manager?.selfAvatar?._avatarLease;
        if (lease !== this.activeLease) this.clear();
        const valid = normalizeXRAvatarTargets(targets);
        if (!valid) { this.clear(); return false; }
        this._updateMarkers(valid);
        this.playerPose = null;
        const offset = lease?.getXRRootOffset?.();
        if (Array.isArray(offset) && offset.length === 3 && offset.every(Number.isFinite)) {
            const orientation = new THREE.Quaternion().fromArray(valid.head.orientation);
            const yaw = new THREE.Euler().setFromQuaternion(orientation, 'YXZ').y;
            const position = new THREE.Vector3().fromArray(valid.head.position).sub(
                new THREE.Vector3().fromArray(offset).applyAxisAngle(new THREE.Vector3(0, 1, 0), yaw));
            this.playerPose = { position: { x: position.x, y: position.y, z: position.z }, rotation: { x: 0, y: yaw, z: 0 } };
        }
        if (!presence?.api?.setXRTrackingTargets?.(valid)) return false;
        this.activeLease = lease;
        return true;
    }

    getPlayerPose() {
        return this.playerPose ? { position: { ...this.playerPose.position }, rotation: { ...this.playerPose.rotation } } : null;
    }

    clear() {
        this.activeLease?.setXRTrackingTargets?.(null);
        this.activeLease = null;
        this.playerPose = null;
        for (const marker of this.markers.values()) marker.visible = false;
    }
    destroy() {
        this.clear();
        for (const marker of this.markers.values()) {
            marker.removeFromParent();
            const materials = new Set();
            marker.traverse(object => { object.geometry?.dispose(); if (object.material) materials.add(object.material); });
            for (const material of materials) material.dispose();
        }
        this.markers.clear(); this.grid = null;
    }
}
