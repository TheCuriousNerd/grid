// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
'use strict';

// Electron's updater and packaging tools share this synchronous access API.
// Cache the returned object itself, including an in-flight or rejected promise.
class Lazy {
    #factory;
    #result;

    constructor(factory) {
        this.#factory = factory;
    }

    get hasValue() {
        return this.#factory === undefined;
    }

    get value() {
        if (!this.hasValue) {
            // A synchronous exception leaves the factory ready for a retry.
            this.#result = this.#factory();
            this.#factory = undefined;
        }
        return this.#result;
    }

    set value(replacement) {
        this.#factory = undefined;
        this.#result = replacement;
    }
}

module.exports = { Lazy };
