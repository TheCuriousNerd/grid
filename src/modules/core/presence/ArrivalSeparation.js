// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
/**
 * Keeps someone who has just arrived from standing inside another person.
 *
 * Every client enters a shared space at the same pose, and peers cannot know
 * about each other until presence arrives. So nothing is moved up front: an
 * authored spawn point stays exact, and only a real overlap is resolved.
 */

export const ARRIVAL_WINDOW_MS = 8000;
// How long a stationary pair waits for a newcomer's own client to step aside.
export const LATE_OVERLAP_GRACE_MS = 3000;
// The same wait for two arrivals who stepped aside to the same place.
export const REPEAT_OVERLAP_GRACE_MS = 500;
export const OVERLAP_DISTANCE = 1.25;
const OVERLAP_HEIGHT = 2;
const STATIONARY_DISTANCE = 0.05;
const RING_RADII = [2.5, 4.5];
const RING_SLOTS = 8;

const finite = (point) => [point?.x, point?.y, point?.z].every(Number.isFinite);

function overlaps(a, b) {
    return Math.hypot(a.x - b.x, a.z - b.z) < OVERLAP_DISTANCE
        && Math.abs(a.y - b.y) < OVERLAP_HEIGHT;
}

function hashKey(key) {
    let hash = 2166136261;
    for (const char of String(key || '')) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
    return hash >>> 0;
}

/** First free place around `position`, starting in a direction unique to the user. */
export function findArrivalPosition(position, others, publicKey, canReach = () => true) {
    const start = hashKey(publicKey) % RING_SLOTS;
    for (const radius of RING_RADII) {
        for (let step = 0; step < RING_SLOTS; step++) {
            const angle = (start + step) * 2 * Math.PI / RING_SLOTS;
            const candidate = {
                x: position.x + Math.cos(angle) * radius,
                y: position.y,
                z: position.z + Math.sin(angle) * radius
            };
            if (others.some((other) => overlaps(candidate, other))) continue;
            if (canReach(position, candidate)) return candidate;
        }
    }
    return null;
}

export class ArrivalSeparation {
    constructor() {
        this.arrive(-Infinity);
    }

    /** A new space: whatever pose it settles on becomes the resting pose. */
    arrive(now) {
        this.arrivedAt = now;
        this.restingAt = null;
        this.overlapSince = null;
        this.steppedAside = false;
    }

    /**
     * Returns where the local user should step to, or null to leave them alone.
     * `others` holds { publicKey, position } for people in the same space.
     */
    resolve({ now, position, publicKey, others, canReach }) {
        if (!finite(position)) return null;
        const arriving = now - this.arrivedAt < ARRIVAL_WINDOW_MS;
        // Spawn placement runs just after the context change, so the resting
        // pose follows the user until the arrival window closes.
        if (arriving || !this.restingAt) this.restingAt = { ...position };
        const stationary = Math.hypot(
            position.x - this.restingAt.x,
            position.y - this.restingAt.y,
            position.z - this.restingAt.z
        ) <= STATIONARY_DISTANCE;

        const people = others.filter((other) => finite(other.position));
        const blocking = people.filter((other) => overlaps(position, other.position));
        if (!blocking.length) {
            this.overlapSince = null;
            return null;
        }
        this.overlapSince ??= now;
        // An arrival steps aside at once, but only once: two of them can pick the
        // same place, and moving both again would send them off side by side.
        if (!arriving || this.steppedAside) {
            const grace = arriving ? REPEAT_OVERLAP_GRACE_MS : LATE_OVERLAP_GRACE_MS;
            // Someone who has walked around chose to stand here.
            if (!stationary || now - this.overlapSince < grace) return null;
            // Both clients see the same pair, so exactly one of them moves.
            if (blocking.some((other) => String(other.publicKey) < String(publicKey))) return null;
        }

        const destination = findArrivalPosition(
            position, people.map((other) => other.position), publicKey, canReach
        );
        if (destination) {
            this.restingAt = { ...destination };
            this.overlapSince = null;
            this.steppedAside = true;
        }
        return destination;
    }
}
