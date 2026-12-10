// WSI Viewer: a read-only custom editor for whole-slide images.
// Each open editor starts server/wsi_server.py (OpenSlide) on 127.0.0.1 and
// the webview shows its Deep Zoom tiles with OpenSeadragon.

const vscode = require('vscode');
const cp = require('child_process');
const crypto = require('crypto');
const path = require('path');

const VIEW_TYPES = ['wsiViewer.slide', 'wsiViewer.tiff'];
const START_TIMEOUT_MS = 120000;

function activate(context) {
  const provider = new SlideEditorProvider(context);
  for (const viewType of VIEW_TYPES) {
    context.subscriptions.push(
      vscode.window.registerCustomEditorProvider(viewType, provider, {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: true,
      })
    );
  }
  context.subscriptions.push(
    vscode.commands.registerCommand('wsiViewer.openWith', (uri) => {
      uri = uri || vscode.window.activeTextEditor?.document.uri;
      if (!uri) return;
      const isTiff = /\.tiff?$/i.test(uri.path);
      return vscode.commands.executeCommand('vscode.openWith', uri, isTiff ? 'wsiViewer.tiff' : 'wsiViewer.slide');
    })
  );
}

class SlideEditorProvider {
  constructor(context) {
    this.context = context;
  }

  openCustomDocument(uri) {
    return { uri, dispose() {} };
  }

  resolveCustomEditor(document, panel) {
    const session = new SlideSession(this.context, document.uri, panel);
    panel.onDidDispose(() => session.dispose());
    session.start();
  }
}

class SlideSession {
  constructor(context, uri, panel) {
    this.context = context;
    this.uri = uri;
    this.panel = panel;
    this.proc = undefined;
    this.python = undefined;
    this.disposed = false;
    this.mediaRoot = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.webview.onDidReceiveMessage((msg) => this.onMessage(msg));
  }

  async start() {
    this.stopServer();
    const webview = this.panel.webview;
    webview.options = { enableScripts: true, localResourceRoots: [this.mediaRoot] };
    webview.html = this.statusHtml('Opening slide…', '');

    if (this.uri.scheme !== 'file') {
      webview.html = this.errorHtml({ error: 'not_file', message: `Only files on disk can be opened (got a "${this.uri.scheme}:" URI).` });
      return;
    }

    try {
      this.python = await resolvePython(this.uri);
      const result = await this.startServer();
      if (this.disposed) return;
      webview.options = {
        enableScripts: true,
        localResourceRoots: [this.mediaRoot],
        portMapping: [{ webviewPort: result.port, extensionHostPort: result.port }],
      };
      webview.html = this.viewerHtml(result.port, result.token);
    } catch (err) {
      if (this.disposed) return;
      const info = err && err.error ? err : { error: 'start_failed', message: String(err && err.message || err) };
      webview.html = this.errorHtml(info);
    }
  }

  startServer() {
    const script = path.join(this.context.extensionPath, 'server', 'wsi_server.py');
    const token = crypto.randomBytes(16).toString('hex');
    const quality = vscode.workspace.getConfiguration('wsiViewer').get('jpegQuality', 85);
    const proc = cp.spawn(this.python, ['-u', script, '--slide', this.uri.fsPath, '--token', token, '--quality', String(quality)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(() => {
        finish(reject, { error: 'timeout', message: 'The slide server did not start within 2 minutes.' + tail(stderr) });
        proc.kill();
      }, START_TIMEOUT_MS);

      proc.on('error', (e) => {
        finish(reject, {
          error: e.code === 'ENOENT' ? 'no_python' : 'start_failed',
          message: e.code === 'ENOENT' ? `Python was not found at "${this.python}".` : e.message,
        });
      });
      proc.stderr.on('data', (d) => { stderr += d.toString(); });
      proc.stdout.on('data', (d) => {
        stdout += d.toString();
        const nl = stdout.indexOf('\n');
        if (nl < 0) return;
        let msg;
        try { msg = JSON.parse(stdout.slice(0, nl)); } catch { msg = { error: 'start_failed', message: stdout.slice(0, nl) }; }
        if (msg.port) finish(resolve, { port: msg.port, token });
        else finish(reject, msg);
      });
      proc.on('exit', (code) => {
        finish(reject, { error: 'start_failed', message: `The slide server exited (code ${code}).` + tail(stderr) });
      });
    });
  }

  stopServer() {
    if (this.proc) {
      try { this.proc.stdin.end(); } catch { /* already closed */ }
      const proc = this.proc;
      setTimeout(() => { if (proc.exitCode === null) proc.kill(); }, 2000);
      this.proc = undefined;
    }
  }

  dispose() {
    this.disposed = true;
    this.stopServer();
  }

