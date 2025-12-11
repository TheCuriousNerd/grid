import * as THREE from 'three';

export class AudioManager {
    constructor(grid) {
        this.grid = grid;
        this.listener = new THREE.AudioListener();
        this.loader = new THREE.AudioLoader();
        this.sounds = new Map(); // Cache for buffers
    }

    setup() {
        // Attach listener to camera
        const sceneModule = this.grid.modules.get('core.scene');
        if (sceneModule && sceneModule.camera) {
            sceneModule.camera.add(this.listener);
            console.log('AudioListener attached to camera');
        } else {
            console.warn('core.scene not found or camera missing, audio might not work correctly');
        }
    }

    async loadSound(url) {
        if (this.sounds.has(url)) return this.sounds.get(url);

        return new Promise((resolve, reject) => {
            this.loader.load(
                url,
                (buffer) => {
                    this.sounds.set(url, buffer);
                    resolve(buffer);
                },
                (xhr) => {
                    // Progress
                },
                (err) => {
                    console.error('An error happened loading sound:', url, err);
                    reject(err);
                }
            );
        });
    }

    async playGlobal(url, volume = 1.0, loop = false) {
        try {
            const buffer = await this.loadSound(url);
            const sound = new THREE.Audio(this.listener);
            sound.setBuffer(buffer);
            sound.setLoop(loop);
            sound.setVolume(volume);
            sound.play();
            return sound;
        } catch (e) {
            console.error('Failed to play global sound:', e);
            return null;
        }
    }

    async playSpatial(url, position, volume = 1.0, refDistance = 1, loop = false) {
        try {
            const buffer = await this.loadSound(url);
            const sound = new THREE.PositionalAudio(this.listener);
            sound.setBuffer(buffer);
            sound.setRefDistance(refDistance);
            sound.setLoop(loop);
            sound.setVolume(volume);

            // Create a dummy object or attach to existing mesh if passed?
            // For now, let's assume we just want to play at a position.
            // PositionalAudio needs to be added to an Object3D in the scene to work properly with transforms.
            const source = new THREE.Object3D();
            source.position.set(position.x, position.y, position.z);

            const sceneModule = this.grid.modules.get('core.scene');
            if (sceneModule && sceneModule.scene) {
                sceneModule.scene.add(source);
                source.add(sound);

                sound.play();

                // Cleanup when done if not looping
                if (!loop) {
                    sound.onEnded = () => {
                        sceneModule.scene.remove(source);
                    };
                }

                return sound;
            } else {
                console.warn('Cannot play spatial audio: scene not found');
            }
        } catch (e) {
            console.error('Failed to play spatial sound:', e);
            return null;
        }
    }
}
