/**
 * MCP Premiere Pro Bridge (UXP)
 *
 * Plugin-side counterpart to story-producer-companion/resources/premiere-http-bridge.js.
 * That HTTP server writes command-<id>.json to a shared temp directory and waits
 * for response-<id>.json; this plugin polls the same directory, executes the
 * command, and writes the response back. See that file's own header comment
 * for the full wire protocol.
 *
 * Execution model
 * ----------------
 * Commands arrive as { id, script, timestamp }. `script` is NOT ExtendScript -
 * it's the body of an async JS function, executed with two bindings:
 *   ppro      - require("premierepro"), the modern Premiere UXP API
 *   withPPro  - the crash-safety gate (see ppro_gate.js) - every command body
 *               runs inside it, so nested withPPro calls inside a script are
 *               harmless re-entrant no-ops.
 * A script must contain its own `return` statement to produce a result, same
 * convention as the http bridge's `command: "eval"` passthrough.
 *
 * Why direct premierepro calls instead of ExtendScript: this plugin previously
 * tried app.executeExtendScript()/app.evalScript(), APIs whose own comments
 * admitted availability "depends on Premiere Pro version." The premierepro
 * module is the documented, stable UXP API for Premiere and is what every
 * other bridge in this repo (BuzzRolls Studio, nexus-edit-assit) already uses.
 *
 * Crash safety
 * ------------
 * ALL premierepro calls made by a command body must go through withPPro -
 * concurrent async PPro calls (a read racing a mutation) are a known
 * EXC_BAD_ACCESS crash vector. This file wraps every command execution in
 * withPPro so a script can't skip it by forgetting to. See
 * ~/.claude/skills/nexus-edit-assist/references/bridge-tool-design.md for the full
 * rationale (ported from BuzzRolls Studio's ppro_gate.js).
 */

// UXP APIs
const { storage } = require('uxp');
const { localFileSystem } = storage;
const ppro = require('premierepro');
const { withPPro } = require('./ppro_gate');
const pluginAuth = require('./pluginAuth');
const nexusRelay = require('./nexusRelayClient');

class MCPPremiereBridge {
    constructor() {
        this.isConnected = false;
        this.mcpServerPort = 3300;
        this.tempDirectory = '/tmp/premiere-mcp-bridge';
        this.commandQueue = [];
        this.isProcessing = false;
        this.pollingInterval = null;

        // UXP-specific
        this.tempFolderToken = null;
    }

    async init() {
        try {
            this.log('Initializing MCP Premiere Pro Bridge (UXP)...', 'info');
            await this.loadConfig();
            this.updateUI();

            this.setupRelayHandlers();

            const authState = await pluginAuth.init();
            this.updateAuthUI();
            this.log(
                authState.signedIn
                    ? `Restored pairing${authState.displayName ? ` (${authState.displayName})` : ''}`
                    : 'Not signed in — enter a pairing code to connect',
                'info'
            );

            if (authState.signedIn) {
                nexusRelay.start((script) => this.runScriptBody(script));
            }

            this.log('Bridge initialized successfully', 'info');
        } catch (error) {
            this.log(`Initialization error: ${error.message}`, 'error');
        }
    }

    /**
     * Wire nexusRelayClient's job lifecycle into the same Activity Log and
     * Command Queue the local file-mailbox path already uses, so relay jobs
     * (no local Companion needed) and local jobs show up identically.
     */
    setupRelayHandlers() {
        nexusRelay.setHandlers({
            log: (message, level) => this.log(message, level),
            start: ({ request_id, label }) => {
                this.log(`Relay job received: ${label || request_id}`, 'info');
                this.addToQueue({ id: request_id, script: label || 'Relay job', timestamp: new Date().toISOString() });
            },
            done: ({ request_id, label }) => {
                this.log(`Relay job completed: ${label || request_id}`, 'info');
                this.updateCommandStatus(request_id, 'completed');
            },
            error: ({ request_id, label, error }) => {
                this.log(`Relay job failed (${label || request_id}): ${error}`, 'error');
                this.updateCommandStatus(request_id, 'error');
            },
        });
    }

    /** Reflect pluginAuth's current sign-in state in the panel UI. */
    updateAuthUI() {
        const dot = document.getElementById('authStatus');
        const text = document.getElementById('authText');
        const signedOutSection = document.getElementById('pairing-signed-out');
        const signedInSection = document.getElementById('pairing-signed-in');

        if (pluginAuth.isSignedIn()) {
            if (dot) dot.className = 'status-dot connected';
            if (text) text.textContent = pluginAuth.getDisplayName() ? `Signed in as ${pluginAuth.getDisplayName()}` : 'Signed in';
            if (signedOutSection) signedOutSection.classList.add('hidden-section');
            if (signedInSection) signedInSection.classList.remove('hidden-section');
        } else {
            if (dot) dot.className = 'status-dot disconnected';
            if (text) text.textContent = 'Not signed in';
            if (signedOutSection) signedOutSection.classList.remove('hidden-section');
            if (signedInSection) signedInSection.classList.add('hidden-section');
        }
    }