  async onMessage(msg) {
    switch (msg && msg.type) {
      case 'retry':
        return this.start();
      case 'install': {
        const terminal = vscode.window.createTerminal({ name: 'WSI Viewer: install OpenSlide' });
        terminal.show();
        terminal.sendText(`${quoteArg(this.python || 'python3')} -m pip install openslide-python openslide-bin pillow`);
        return;
      }
      case 'selectInterpreter':
        try {
          await vscode.commands.executeCommand('python.setInterpreter');
        } catch {
          vscode.window.showWarningMessage('Install the Python extension (ms-python.python) to pick an interpreter, or set "wsiViewer.pythonPath".');
        }
        return;
      case 'openSettings':
        return vscode.commands.executeCommand('workbench.action.openSettings', 'wsiViewer.pythonPath');
      case 'copy':
        await vscode.env.clipboard.writeText(String(msg.text || ''));
        vscode.window.setStatusBarMessage('Copied to clipboard', 2000);
        return;
    }
  }

  // ---------- HTML ----------

  page(body, { scripts = [], port } = {}) {
    const webview = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.mediaRoot, 'viewer.css'));
    const server = port ? ` http://127.0.0.1:${port}` : '';
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:${server}`,
      `connect-src${server || " 'none'"}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const tags = scripts
      .map((s) => `<script nonce="${nonce}" src="${webview.asWebviewUri(vscode.Uri.joinPath(this.mediaRoot, ...s.split('/')))}"></script>`)
      .join('\n');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body>
${body}
<script nonce="${nonce}">window.vscode = acquireVsCodeApi();</script>
${tags}
</body>
</html>`;
  }

  viewerHtml(port, token) {
    const config = {
      base: `http://127.0.0.1:${port}/${token}`,
      fileName: path.basename(this.uri.fsPath),
    };
    const body = `<div id="app" data-config="${escapeHtml(JSON.stringify(config))}"></div>`;
    return this.page(body, { scripts: ['openseadragon/openseadragon.min.js', 'viewer.js'], port });
  }

  statusHtml(title, detail) {
    return this.page(`<div class="status"><div class="spinner"></div><h2>${escapeHtml(title)}</h2><p>${escapeHtml(detail)}</p></div>`);
  }

  errorHtml(info) {
    const python = info.python || this.python || 'python3';
    let title = 'Could not open this slide';
    let help = '';
    let buttons = '<button data-msg="retry">Retry</button>';
    if (info.error === 'missing_openslide') {
      title = 'OpenSlide is not installed for this Python';
      help = `<p>The viewer uses <code>${escapeHtml(python)}</code>. Install OpenSlide into it:</p>
<pre>${escapeHtml(quoteArg(python))} -m pip install openslide-python openslide-bin pillow</pre>
<p>Or choose another interpreter that already has it, then click Retry.</p>`;
      buttons = `<button data-msg="install">Install in terminal</button>
<button data-msg="selectInterpreter" class="secondary">Select Python interpreter</button>
<button data-msg="openSettings" class="secondary">Set wsiViewer.pythonPath</button>
<button data-msg="retry" class="secondary">Retry</button>`;
    } else if (info.error === 'no_python') {
      title = 'Python not found';
      help = '<p>Select a Python interpreter or set <code>wsiViewer.pythonPath</code>, then click Retry.</p>';
      buttons = `<button data-msg="selectInterpreter">Select Python interpreter</button>
<button data-msg="openSettings" class="secondary">Set wsiViewer.pythonPath</button>
<button data-msg="retry" class="secondary">Retry</button>`;
    } else if (info.error === 'unsupported') {
      title = 'Not a slide format OpenSlide can read';
      help = '<p>For plain TIFF files, use VS Code\'s default editor instead (right-click the tab → Reopen Editor With…).</p>';
    }
    const body = `<div class="status error">
<h2>${escapeHtml(title)}</h2>
<p class="message">${escapeHtml(info.message || '')}</p>
${help}
<div class="buttons">${buttons}</div>
</div>`;
    return this.page(body, { scripts: ['error.js'] });
  }
}

async function resolvePython(resource) {
  const configured = vscode.workspace.getConfiguration('wsiViewer', resource).get('pythonPath', '').trim();
  if (configured) return configured;
  const ext = vscode.extensions.getExtension('ms-python.python');
  if (ext) {
    try {
      if (!ext.isActive) await ext.activate();
      const envs = ext.exports && ext.exports.environments;
      const active = envs && envs.getActiveEnvironmentPath && envs.getActiveEnvironmentPath(resource);
      if (active && active.path) {
        const resolved = envs.resolveEnvironment ? await envs.resolveEnvironment(active) : undefined;
        const exe = resolved && resolved.executable && resolved.executable.uri && resolved.executable.uri.fsPath;
        return exe || active.path;
      }
    } catch {
      // fall through to the default
    }
  }
  return process.platform === 'win32' ? 'python' : 'python3';
}

function tail(text) {
  const t = text.trim();
  return t ? '\n' + t.split('\n').slice(-6).join('\n') : '';
}

function quoteArg(s) {
  return /[\s"'$`\\]/.test(s) ? `"${s.replace(/(["$`\\])/g, '\\$1')}"` : s;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function deactivate() {}

module.exports = { activate, deactivate };
