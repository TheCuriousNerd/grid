// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
export class CryptoManager {
    constructor(grid) {
        this.grid = grid;
        this.keyPair = null;
        this.publicKeyHex = null;
        this.publicKeyJwk = null;
    }

    async init() {
        const storage = this.grid.modules.get('core.storage');

        const profileIdentity = this.grid.profileManager?._getRuntimeIdentity?.();
        if (profileIdentity) {
            this.keyPair = profileIdentity.keyPair;
            this.publicKeyHex = profileIdentity.publicKeyHex;
            this.publicKeyJwk = profileIdentity.publicKeyJwk;
            console.log('[Crypto] Loaded unlocked profile identity:', this.publicKeyHex.slice(0, 16) + '...');
            return;
        }

        // Try to load existing identity
        if (storage) {
            const savedIdentity = await this._loadIdentity();
            if (savedIdentity) {
                this.keyPair = savedIdentity.keyPair;
                this.publicKeyHex = savedIdentity.publicKeyHex;
                this.publicKeyJwk = savedIdentity.publicKeyJwk;
                console.log('[Crypto] Loaded existing identity:', this.publicKeyHex.slice(0, 16) + '...');
                return;
            }
        }

        // Generate new identity
        await this.generateKeyPair();
        console.log('[Crypto] Generated new identity:', this.publicKeyHex.slice(0, 16) + '...');
    }

    async generateKeyPair() {
        if (this.grid.profileManager?.getSession?.()) {
            throw new Error('A profile identity cannot be rotated in place; create a new profile instead');
        }
        // Generate ECDSA P-256 key pair
        this.keyPair = await crypto.subtle.generateKey(
            { name: 'ECDSA', namedCurve: 'P-256' },
            true, // extractable for backup/export
            ['sign', 'verify']
        );

        // Export public key in multiple formats
        const publicKeyRaw = await crypto.subtle.exportKey('raw', this.keyPair.publicKey);
        this.publicKeyHex = this._arrayBufferToHex(publicKeyRaw);
        this.publicKeyJwk = await crypto.subtle.exportKey('jwk', this.keyPair.publicKey);

        // Persist identity
        await this._saveIdentity();

        return {
            publicKey: this.keyPair.publicKey,
            privateKey: this.keyPair.privateKey,
            publicKeyHex: this.publicKeyHex
        };
    }