    async claimPairingCode() {
        const input = document.getElementById('pairingCodeInput');
        const code = input ? input.value.trim() : '';
        if (!code) {
            this.log('Enter the 6-digit pairing code from the dashboard first', 'warning');
            return;
        }

        const button = document.getElementById('pairButton');
        if (button) button.disabled = true;

        try {
            this.log('Claiming pairing code...', 'info');
            const { displayName } = await pluginAuth.claimCode(code);
            this.log(`Paired successfully${displayName ? ` as ${displayName}` : ''}`, 'info');
            if (input) input.value = '';
            this.updateAuthUI();
            nexusRelay.start((script) => this.runScriptBody(script));
        } catch (error) {
            this.log(`Pairing failed: ${error.message}`, 'error');
        } finally {
            if (button) button.disabled = false;
        }
    }

    async signOutPlugin() {
        nexusRelay.stop();
        await pluginAuth.signOut();
        this.log('Signed out', 'info');
        this.updateAuthUI();
    }

    async setupFileWatcher() {
        try {
            // In UXP, we need to request folder access
            if (!this.tempFolderToken) {
                this.log('Requesting access to temp directory...', 'info');
                this.tempFolderToken = await localFileSystem.getFolder();
                this.tempDirectory = this.tempFolderToken.nativePath;

                // Update UI with selected path
                const tempInput = document.getElementById('tempDirectory');
                if (tempInput) {
                    tempInput.value = this.tempDirectory;
                }
            }

            this.log(`Watching temp directory: ${this.tempDirectory}`, 'info');
        } catch (error) {
            this.log(`Error setting up file watcher: ${error.message}`, 'error');
        }
    }

    async watchDirectory() {
        if (!this.tempFolderToken) {
            this.log('Temp folder not set. Click "Select Temp Folder" first.', 'warning');
            return;
        }

        try {
            const entries = await this.tempFolderToken.getEntries();
            const commandFiles = entries.filter(
                (entry) => entry.isFile && entry.name.startsWith('command-') && entry.name.endsWith('.json')
            );
            if (commandFiles.length === 0) return;

            // Command files are named with random UUIDs, so the order the
            // filesystem hands them back in is NOT send order. Read + parse
            // everything pending up front and sort by the timestamp
            // premiere-http-bridge.js stamps on write, so a burst of commands
            // executes in the order they were actually sent, not directory order.
            const parsed = [];
            for (const entry of commandFiles) {
                try {
                    const fileContent = await entry.read();
                    parsed.push({ entry, command: JSON.parse(fileContent) });
                } catch (error) {
                    this.log(`Skipping unreadable command file ${entry.name}: ${error.message}`, 'warning');
                }
            }

            parsed.sort((a, b) => {
                const ta = a.command.timestamp ? new Date(a.command.timestamp).getTime() : 0;
                const tb = b.command.timestamp ? new Date(b.command.timestamp).getTime() : 0;
                return ta - tb;
            });

            for (const { entry, command } of parsed) {
                await this.processCommandFile(entry, command);
            }
        } catch (error) {
            this.log(`Error watching directory: ${error.message}`, 'error');
        }
    }

    async processCommandFile(fileEntry, command) {
        try {
            this.log(`Processing command: ${command.id}`, 'info');
            this.addToQueue(command);

            // Execute the command
            const result = await this.executeCommand(command);

            // Write response file
            const responseFileName = fileEntry.name.replace('command-', 'response-');
            const responseFile = await this.tempFolderToken.createFile(responseFileName, { overwrite: true });
            await responseFile.write(JSON.stringify(result, null, 2));

            // Delete command file
            await fileEntry.delete();

            this.log(`Command completed: ${command.id}`, 'info');
            this.updateCommandStatus(command.id, 'completed');

        } catch (error) {
            this.log(`Error processing command: ${error.message}`, 'error');

            // Write error response
            try {
                const responseFileName = fileEntry.name.replace('command-', 'response-');
                const responseFile = await this.tempFolderToken.createFile(responseFileName, { overwrite: true });
                await responseFile.write(JSON.stringify({
                    error: error.message,
                    timestamp: new Date().toISOString()
                }, null, 2));
            } catch (writeError) {
                this.log(`Error writing error response: ${writeError.message}`, 'error');
            }
        }
    }

    async executeCommand(command) {
        this.updateCommandStatus(command.id, 'executing');

        try {
            const result = await this.runScriptBody(command.script);
            return {
                success: true,
                result: result,
                timestamp: new Date().toISOString()
            };
        } catch (error) {
            this.log(`Script execution error: ${error.message}`, 'error');
            throw error;
        }
    }

