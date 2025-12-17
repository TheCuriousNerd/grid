export class ConsoleManager {
    constructor(grid) {
        this.grid = grid;
        this.ui = null;
        this.container = null;
        this.output = null;
        this.input = null;
        this.visible = false;
        this.commands = new Map();
        this.history = [];
        this.historyIndex = -1;

        // Configuration
        this.maxLines = 500;

        // Bindings

        this.interceptConsole = this.interceptConsole.bind(this);
    }

    init() {
        this.ui = this.grid.modules.get('core.ui');

        this._createInterface();
        this._registerDefaultCommands();
        this.interceptConsole();

        console.log('Debug Console initialized. Press ` (Backquote) to toggle.');
    }

    setupInput() {
        if (!this.grid || !this.grid.modules) {
            console.error('ConsoleManager: Critical - Grid or Modules not found!');
            return;
        }

        const input = this.grid.modules.get('core.input');
        if (input && input.api) {
            input.api.bind('Backquote', 'toggleConsole');
            input.api.on('toggleConsole', () => this.toggle());
            console.log('Console keybound to `');
        } else {
            console.warn('ConsoleManager: core.input not found during setupInput');
            console.log('Available modules:', Array.from(this.grid.modules.modules.keys()));
        }
    }

    _createInterface() {
        // Main Container
        this.container = document.createElement('div');
        this.container.id = 'debug-console';
        Object.assign(this.container.style, {
            position: 'absolute',
            top: '0',
            left: '0',
            width: '100%',
            height: '40%', // Takes up top 40% of screen
            backgroundColor: 'rgba(0, 0, 0, 0.9)',
            borderBottom: '2px solid #333',
            display: 'none',
            flexDirection: 'column',
            zIndex: '99999', // Very high Z-index
            fontFamily: 'monospace',
            fontSize: '12px',
            color: '#eee',
            boxSizing: 'border-box'
        });

        // Log Output Area
        this.output = document.createElement('div');
        this.output.id = 'debug-console-output';
        Object.assign(this.output.style, {
            flex: '1',
            overflowY: 'auto',
            padding: '10px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all'
        });

        // Input Area
        const inputContainer = document.createElement('div');
        Object.assign(inputContainer.style, {
            display: 'flex',
            padding: '5px',
            backgroundColor: '#111',
            borderTop: '1px solid #333'
        });

        const prompt = document.createElement('span');
        prompt.textContent = '> ';
        prompt.style.color = '#0f0';
        prompt.style.marginRight = '5px';

        this.input = document.createElement('input');
        Object.assign(this.input.style, {
            flex: '1',
            background: 'transparent',
            border: 'none',
            color: '#fff',
            fontFamily: 'monospace',
            outline: 'none'
        });

        this.input.addEventListener('keydown', (e) => this._handleInput(e));

        inputContainer.appendChild(prompt);
        inputContainer.appendChild(this.input);

        this.container.appendChild(this.output);
        this.container.appendChild(inputContainer);

        document.body.appendChild(this.container);
    }

    _handleInput(e) {
        if (e.key === 'Enter') {
            const command = this.input.value.trim();
            if (command) {
                this.log(`> ${command}`, '#888');
                this.history.push(command);
                this.historyIndex = this.history.length;
                this.executeCommand(command);
                this.input.value = '';
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (this.historyIndex > 0) {
                this.historyIndex--;
                this.input.value = this.history[this.historyIndex];
            }
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (this.historyIndex < this.history.length - 1) {
                this.historyIndex++;
                this.input.value = this.history[this.historyIndex];
            } else {
                this.historyIndex = this.history.length;
                this.input.value = '';
            }
        }
    }

    toggle() {
        this.visible = !this.visible;
        this.container.style.display = this.visible ? 'flex' : 'none';
        if (this.visible) {
            this.input.focus();
            this._scrollToBottom();
        }
    }



    log(message, color = '#eee') {
        if (!this.output) return;

        const line = document.createElement('div');
        line.textContent = message;
        line.style.color = color;
        line.style.borderBottom = '1px solid rgba(255,255,255,0.05)';
        line.style.padding = '2px 0';

        this.output.appendChild(line);

        // Prune old lines
        while (this.output.children.length > this.maxLines) {
            this.output.removeChild(this.output.firstChild);
        }

        if (this.visible) {
            this._scrollToBottom();
        }
    }

    _scrollToBottom() {
        this.output.scrollTop = this.output.scrollHeight;
    }

    interceptConsole() {
        const originalLog = console.log;
        const originalWarn = console.warn;
        const originalError = console.error;

        console.log = (...args) => {
            originalLog.apply(console, args);
            this.log(args.map(a => this._formatArg(a)).join(' '));
        };

        console.warn = (...args) => {
            originalWarn.apply(console, args);
            this.log(args.map(a => this._formatArg(a)).join(' '), '#fa0');
        };

        console.error = (...args) => {
            originalError.apply(console, args);
            this.log(args.map(a => this._formatArg(a)).join(' '), '#f55');
        };
    }

    _formatArg(arg) {
        if (typeof arg === 'object') {
            try {
                return JSON.stringify(arg);
            } catch (e) {
                return '[Object]';
            }
        }
        return String(arg);
    }

    _registerDefaultCommands() {
        this.registerCommand('help', () => {
            this.log('Available commands:', '#0ff');
            this.commands.forEach((cmd, name) => {
                this.log(`  ${name}: ${cmd.help}`, '#ccc');
            });
        }, 'List all available commands');

        this.registerCommand('clear', () => {
            this.output.innerHTML = '';
        }, 'Clear the console output');

        this.registerCommand('echo', (args) => {
            this.log(args.join(' '));
        }, 'Print text to the console');

        this.registerCommand('reload', () => {
            location.reload();
        }, 'Reload the page');
    }

    registerCommand(name, callback, help = 'No description') {
        this.commands.set(name, { callback, help });
    }

    executeCommand(input) {
        const parts = input.trim().split(' ');
        const name = parts[0];
        const args = parts.slice(1);

        if (this.commands.has(name)) {
            try {
                this.commands.get(name).callback(args);
            } catch (e) {
                this.log(`Error executing '${name}': ${e.message}`, '#f55');
            }
        } else {
            this.log(`Unknown command: '${name}'`, '#f55');
        }
    }
}