    async _saveIdentity() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage) return;

        // Export private key as JWK for storage
        const privateKeyJwk = await crypto.subtle.exportKey('jwk', this.keyPair.privateKey);

        // Profile sessions keep this object inside the password-encrypted
        // vault. The localStorage fallback exists only for legacy migration.
        const identity = {
            publicKeyHex: this.publicKeyHex,
            publicKeyJwk: this.publicKeyJwk,
            privateKeyJwk: privateKeyJwk
        };
        if (this.grid.profileManager?.getSession?.()) {
            throw new Error('Refusing to replace an unlocked profile identity');
        }
        storage.api.set('identity', identity);
    }

    async _loadIdentity() {
        const storage = this.grid.modules.get('core.storage');
        if (!storage) return null;

        const saved = storage.api.get('identity');
        if (!saved) return null;

        try {
            return await this._importIdentity(saved);
        } catch (e) {
            console.error('[Crypto] Failed to load identity:', e);
            return null;
        }
    }

    async _importIdentity(saved) {
        const publicKey = await crypto.subtle.importKey(
            'jwk',
            saved.publicKeyJwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            true,
            ['verify']
        );
        // Once a vault is open the private key only needs to sign. Keeping the
        // live CryptoKey non-extractable prevents ordinary module code from
        // exporting it back out of WebCrypto.
        const privateKey = await crypto.subtle.importKey(
            'jwk',
            saved.privateKeyJwk,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['sign']
        );
        return {
            keyPair: { publicKey, privateKey },
            publicKeyHex: saved.publicKeyHex,
            publicKeyJwk: saved.publicKeyJwk
        };
    }

    getPublicKey() {
        return this.publicKeyHex;
    }

    getPublicKeyJwk() {
        return this.publicKeyJwk;
    }

    getUserId() {
        // User ID is the first 32 chars of public key hex (128 bits)
        return this.publicKeyHex ? this.publicKeyHex.slice(0, 32) : null;
    }

    async sign(data) {
        if (!this.keyPair) {
            throw new Error('No key pair available for signing');
        }

        const encoded = new TextEncoder().encode(JSON.stringify(data));
        const signature = await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            this.keyPair.privateKey,
            encoded
        );

        return {
            data,
            signature: this._arrayBufferToHex(signature),
            signer: this.publicKeyHex
        };
    }

    async verify(signedData) {
        const { data, signature, signer } = signedData;

        if (!signature || !signer) {
            return false;
        }

        try {
            const publicKey = await this._importPublicKey(signer);
            const encoded = new TextEncoder().encode(JSON.stringify(data));

            return await crypto.subtle.verify(
                { name: 'ECDSA', hash: 'SHA-256' },
                publicKey,
                this._hexToArrayBuffer(signature),
                encoded
            );
        } catch (e) {
            console.error('[Crypto] Verification failed:', e);
            return false;
        }
    }

    async _importPublicKey(hexKey) {
        const rawKey = this._hexToArrayBuffer(hexKey);
        return await crypto.subtle.importKey(
            'raw',
            rawKey,
            { name: 'ECDSA', namedCurve: 'P-256' },
            true,
            ['verify']
        );
    }

    generateColorFromKey(publicKeyHex) {
        // Generate a deterministic color from the public key
        // Use first 6 bytes of key as RGB
        const hex = publicKeyHex || this.publicKeyHex;
        if (!hex || hex.length < 6) {
            return '#6366f1'; // Default indigo
        }

        // Skip first 2 chars (usually 04 for uncompressed key) and use next 6
        const colorHex = hex.slice(2, 8);

        // Ensure good saturation and brightness by using HSL conversion
        const r = parseInt(colorHex.slice(0, 2), 16);
        const g = parseInt(colorHex.slice(2, 4), 16);
        const b = parseInt(colorHex.slice(4, 6), 16);

        // Convert to HSL and boost saturation
        const { h, s, l } = this._rgbToHsl(r, g, b);
        const boostedS = Math.max(0.6, s); // Minimum 60% saturation
        const boostedL = Math.min(0.65, Math.max(0.45, l)); // Keep lightness in good range

        return this._hslToHex(h, boostedS, boostedL);
    }

    _rgbToHsl(r, g, b) {
        r /= 255;
        g /= 255;
        b /= 255;

        const max = Math.max(r, g, b);
        const min = Math.min(r, g, b);
        let h, s;
        const l = (max + min) / 2;

        if (max === min) {
            h = s = 0;
        } else {
            const d = max - min;
            s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
            switch (max) {
                case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
                case g: h = ((b - r) / d + 2) / 6; break;
                case b: h = ((r - g) / d + 4) / 6; break;
            }
        }

        return { h, s, l };
    }

    _hslToHex(h, s, l) {
        let r, g, b;

        if (s === 0) {
            r = g = b = l;
        } else {
            const hue2rgb = (p, q, t) => {
                if (t < 0) t += 1;
                if (t > 1) t -= 1;
                if (t < 1/6) return p + (q - p) * 6 * t;
                if (t < 1/2) return q;
                if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
                return p;
            };

            const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
            const p = 2 * l - q;
            r = hue2rgb(p, q, h + 1/3);
            g = hue2rgb(p, q, h);
            b = hue2rgb(p, q, h - 1/3);
        }

        const toHex = x => {
            const hex = Math.round(x * 255).toString(16);
            return hex.length === 1 ? '0' + hex : hex;
        };

        return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
    }

    _arrayBufferToHex(buffer) {
        return Array.from(new Uint8Array(buffer))
            .map(b => b.toString(16).padStart(2, '0'))
            .join('');
    }

    _hexToArrayBuffer(hex) {
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < hex.length; i += 2) {
            bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
        }
        return bytes.buffer;
    }
}