    /**
     * Compile `script` as an async function body bound to (ppro, withPPro) and
     * run it inside the crash-safety gate. The whole command - not just
     * individual premierepro calls inside it - is serialized against every
     * other command, matching the CRASH-PREVENTION CONTRACT this bridge is
     * built to (see the file header and bridge-tool-design.md).
     */
    runScriptBody(script) {
        if (!this.validateScript(script)) {
            throw new Error('Script validation failed: potentially unsafe script');
        }

        let fn;
        try {
            fn = new Function(
                'ppro',
                'withPPro',
                `"use strict"; return (async () => { ${script} })();`
            );
        } catch (error) {
            throw new Error(`Script compile failed: ${error.message}`);
        }

        return withPPro(() => fn(ppro, withPPro));
    }

    validateScript(script) {
        if (!script || typeof script !== 'string') {
            return false;
        }

        // Block obviously dangerous patterns - defense in depth even though
        // this only ever runs scripts handed to it by the local HTTP bridge.
        const dangerousPatterns = [
            /\bnew\s+Function\s*\(/i,
            /\brequire\s*\(/i,
            /\b__dirname\b/i,
            /\b__filename\b/i,
            /\bprocess\./i,
            /\bchild_process\b/i,
            /fs\.(unlink|rm|rmdir|writeFile)/i,
        ];

        for (const pattern of dangerousPatterns) {
            if (pattern.test(script)) {
                this.log(`Script blocked: contains dangerous pattern ${pattern}`, 'warning');
                return false;
            }
        }

        // Script length limit (prevent DoS)
        if (script.length > 500000) { // 500KB limit
            this.log('Script blocked: exceeds size limit', 'warning');
            return false;
        }

        return true;
    }

    startCommandPolling() {
        // Poll for new commands every 500ms
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
        }

        this.pollingInterval = setInterval(async () => {
            if (!this.isProcessing && this.tempFolderToken) {
                await this.checkForCommands();
            }
        }, 500);

        this.log('Command polling started', 'info');
    }

    stopCommandPolling() {
        if (this.pollingInterval) {
            clearInterval(this.pollingInterval);
            this.pollingInterval = null;
            this.log('Command polling stopped', 'info');
        }
    }

    async checkForCommands() {
        if (this.tempFolderToken) {
            await this.watchDirectory();
        }
    }

    addToQueue(command) {
        this.commandQueue.push({
            id: command.id,
            status: 'pending',
            timestamp: new Date().toISOString(),
            script: command.script.substring(0, 50) + '...'
        });
        this.updateCommandQueueUI();
    }

    updateCommandStatus(commandId, status) {
        const command = this.commandQueue.find(cmd => cmd.id === commandId);
        if (command) {
            command.status = status;
            this.updateCommandQueueUI();
        }
    }

    updateCommandQueueUI() {
        const queueElement = document.getElementById('commandQueue');
        if (queueElement && this.commandQueue.length > 0) {
            queueElement.innerHTML = this.commandQueue
                .slice(-5) // Show last 5 commands
                .map(cmd => `
                    <div class="command-item">
                        <span>${cmd.script}</span>
                        <span class="command-status ${cmd.status}">${cmd.status}</span>
                    </div>
                `).join('');
        }
    }

    async loadConfig() {
        try {
            // UXP localStorage for simple config
            const savedTempPath = localStorage.getItem('mcp_temp_directory');
            const savedServerPort = localStorage.getItem('mcp_server_port');

            if (savedTempPath) {
                this.tempDirectory = savedTempPath;
                const tempInput = document.getElementById('tempDirectory');
                if (tempInput) tempInput.value = savedTempPath;
            }

            if (savedServerPort) {
                this.mcpServerPort = parseInt(savedServerPort);
                const portInput = document.getElementById('serverPort');
                if (portInput) portInput.value = savedServerPort;
            }

            this.log('Configuration loaded', 'info');
        } catch (error) {
            this.log(`Error loading config: ${error.message}`, 'warning');
        }
    }

    saveConfig() {
        try {
            const serverPort = document.getElementById('serverPort')?.value || '3300';
            const tempDirectory = document.getElementById('tempDirectory')?.value || this.tempDirectory;

            localStorage.setItem('mcp_server_port', serverPort);
            localStorage.setItem('mcp_temp_directory', tempDirectory);

            this.mcpServerPort = parseInt(serverPort);
            this.tempDirectory = tempDirectory;

            this.log('Configuration saved', 'info');
        } catch (error) {
            this.log(`Error saving config: ${error.message}`, 'error');
        }
    }

    async selectTempFolder() {
        try {
            this.tempFolderToken = await localFileSystem.getFolder();
            this.tempDirectory = this.tempFolderToken.nativePath;

            const tempInput = document.getElementById('tempDirectory');
            if (tempInput) {
                tempInput.value = this.tempDirectory;
            }

            this.saveConfig();
            this.log(`Temp folder selected: ${this.tempDirectory}`, 'info');
        } catch (error) {
            this.log(`Error selecting folder: ${error.message}`, 'error');
        }
    }

    async startBridge() {
        this.log('Starting UXP Bridge...', 'info');

        if (!this.tempFolderToken) {
            this.log('Please select temp folder first', 'warning');
            await this.selectTempFolder();
            if (!this.tempFolderToken) {
                this.log('Cannot start without temp folder', 'error');
                return;
            }
        }

        this.isConnected = true;
        this.updateUI();

        // Start file watching
        this.startCommandPolling();

        // Test Premiere Pro connection
        await this.testPremiereConnection();
    }

    stopBridge() {
        this.log('Stopping UXP Bridge...', 'info');
        this.isConnected = false;
        this.stopCommandPolling();
        this.updateUI();
    }

    async testConnection() {
        this.log('Testing connections...', 'info');
        await this.testPremiereConnection();
    }

    async testPremiereConnection() {
        try {
            const result = await this.runScriptBody(
                `const project = await ppro.Project.getActiveProject();
                 if (!project) return { projectName: null };
                 const sequence = await project.getActiveSequence();
                 return { projectName: project.name, sequenceName: sequence ? sequence.name : null };`
            );
            this.log(`Premiere Pro connection successful: ${JSON.stringify(result)}`, 'info');
            this.updateServerStatus(true);
        } catch (error) {
            this.log(`Premiere Pro connection failed: ${error.message}`, 'error');
            this.updateServerStatus(false);
        }
    }

    updateUI() {
        // Update connection status
        const connectionStatus = document.getElementById('connectionStatus');
        const connectionText = document.getElementById('connectionText');

        if (connectionStatus && connectionText) {
            if (this.isConnected) {
                connectionStatus.className = 'status-dot connected';
                connectionText.textContent = 'Connected';
            } else {
                connectionStatus.className = 'status-dot disconnected';
                connectionText.textContent = 'Disconnected';
            }
        }

        // Update buttons
        const startButton = document.getElementById('startButton');
        const stopButton = document.getElementById('stopButton');

        if (startButton) startButton.disabled = this.isConnected;
        if (stopButton) stopButton.disabled = !this.isConnected;
    }

    updateServerStatus(isRunning) {
        const serverStatus = document.getElementById('serverStatus');
        const serverText = document.getElementById('serverText');

        if (serverStatus && serverText) {
            if (isRunning) {
                serverStatus.className = 'status-dot connected';
                serverText.textContent = 'Premiere Pro: Connected';
            } else {
                serverStatus.className = 'status-dot disconnected';
                serverText.textContent = 'Premiere Pro: Not Connected';
            }
        }
    }

    log(message, level = 'info') {
        const timestamp = new Date().toISOString();
        const logEntry = `[${timestamp}] ${message}`;

        // Add to UI log
        const logContainer = document.getElementById('logContainer');
        if (logContainer) {
            const logElement = document.createElement('div');
            logElement.className = `log-entry ${level}`;
            logElement.textContent = logEntry;

            logContainer.appendChild(logElement);
            logContainer.scrollTop = logContainer.scrollHeight;

            // Keep only last 100 entries
            while (logContainer.children.length > 100) {
                logContainer.removeChild(logContainer.firstChild);
            }
        }

        // Console log
        console.log(logEntry);
    }

    clearLog() {
        const logContainer = document.getElementById('logContainer');
        if (logContainer) {
            logContainer.innerHTML = '<div class="log-entry info">Log cleared</div>';
        }
    }
}

// Global bridge instance
let bridge = null;

// Global functions called by the HTML
function startBridge() {
    if (bridge) {
        bridge.startBridge();
    }
}

function stopBridge() {
    if (bridge) {
        bridge.stopBridge();
    }
}

function testConnection() {
    if (bridge) {
        bridge.testConnection();
    }
}

function saveConfig() {
    if (bridge) {
        bridge.saveConfig();
    }
}

function clearLog() {
    if (bridge) {
        bridge.clearLog();
    }
}

function selectTempFolder() {
    if (bridge) {
        bridge.selectTempFolder();
    }
}

function claimPairingCode() {
    if (bridge) {
        bridge.claimPairingCode();
    }
}

function signOutPlugin() {
    if (bridge) {
        bridge.signOutPlugin();
    }
}

// Initialize the bridge when the page loads
document.addEventListener('DOMContentLoaded', async () => {
    bridge = new MCPPremiereBridge();
    await bridge.init();
});
